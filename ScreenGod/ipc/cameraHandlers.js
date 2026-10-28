const crypto = require("crypto");
const net = require("net");

const mediamtxConfig = require("../camera/mediamtxConfig.js");
const foscamPtz = require("../camera/foscamPtz.js");
const cameraConfigStore = require("../camera/cameraConfigStore.js");
const homeAssistantCamera = require("../camera/homeAssistantCamera.js");
const homeAssistantPtz = require("../camera/homeAssistantPtz.js");
const homeAssistantCameraControls = require("../camera/homeAssistantCameraControls.js");
const cameraDisconnectLog = require("../camera/cameraDisconnectLog.js");
const cameraRecorder = require("../camera/cameraRecorder.js");

const { KEEP_EXISTING_PASSWORD, subPathNameFor, mainPathNameFor, validateCamera } = cameraConfigStore;

// Phase C4 (CAMERA_PLAN.md): the renderer-facing camera API.
//
// SECURITY MODEL — the whole point of this module
//
//   Everything below is a one-way valve. A plaintext password can travel
//   renderer -> main (that is how Phase C6's settings form saves a camera),
//   and NOTHING that can identify, echo or reconstruct a password travels
//   main -> renderer.
//
//   There is deliberately no getCameraPassword(), no getRtspUrl(), and no
//   accessor of any other name that could return one. Phase C3 built the store
//   so that this layer has nothing dangerous to expose: listCameras() already
//   strips even the ciphertext, and the ONLY place a credentialed RTSP URL is
//   assembled is CameraConfigStore.buildMediaMtxPaths(), in the main process,
//   on its way into the generated YAML.
//
//   Every string that leaves this module for a renderer goes through
//   safeMessage() first, so a MediaMTX or RTSP error that quotes a source URL
//   cannot carry credentials out with it.
//
//   Camera VIDEO never passes through here, through localServer or through the
//   WebSocket. The renderer is handed WHEP URLs (getStreamInfo) and connects to
//   MediaMTX directly. This module carries configuration, status and commands
//   only.
//
// The exported plain functions (getCameras, getCameraStatus, ...) take the
// service as a parameter rather than closing over a getter, so server/
// localServer.js can call exactly the same logic for web clients instead of
// duplicating it — the same arrangement haHandlers/clueHandlers use.

const LOG_PREFIX = "[Camera]";

// The five renderer-facing camera states CAMERA_PLAN.md Phase C4 defines.
// Nothing else may ever reach a renderer.
const RENDERER_CAMERA_STATES = ["disabled", "connecting", "online", "offline", "error"];

// Generic reason for a camera whose substream is simply not up. MediaMTX does
// not give a per-path reason through the Control API, so a specific cause is
// only available in the log — which is exactly where a credentialed URL would
// be, so it stays there.
const OFFLINE_REASON = "RTSP source unavailable";

const MAX_MESSAGE_LENGTH = 300;

// Test-connection tuning. The whole exchange is a single RTSP DESCRIBE, so it
// is cheap and short-lived.
const TEST_CONNECT_TIMEOUT_MS = 6000;
const TEST_TOTAL_TIMEOUT_MS = 10000;

// ---------------------------------------------------------------------------
// Credential-safe strings
// ---------------------------------------------------------------------------

// Everything that leaves this module as human-readable text passes through
// here. Belt, braces and a third pass:
//   1. redactStreamUrl        - a string that IS a URL
//   2. redactCredentialsInText - URLs embedded in a longer message
//   3. a deliberately greedy final sweep for any surviving "://<anything>@",
//      in case a future error format defeats the two patterns above
function safeMessage(value, fallback = null) {
  if (value === null || value === undefined) return fallback;

  const raw = Array.isArray(value) ? value.filter(Boolean).join(" ") : String(value);
  const trimmed = raw.trim().replace(/\s+/g, " ");
  if (!trimmed) return fallback;

  let text = mediamtxConfig.redactStreamUrl(trimmed);
  text = mediamtxConfig.redactCredentialsInText(text);
  text = text.replace(/(:\/\/)[^\s]*@/g, "$1***:***@");

  if (text.length > MAX_MESSAGE_LENGTH) text = `${text.slice(0, MAX_MESSAGE_LENGTH - 1)}…`;
  return text;
}

function safeMessages(values, fallback) {
  if (!Array.isArray(values)) {
    const single = safeMessage(values, null);
    return single ? [single] : [fallback];
  }
  const mapped = values.map((value) => safeMessage(value, null)).filter(Boolean);
  return mapped.length > 0 ? mapped : [fallback];
}

// A store/service result ({ ok, camera, errors, ... }) on its way to a
// renderer. Redacts the error strings and drops anything not explicitly listed.
function safeResult(result, fallbackError) {
  if (!result || typeof result !== "object") {
    return { ok: false, errors: [fallbackError] };
  }
  if (!result.ok) {
    return { ok: false, errors: safeMessages(result.errors, fallbackError) };
  }

  const safe = { ok: true };
  // `camera` is already credential-free: everything the store returns to a
  // caller has been through toSafeCamera() (encryptedPassword -> hasPassword).
  if (result.camera) safe.camera = result.camera;
  if (result.id) safe.id = result.id;
  if (result.reload) {
    safe.reload = {
      ok: !!result.reload.ok,
      hotReloaded: !!result.reload.hotReloaded,
      restarted: !!result.reload.restarted,
      error: safeMessage(result.reload.error, null),
    };
  }
  return safe;
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

// The credential-free camera list. Straight from the Phase C3 store, which
// already strips the ciphertext and reports `hasPassword: true|false` instead.
function getCameras(cameraService, room) {
  if (!cameraService) return [];
  try {
    return cameraService.getCameras(room);
  } catch (error) {
    console.error(`${LOG_PREFIX} Could not list cameras:`, error.message);
    return [];
  }
}

// { service, serviceError, cameras: [{ id, name, enabled, state, lastError }] }
//
// Per-camera `state` is CameraService's own view (it already owns the
// online/offline transitions and the 15s startup grace window) mapped onto the
// five renderer-facing states — no second state machine is built here.
// `room` scopes the result. MediaMTX streams EVERY room's cameras (one server
// PC, all rooms live at once), so cameraService.getStatus() reports all of them
// - but a control page must only ever show its own room's wall. Without this
// filter a GM watching one room sees the other rooms' cameras too, which is
// both confusing and a privacy problem.
function getCameraStatus(cameraService, room) {
  if (!cameraService) {
    return { service: "unavailable", serviceError: "The camera service is not available.", cameras: [] };
  }

  let status;
  try {
    status = cameraService.getStatus();
  } catch (error) {
    return { service: "unavailable", serviceError: safeMessage(error.message, "Camera status is unavailable."), cameras: [] };
  }

  const serviceState = status.state || "stopped";
  const serviceError = safeMessage(status.lastError, null);
  // MediaMTX not actually serving means no camera can be reported as online or
  // offline honestly — "connecting" would be a lie that never resolves.
  const serviceBroken = serviceState === "unavailable" || serviceState === "degraded" || serviceState === "stopped";

  const forThisRoom = (status.cameras || []).filter(
    // Cameras are tagged with their room by cameraService._loadCameras(). An
    // untagged camera predates that tagging and is shown rather than hidden -
    // losing a camera silently is worse than showing one extra.
    (camera) => !room || !camera.roomId || camera.roomId === room.id
  );

  // Recording lives on the server (camera/cameraRecorder.js), so every client
  // polling this sees the same thing. `elapsedMs` rather than a start time:
  // the client's clock is not the server's.
  const recorder = cameraService.recorder || null;
  const recordings = recorder && room ? recorder.statusFor(room.id) : {};

  const cameras = forThisRoom.map((camera) => {
    let state = RENDERER_CAMERA_STATES.includes(camera.state) ? camera.state : "connecting";
    let lastError = safeMessage(camera.error, null);

    if (state !== "disabled" && state !== "error" && serviceBroken) {
      state = "error";
      lastError = serviceError || "The camera service is not running.";
    } else if (state === "offline" && !lastError) {
      lastError = OFFLINE_REASON;
    }

    return {
      id: camera.id,
      name: camera.name,
      enabled: !!camera.enabled,
      // Where the picture comes from. The wall rebuilds a tile when these
      // change (control_section/cameras.js signatureOf) - without them, picking
      // a different Home Assistant camera for a tile left the old stream
      // playing until the page was reloaded. An entity id is not a credential.
      source: camera.source || "mediamtx",
      haEntityId: camera.haEntityId || null,
      // Display-only; the wall applies it in place rather than rebuilding.
      rotation: camera.rotation || 0,
      state,
      lastError: lastError || null,
      // Why this camera cannot be recorded (null when it can), and the
      // recording in progress, if any: { elapsedMs }.
      recordUnsupported: cameraRecorder.unsupportedReason(camera),
      recording: recordings[camera.id] ? { elapsedMs: recordings[camera.id].elapsedMs } : null,
    };
  });

  return { service: serviceState, serviceError, cameras };
}

// Reads Home Assistant's connection settings the same way main.js does when
// it constructs the long-lived HomeAssistantClient (main.js ~562-567). This
// module has no access to that instance - a camera stream resolve is a
// one-shot request (see camera/homeAssistantCamera.js), not something worth
// plumbing the persistent client through for - so it is read straight from
// the environment, same as main.js. A caller that already has a config (or
// wants to test this without the environment) can pass one in instead of
// getStreamInfo reaching for process.env itself.
function haConfigFromEnv(env = process.env) {
  return {
    host: env.HA_HOST,
    port: parseInt(env.HA_PORT),
    token: env.HA_TOKEN,
    ssl: env.HA_SSL === "true",
  };
}

// Since the Settings tab, the HA_* lines are only the fallback: main.js plugs
// in settings/appSettingsStore.js getHomeAssistant(), read at every call so a
// saved change reaches the next camera tile too. Without it this module read
// .env alone, and a host saved in the Settings tab moved the lights and
// automations but left every Home Assistant camera tile on the old address.
let haConfigSource = null;

function setHaConfigSource(source) {
  haConfigSource = typeof source === "function" ? source : null;
}

function currentHaConfig() {
  return haConfigSource ? haConfigSource() : haConfigFromEnv();
}

// What Home Assistant said about a camera entity (WebRTC or not, available),
// kept for HA_ENTITY_INFO_TTL_MS so a wall of tiles - and the next rebuild,
// retry or Reconnect - does not ask HA again for something that rarely
// changes. Tiles starting together share one in-flight ask. Only an answer
// for an AVAILABLE entity is kept: a failure, an unknown entity or an
// "unavailable" one is asked again next time, so a tile on Error still
// recovers as soon as HA does.
const HA_ENTITY_INFO_TTL_MS = 60 * 1000;
const haEntityInfoCache = new Map(); // "host:port:entity" -> { at, promise }

function describeHaEntity(config, entityId) {
  const now = Date.now();
  const key = `${config.host}:${config.port}:${entityId}`;
  const cached = haEntityInfoCache.get(key);
  if (cached && now - cached.at < HA_ENTITY_INFO_TTL_MS) return cached.promise;

  const entry = { at: now, promise: null };
  entry.promise = homeAssistantCamera.describeCameraEntity(config, entityId).then(
    (entity) => {
      if (!entity || entity.available === false) dropHaEntityInfo(key, entry);
      return entity;
    },
    (error) => {
      dropHaEntityInfo(key, entry);
      throw error;
    }
  );
  haEntityInfoCache.set(key, entry);
  return entry.promise;
}

function dropHaEntityInfo(key, entry) {
  if (haEntityInfoCache.get(key) === entry) haEntityInfoCache.delete(key);
}

function clearHaEntityInfoCache() {
  haEntityInfoCache.clear();
}

// Safe playback information for one camera. For a mediamtx camera this is
// WHEP URLs and MediaMTX path names, nothing else — the renderer talks to
// MediaMTX directly and camera video never needs to touch localServer. For a
// Home Assistant camera there is no MediaMTX path at all, so this instead
// resolves a live HLS/MJPEG url through homeAssistantCamera.js.
//
// Returns null when there is no such camera.
async function getStreamInfo(cameraService, room, id, haConfig) {
  const cameraId = typeof id === "string" ? id.trim().toLowerCase() : "";
  if (!cameraId) return null;

  const camera = getCameras(cameraService, room).find((entry) => entry.id === cameraId);
  if (!camera) return null;

  const subPathName = subPathNameFor(room.id, camera.id);
  const mainPathName = camera.mainStreamPath ? mainPathNameFor(room.id, camera.id) : null;
  const base = mediamtxConfig.WEBRTC_BASE;

  // `webrtcPort` is what makes a stream watchable from another machine.
  //
  // The absolute URLs below point at whatever host the SERVER resolves, which
  // is loopback - correct for the Electron windows on the server PC, useless
  // for a room PC or a remote operator, whose 127.0.0.1 is their own machine.
  // The renderer rebuilds the URL against the host it actually reached
  // ScreenGod on (see control_section/cameras.js), so the same payload works
  // on the server, across the LAN and over Tailscale without the server having
  // to guess which interface the client came in on.
  const common = {
    id: camera.id,
    name: camera.name,
    enabled: !!camera.enabled,
    subPathName,
    mainPathName,
    webrtcPort: mediamtxConfig.ENDPOINTS.webrtcPort,
    // Null unless camera streams are exposed to the network. MediaMTX 1.20.1
    // accepts these as HTTP Basic only - query parameters are rejected - and
    // the vendored WHEP reader already builds the Authorization header from
    // them.
    streamAuth: mediamtxConfig.streamCredentials(),
  };

  if (camera.source === "homeassistant") {
    // No WHEP url ever - a Home Assistant camera's stream does not touch
    // MediaMTX, so there is no MediaMTX path to build one from.
    try {
      const config = haConfig || currentHaConfig();

      // WebRTC beats HLS/MJPEG whenever the entity actually offers it: lower
      // latency, and go2rtc (behind Home Assistant) talks straight to the
      // browser instead of the poll-a-playlist dance HLS needs. The answer is
      // the camera picker's listing entry, asked for this one entity only
      // and cached (describeHaEntity above); a WebRTC-capable entry
      // short-circuits before resolveStream() is ever called, since there is
      // no URL for WebRTC to resolve - the renderer negotiates its own
      // offer/answer through startWebrtc()/closeWebrtc() below, which hand
      // the SDP straight to camera/homeAssistantWebrtc.js.
      const entity = await describeHaEntity(config, camera.haEntityId);

      // Thrown so the catch below reports it like any other dead stream.
      if (entity && entity.available === false) {
        throw new Error(`Home Assistant reports ${camera.haEntityId} as unavailable.`);
      }

      if (entity && entity.supportsWebRtc) {
        return {
          ...common,
          source: "homeassistant",
          streamKind: "webrtc",
          haEntityId: camera.haEntityId,
          streamUrl: null,
          expiresInMs: null,
          subWhepUrl: null,
          mainWhepUrl: null,
        };
      }

      const resolved = await homeAssistantCamera.resolveStream(config, camera.haEntityId);
      return {
        ...common,
        subWhepUrl: null,
        mainWhepUrl: null,
        streamKind: resolved.kind,
        streamUrl: resolved.url,
        expiresInMs: resolved.expiresInMs,
        source: "homeassistant",
      };
    } catch (error) {
      // Mirrors how the rest of this module reports an unavailable camera
      // (OFFLINE_REASON / getCameraStatus above): never let a resolve failure
      // crash the handler, and never let the HA token reach the message.
      console.error(`${LOG_PREFIX} Could not resolve Home Assistant stream for "${camera.id}":`, error.message);
      return {
        ...common,
        subWhepUrl: null,
        mainWhepUrl: null,
        streamKind: null,
        streamUrl: null,
        expiresInMs: null,
        source: "homeassistant",
        state: "offline",
        lastError: safeMessage(error.message, "Home Assistant stream unavailable."),
      };
    }
  }

  return {
    ...common,
    subWhepUrl: `${base}/${subPathName}/whep`,
    mainWhepUrl: mainPathName ? `${base}/${mainPathName}/whep` : null,
    streamKind: "whep",
    source: "mediamtx",
  };
}

// Lists the Home Assistant camera entities available to pick from, for the
// camera settings screen's picker - so an operator chooses "FI9900E" off a
// list instead of typing "camera.fi9900e" by hand. Read-only: it never
// touches cameraService or the store, only Home Assistant itself, and it
// returns entity ids/names/capabilities, nothing that could authenticate as
// anything.
//
// Same optional-config shape as getStreamInfo above, for the same reason: a
// caller (tests, or a future multi-config caller) can pass a config in, and
// production code omits it and falls back to currentHaConfig().
async function listHomeAssistantCameras(haConfig) {
  const config = haConfig || currentHaConfig();

  if (!config.token) {
    // Distinguished from a connection failure below - this is the operator
    // action ("go set HA_TOKEN"), not a network problem to retry.
    return { ok: false, error: "Home Assistant is not configured.", cameras: [] };
  }

  try {
    const entities = await homeAssistantCamera.listCameraEntities(config);
    return {
      ok: true,
      cameras: entities.map((entity) => ({
        entityId: entity.entityId,
        name: entity.name,
        supportsWebRtc: !!entity.supportsWebRtc,
        supportsHls: !!entity.supportsHls,
      })),
    };
  } catch (error) {
    // Mirrors getStreamInfo's catch below: never let this crash, and never
    // let the HA token (or anything else about the connection) reach the
    // renderer in the message.
    console.error(`${LOG_PREFIX} Could not list Home Assistant cameras:`, error.message);
    return { ok: false, error: safeMessage(error.message, "Could not reach Home Assistant."), cameras: [] };
  }
}

// ---------------------------------------------------------------------------
// Home Assistant WebRTC signalling
// ---------------------------------------------------------------------------
//
// `sessions` is a camera/homeAssistantWebrtc.js HomeAssistantWebrtcSessions,
// constructed once in main.js from the same env config as the persistent HA
// client and threaded through exactly like cameraService is. These two
// functions are SIGNALLING ONLY - an SDP offer/answer and ICE candidates,
// never a video frame - so they stay in this module's "never a URL that
// carries a credential, never a token" contract even though nothing here
// touches mediamtxConfig at all.

// Starts a new Home Assistant WebRTC session for one camera. `offerSdp` is
// the renderer's own RTCPeerConnection offer; the session id, answer SDP and
// any candidates HA/go2rtc already trickled come straight back so the
// renderer can finish the handshake itself. Never touches mediamtx and never
// resolves a stream URL - there isn't one for WebRTC.
async function startWebrtc(cameraService, room, id, offerSdp, sessions, haConfig) {
  if (!sessions) {
    return { ok: false, error: "Home Assistant WebRTC is not available." };
  }

  const cameraId = typeof id === "string" ? id.trim().toLowerCase() : "";
  const camera = getCameras(cameraService, room).find((entry) => entry.id === cameraId);
  if (!camera) return { ok: false, error: "That camera no longer exists." };
  if (camera.source !== "homeassistant" || !camera.haEntityId) {
    return { ok: false, error: "That camera does not offer a Home Assistant WebRTC stream." };
  }

  try {
    const { sessionId, answerSdp, candidates } = await sessions.startSession(camera.haEntityId, offerSdp);
    return { ok: true, sessionId, answerSdp, candidates };
  } catch (error) {
    // Same posture as getStreamInfo's catch below: never let the HA token, or
    // anything else about the HA connection, reach the renderer in the message.
    console.error(`${LOG_PREFIX} Could not start Home Assistant WebRTC session for "${camera.id}":`, error.message);
    return { ok: false, error: safeMessage(error.message, "Could not start the camera stream.") };
  }
}

// Tears down one session. Idempotent by construction - closeSession() on an
// unknown id is a no-op in camera/homeAssistantWebrtc.js - so a renderer that
// closes twice (tab close racing an explicit "stop watching") never sees an
// error for it.
async function closeWebrtc(sessions, sessionId) {
  if (sessions) {
    try {
      sessions.closeSession(sessionId);
    } catch (error) {
      console.error(`${LOG_PREFIX} Error closing Home Assistant WebRTC session:`, error.message);
    }
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

// Create (no `id`) or edit (`id` present). `camera.password` is the plaintext
// on its way IN — the one direction a credential is allowed to travel. Pass
// KEEP_EXISTING_PASSWORD (or omit the field) on an edit to leave the stored
// password alone; that is the sentinel Phase C6's form uses for an untouched
// password field.
async function saveCamera(cameraService, room, camera) {
  if (!cameraService) return { ok: false, errors: ["The camera service is not available."] };
  try {
    return safeResult(await cameraService.saveCamera(room, camera), "The camera could not be saved.");
  } catch (error) {
    console.error(`${LOG_PREFIX} Could not save camera:`, error.message);
    return { ok: false, errors: [safeMessage(error.message, "The camera could not be saved.")] };
  }
}

async function deleteCamera(cameraService, room, id) {
  if (!cameraService) return { ok: false, errors: ["The camera service is not available."] };
  try {
    return safeResult(await cameraService.deleteCamera(room, id), "The camera could not be deleted.");
  } catch (error) {
    console.error(`${LOG_PREFIX} Could not delete camera:`, error.message);
    return { ok: false, errors: [safeMessage(error.message, "The camera could not be deleted.")] };
  }
}

// Restarts MediaMTX and reports the resulting status. Ordinary configuration
// changes do NOT need this (Phase C3 hot-reloads), so this is the operator's
// "kick it" button, not part of the save path.
async function restartService(cameraService) {
  if (!cameraService) {
    return { ok: false, errors: ["The camera service is not available."], status: getCameraStatus(null) };
  }
  try {
    await cameraService.restart();
    const status = getCameraStatus(cameraService);
    return { ok: status.service === "online", status };
  } catch (error) {
    console.error(`${LOG_PREFIX} Could not restart the camera service:`, error.message);
    return {
      ok: false,
      errors: [safeMessage(error.message, "The camera service could not be restarted.")],
      status: getCameraStatus(cameraService),
    };
  }
}

// ---------------------------------------------------------------------------
// Test connection
// ---------------------------------------------------------------------------
//
// Runs entirely in the main process and speaks RTSP to the camera directly —
// one DESCRIBE, no SETUP, no PLAY. That matters twice over:
//
//   * It does not touch MediaMTX at all, so testing a camera cannot disturb
//     a substream that is currently being watched.
//   * It works for a camera that has not been saved yet, which is what Phase
//     C6's "Test Connection" button needs.
//
// The result is one of a fixed set of safe strings. The RTSP URL, the
// username and the password are never part of it.

const TEST_RESULTS = {
  success: "Success",
  authFailed: "Authentication failed",
  connectionRefused: "Connection refused",
  connectionTimedOut: "Connection timed out",
  unreachable: "Camera unreachable",
  hostNotFound: "Host not found",
  connectionClosed: "The camera closed the connection",
  streamUnavailable: "Stream unavailable",
  notRtsp: "The camera did not answer as an RTSP device",
  invalidSettings: "Camera settings are invalid",
  noPassword: "Enter the camera password before testing",
  serviceUnavailable: "Camera service unavailable",
  failed: "Connection failed",
};

async function testCamera(cameraService, room, input) {
  if (!cameraService) {
    return { ok: false, code: "service-unavailable", message: TEST_RESULTS.serviceUnavailable };
  }

  const prepared = prepareTestTarget(cameraService, room, input);
  if (!prepared.ok) return { ok: false, code: prepared.code, message: prepared.message };

  if (prepared.target.kind === "controls") return testDirectControls(prepared.target);

  const { host, port, username, password, streamPath } = prepared.target;

  // Logged redacted, exactly like every other camera log line.
  console.log(`${LOG_PREFIX} Testing rtsp://***:***@${host}:${port}/${streamPath} ...`);

  const outcome = await rtspDescribe({ host, port, username, password, streamPath });
  console.log(`${LOG_PREFIX} Test result for ${host}:${port} - ${outcome.message}`);
  return outcome;
}

// A Home Assistant camera's picture is Home Assistant's business, so its Test
// checks the one thing ScreenGOD dials itself: the direct-controls login. One
// CGI read - the preset list, which is also the first thing the Presets panel
// asks - proves the address, port and login together. A camera that answers
// but has no presets (a fixed one) has still logged in, so that is a success
// with a note, not a failure.
async function testDirectControls({ host, port, username, password }) {
  console.log(`${LOG_PREFIX} Testing direct controls on ${host}:${port} ...`);
  const result = await foscamPtz.readPresets({ host, port, username, password });
  let outcome;
  if (result.ok) {
    outcome = { ok: true, code: "success", message: "Success - the controls login works." };
  } else if (result.unsupported) {
    outcome = { ok: true, code: "success", message: "Logged in, but this camera has no presets." };
  } else {
    outcome = { ok: false, code: "failed", message: safeMessage(result.error, TEST_RESULTS.failed) };
  }
  console.log(`${LOG_PREFIX} Direct controls test for ${host}:${port} - ${outcome.message}`);
  return outcome;
}

// Works out what to dial and with which credentials, WITHOUT ever putting a
// password into a returned/logged value.
//
// The password comes from one of two places:
//   * the plaintext the caller supplied (a new camera, or a changed password)
//   * the stored, encrypted one, reached through the store's single decryption
//     point (buildMediaMtxPaths) when the caller sends the "unchanged"
//     sentinel or no password at all for an existing camera
function prepareTestTarget(cameraService, room, input) {
  const record = input && typeof input === "object" ? input : {};
  // The room's own store: testing a camera that belongs to a room this machine
  // does not stream must still reach that room's records and credentials.
  const store = cameraService.storeFor(room);

  const storedId = typeof record.id === "string" ? record.id.trim().toLowerCase() : "";
  const stored = storedId ? store.getCamera(storedId) : null;

  // An edit form sends only what it knows; merge over the stored record so a
  // test on a partially-edited camera still has a complete target.
  const merged = stored ? { ...stripPassword(toPlainRecord(stored)), ...stripPassword(record) } : stripPassword(record);

  // Validate the shape (host, port, username, stream path, transport) but
  // without uniqueness checks — nothing is being saved here.
  const validation = validateCamera({ ...merged, name: merged.name || "Test camera" }, { existingIds: new Set() });
  if (!validation.ok) {
    return { ok: false, code: "invalid", message: safeMessages(validation.errors, TEST_RESULTS.invalidSettings)[0] };
  }
  const camera = validation.camera;

  const supplied = record.password;
  const hasSupplied =
    typeof supplied === "string" && supplied.length > 0 && supplied !== KEEP_EXISTING_PASSWORD;

  if (camera.source === "homeassistant") {
    if (!camera.host) {
      return { ok: false, code: "invalid", message: "Enter the camera's address under Direct controls to test it." };
    }
    const controls = {
      kind: "controls",
      host: camera.host,
      port: camera.httpPort || foscamPtz.DEFAULT_HTTP_PORT,
      username: camera.username,
    };
    if (hasSupplied) return { ok: true, target: { ...controls, password: supplied } };
    const recovered = stored ? store.controlPassword(stored.id) : { ok: false };
    if (!recovered.ok) {
      return { ok: false, code: "no-password", message: safeMessage(recovered.error, TEST_RESULTS.noPassword) };
    }
    return { ok: true, target: { ...controls, password: recovered.password } };
  }

  if (hasSupplied) {
    return {
      ok: true,
      target: {
        host: camera.host,
        port: camera.rtspPort,
        username: camera.username,
        password: supplied,
        streamPath: camera.mainStreamPath || camera.subStreamPath,
      },
    };
  }

  if (!stored) {
    return { ok: false, code: "no-password", message: TEST_RESULTS.noPassword };
  }

  const recovered = passwordFromStore(store, stored.id);
  if (!recovered.ok) {
    return { ok: false, code: "no-password", message: recovered.message };
  }

  return {
    ok: true,
    target: {
      host: camera.host,
      port: camera.rtspPort,
      username: camera.username,
      password: recovered.password,
      streamPath: camera.mainStreamPath || camera.subStreamPath,
    },
  };
}

// Recovers a stored camera's password for a main-process-only RTSP test.
//
// It goes through CameraConfigStore.buildMediaMtxPaths() rather than adding a
// second decryption site: that function is the store's one decryption point,
// and the credentialed URL it produces never leaves this process. A disabled
// camera (or a disabled service) generates no paths, so `enabled` is flipped
// IN MEMORY ONLY for the duration of the synchronous build and restored
// immediately — nothing is written to disk.
function passwordFromStore(store, id) {
  let built;
  try {
    built = withTemporarilyEnabled(store, id, () => store.buildMediaMtxPaths());
  } catch (error) {
    return { ok: false, message: safeMessage(error.message, TEST_RESULTS.noPassword) };
  }

  const description = built.cameras.find((entry) => entry.id === id);
  if (!description) return { ok: false, message: TEST_RESULTS.noPassword };

  const pathDefinition = built.paths[description.subPathName] || built.paths[description.mainPathName];
  if (!pathDefinition || typeof pathDefinition.source !== "string") {
    // Most often an undecryptable password (a store copied between machines).
    return { ok: false, message: safeMessage(description.error, TEST_RESULTS.noPassword) };
  }

  const userinfo = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^@/]*)@/.exec(pathDefinition.source);
  if (!userinfo) return { ok: false, message: TEST_RESULTS.noPassword };

  const separator = userinfo[1].indexOf(":");
  if (separator === -1) return { ok: false, message: TEST_RESULTS.noPassword };

  try {
    return { ok: true, password: decodeURIComponent(userinfo[1].slice(separator + 1)) };
  } catch {
    return { ok: false, message: TEST_RESULTS.noPassword };
  }
}

// Synchronous and self-restoring: JavaScript is single-threaded and
// buildMediaMtxPaths() is synchronous, so no other code can observe the
// temporarily-flipped flags.
function withTemporarilyEnabled(store, id, fn) {
  const config = store.ensureLoaded();
  const record = config.cameras.find((camera) => camera.id === id);

  const previousService = config.enabled;
  const previousCamera = record ? record.enabled : undefined;

  config.enabled = true;
  if (record) record.enabled = true;

  try {
    return fn();
  } finally {
    config.enabled = previousService;
    if (record) record.enabled = previousCamera;
  }
}

function toPlainRecord(stored) {
  return {
    id: stored.id,
    name: stored.name,
    enabled: stored.enabled,
    source: stored.source,
    haEntityId: stored.haEntityId,
    host: stored.host,
    httpPort: stored.httpPort,
    rtspPort: stored.rtspPort,
    username: stored.username,
    subStreamPath: stored.subStreamPath,
    mainStreamPath: stored.mainStreamPath,
    transport: stored.transport,
  };
}

// Guarantees a password can never ride along inside a record that is merged,
// validated, logged or returned.
function stripPassword(record) {
  const { password, encryptedPassword, ...rest } = record || {};
  return rest;
}

// One RTSP DESCRIBE, with digest/basic authentication if the camera asks for
// it. Resolves (never rejects) with { ok, code, message, status? }.
function rtspDescribe({ host, port, username, password, streamPath }) {
  return new Promise((resolve) => {
    const uri = `rtsp://${host}:${port}/${streamPath}`;
    let settled = false;
    let buffer = "";
    let cseq = 0;
    let triedAuth = false;

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(totalTimer);
      try {
        socket.destroy();
      } catch {
        /* already gone */
      }
      resolve(outcome);
    };

    const totalTimer = setTimeout(
      () => finish({ ok: false, code: "timeout", message: TEST_RESULTS.connectionTimedOut }),
      TEST_TOTAL_TIMEOUT_MS
    );
    totalTimer.unref?.();

    const socket = net.connect({ host, port });
    // latin1 keeps one character equal to one byte, so Content-Length (bytes)
    // can be compared against string length while reading the SDP body.
    socket.setEncoding("latin1");
    socket.setTimeout(TEST_CONNECT_TIMEOUT_MS);

    const send = (authorization) => {
      cseq += 1;
      const lines = [
        `DESCRIBE ${uri} RTSP/1.0`,
        `CSeq: ${cseq}`,
        "User-Agent: ScreenGod",
        "Accept: application/sdp",
      ];
      if (authorization) lines.push(`Authorization: ${authorization}`);
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    };

    socket.on("connect", () => send(null));

    socket.on("data", (chunk) => {
      buffer += chunk;
      const message = readRtspMessage(buffer);
      if (!message) return;
      buffer = buffer.slice(message.consumed);

      if (message.status === 401 && !triedAuth) {
        triedAuth = true;
        const authorization = buildAuthorization({
          challenge: message.headers["www-authenticate"],
          username,
          password,
          method: "DESCRIBE",
          uri,
        });
        if (!authorization) {
          finish({ ok: false, code: "auth-failed", message: TEST_RESULTS.authFailed, status: 401 });
          return;
        }
        send(authorization);
        return;
      }

      finish(classifyRtspStatus(message.status));
    });

    socket.on("timeout", () => {
      finish({ ok: false, code: "timeout", message: TEST_RESULTS.connectionTimedOut });
    });

    socket.on("error", (error) => finish(classifySocketError(error)));

    socket.on("close", () => {
      finish({ ok: false, code: "closed", message: TEST_RESULTS.connectionClosed });
    });
  });
}

// Returns { status, headers, consumed } once a complete RTSP message (headers
// plus any Content-Length body) is in the buffer, otherwise null.
function readRtspMessage(buffer) {
  const headerEnd = buffer.indexOf("\r\n\r\n");
  if (headerEnd === -1) return null;

  const lines = buffer.slice(0, headerEnd).split("\r\n");
  const headers = {};
  for (const line of lines.slice(1)) {
    const separator = line.indexOf(":");
    if (separator > 0) headers[line.slice(0, separator).trim().toLowerCase()] = line.slice(separator + 1).trim();
  }

  const contentLength = Number.parseInt(headers["content-length"] || "0", 10) || 0;
  const total = headerEnd + 4 + contentLength;
  if (buffer.length < total) return null;

  const match = /^RTSP\/1\.\d\s+(\d{3})/.exec(lines[0]);
  return { status: match ? Number(match[1]) : 0, headers, consumed: total };
}

function buildAuthorization({ challenge, username, password, method, uri }) {
  if (typeof challenge !== "string" || !challenge) return null;

  if (/^\s*basic/i.test(challenge)) {
    return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
  }
  if (!/^\s*digest/i.test(challenge)) return null;

  const params = parseChallengeParams(challenge);
  const realm = params.realm || "";
  const nonce = params.nonce || "";
  if (!nonce) return null;

  const md5 = (value) => crypto.createHash("md5").update(value).digest("hex");
  const ha1 = md5(`${username}:${realm}:${password}`);
  const ha2 = md5(`${method}:${uri}`);

  const parts = [
    `username="${username}"`,
    `realm="${realm}"`,
    `nonce="${nonce}"`,
    `uri="${uri}"`,
  ];

  let response;
  if (params.qop && /auth/i.test(params.qop)) {
    const nc = "00000001";
    const cnonce = crypto.randomBytes(8).toString("hex");
    response = md5(`${ha1}:${nonce}:${nc}:${cnonce}:auth:${ha2}`);
    parts.push("qop=auth", `nc=${nc}`, `cnonce="${cnonce}"`);
  } else {
    response = md5(`${ha1}:${nonce}:${ha2}`);
  }

  parts.push(`response="${response}"`);
  if (params.opaque) parts.push(`opaque="${params.opaque}"`);
  return `Digest ${parts.join(", ")}`;
}

function parseChallengeParams(challenge) {
  const params = {};
  const pattern = /([A-Za-z][A-Za-z0-9_-]*)\s*=\s*(?:"([^"]*)"|([^,\s]+))/g;
  let match;
  while ((match = pattern.exec(challenge)) !== null) {
    params[match[1].toLowerCase()] = match[2] !== undefined ? match[2] : match[3];
  }
  return params;
}

function classifyRtspStatus(status) {
  if (status === 200) return { ok: true, code: "success", message: TEST_RESULTS.success, status };
  if (status === 401 || status === 403) {
    return { ok: false, code: "auth-failed", message: TEST_RESULTS.authFailed, status };
  }
  if (status === 0) return { ok: false, code: "not-rtsp", message: TEST_RESULTS.notRtsp };
  // 404 (no such stream path), 405/501 (method refused), 5xx and anything else
  // all mean the same thing to an operator: this stream isn't usable.
  return { ok: false, code: "stream-unavailable", message: TEST_RESULTS.streamUnavailable, status };
}

function classifySocketError(error) {
  const code = error && error.code;
  switch (code) {
    case "ECONNREFUSED":
      return { ok: false, code: "connection-refused", message: TEST_RESULTS.connectionRefused };
    case "ETIMEDOUT":
      return { ok: false, code: "timeout", message: TEST_RESULTS.connectionTimedOut };
    case "EHOSTUNREACH":
    case "EHOSTDOWN":
    case "ENETUNREACH":
    case "ENETDOWN":
      return { ok: false, code: "unreachable", message: TEST_RESULTS.unreachable };
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return { ok: false, code: "host-not-found", message: TEST_RESULTS.hostNotFound };
    case "ECONNRESET":
    case "EPIPE":
      return { ok: false, code: "closed", message: TEST_RESULTS.connectionClosed };
    default:
      // Never echoes error.message: on some platforms it quotes the address it
      // was dialling, and it is not a useful string for an operator anyway.
      return { ok: false, code: "failed", message: TEST_RESULTS.failed };
  }
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

// Pan/tilt and the camera controls talk to a Foscam directly over its CGI API,
// which needs the camera's own address and password. A Home Assistant camera
// has neither on this machine, so these controls cannot reach it.
// Kept short on purpose: it shows in the narrow strip under the pan/tilt pad,
// which cuts off anything longer than the old 41-character password message.
const HOME_ASSISTANT_NO_CONTROLS = "Not available for Home Assistant cameras";

// `getCameraService` is a getter (not a value) for the same reason
// haHandlers takes `getHaClient`: it keeps this module free of import-time
// ordering assumptions about when main.js constructs the service.
// Phase C10: pan / tilt / cruise.
//
// The renderer sends a camera id and one of foscamPtz.PTZ_ACTIONS - never a
// host, never a CGI command and never a credential. This function is the only
// place the two halves meet: it resolves the camera, decrypts its password
// through the store's single decryption point (passwordFromStore, the same one
// testCamera uses) and hands both to the transport. Nothing it returns carries
// a password, a ciphertext or a credentialed URL, which is the rule preload.js
// documents for the whole camera bridge.
// Resolves the camera and its password into the shape the CGI transport wants.
// Returns { ok: true, device } or { ok: false, error } - callers pass the error
// straight back, so it is already operator-facing and already redacted.
//
// This is the ONE place a camera address and a decrypted password meet, for
// movement, controls and capability probing alike. `device` never leaves this
// module: it is handed to camera/foscamPtz.js and then dropped.
function resolveDevice(cameraService, room, id) {
  let store;
  try {
    store = cameraService && cameraService.storeFor(room);
  } catch {
    store = null;
  }
  if (!store) return { ok: false, error: "The camera service is not running." };

  let camera;
  try {
    camera = store.getCamera(asStringId(id));
  } catch (error) {
    return { ok: false, error: safeMessage(error.message, "Could not read the camera.") };
  }
  if (!camera) return { ok: false, error: "That camera no longer exists." };
  if (!camera.enabled) return { ok: false, error: "That camera is disabled." };

  // A Home Assistant camera has no address or password of its own here - Home
  // Assistant holds both - and passwordFromStore() recovers a password by
  // building the camera's MediaMTX path, which a Home Assistant camera
  // correctly never has. Without this, selecting one of these tiles in the grid
  // came back as "Enter the camera password before testing": wrong on both
  // counts, since no password can be entered and nothing was being tested.
  //
  // `camera` rides along on this branch (nowhere else in this function) so
  // ptzCommand can decide whether THIS particular action has a Home Assistant
  // equivalent (camera/homeAssistantPtz.js) before falling back to this
  // answer. cameraControl and cameraControlState never look past `ok: false`,
  // so their behaviour is unchanged.
  if (camera.source === "homeassistant") {
    return { ok: false, error: HOME_ASSISTANT_NO_CONTROLS, homeAssistant: true, camera };
  }

  const secret = passwordFromStore(store, camera.id);
  if (!secret.ok) return { ok: false, error: safeMessage(secret.message, TEST_RESULTS.noPassword) };

  return {
    ok: true,
    device: {
      host: camera.host,
      // Single-port Foscams answer CGI on the RTSP port; httpPort overrides
      // that for anything that separates them.
      port: camera.httpPort || camera.rtspPort || foscamPtz.DEFAULT_HTTP_PORT,
      username: camera.username,
      password: secret.password,
    },
  };
}

// resolveDevice for the CONTROLS - presets, cruise, mirror/flip, night
// vision, prompt volume - rather than pan/tilt. Identical for a mediamtx camera
// and for a Home Assistant camera without direct controls. A Home Assistant
// camera WITH them (an address and login of its own, see validateCamera in
// camera/cameraConfigStore.js) resolves to that login here, because Home
// Assistant's Foscam integration has no equivalent for these controls.
//
// Pan/tilt deliberately keeps using resolveDevice, so such a camera still moves
// through Home Assistant exactly as it did before it had direct controls.
//
// `directControls: true` on a failure means the camera HAS direct controls but
// they cannot be used (most often no password on this machine) - callers show
// that error rather than falling back to Home Assistant.
function resolveControlDevice(cameraService, room, id) {
  const resolved = resolveDevice(cameraService, room, id);
  if (resolved.ok || !resolved.homeAssistant) return resolved;

  const camera = resolved.camera;
  if (!camera.host || !camera.username) return resolved;

  let secret;
  try {
    secret = cameraService.storeFor(room).controlPassword(camera.id);
  } catch (error) {
    secret = { ok: false, error: error && error.message };
  }
  if (!secret || !secret.ok) {
    return {
      ok: false,
      homeAssistant: true,
      directControls: true,
      camera,
      error: safeMessage(secret && secret.error, TEST_RESULTS.noPassword),
    };
  }

  return {
    ok: true,
    homeAssistant: true,
    camera,
    device: {
      host: camera.host,
      port: camera.httpPort || foscamPtz.DEFAULT_HTTP_PORT,
      username: camera.username,
      password: secret.password,
    },
  };
}

// Reorders one room's camera wall. The renderer sends camera IDs it already
// has - never an index, never a position - so a list that has drifted out of
// step with the store is rejected there rather than silently reshuffling the
// wrong cameras.
function reorderCameras(cameraService, room, ids) {
  if (!cameraService) return { ok: false, errors: ["The camera service is not running."] };
  try {
    return cameraService.reorderCameras(room, ids);
  } catch (error) {
    return { ok: false, errors: [safeMessage(error.message, "The camera order could not be saved.")] };
  }
}

// `haPtz` is the one shared camera/homeAssistantPtz.js controller instance for
// the whole process (constructed in server/localServer.js), injected the same
// way `sessions` is for the WebRTC channels below - so its per-camera repeat
// timers persist across invocations of this handler and get torn down in
// exactly one place on shutdown, instead of one controller per call.
async function ptzCommand(cameraService, room, id, action, haPtz) {
  if (!foscamPtz.isKnownAction(action)) {
    return { ok: false, error: "Unknown camera control command." };
  }

  const resolved = resolveDevice(cameraService, room, id);
  if (!resolved.ok) {
    // Pan/tilt/stop still work for a Home Assistant camera - Home Assistant
    // moves it instead of a direct CGI call. Every other pad action (reset,
    // the legacy cruise entries) has no Home Assistant equivalent and falls
    // through to resolveDevice's "not available" answer, unchanged.
    if (resolved.homeAssistant && homeAssistantPtz.isSupportedAction(action)) {
      return ptzCommandOverHomeAssistant(resolved.camera, action, haPtz);
    }
    // Recentre has no Home Assistant equivalent, but a camera with direct
    // controls can take it straight from its own CGI API.
    if (resolved.homeAssistant) {
      const direct = resolveControlDevice(cameraService, room, id);
      if (direct.ok) {
        const result = await foscamPtz.sendPtzCommand({ ...direct.device, action });
        return result.ok ? { ok: true } : { ok: false, error: safeMessage(result.error, "The camera refused the command.") };
      }
    }
    return { ok: false, error: resolved.error };
  }

  const result = await foscamPtz.sendPtzCommand({ ...resolved.device, action });

  return result.ok ? { ok: true } : { ok: false, error: safeMessage(result.error, "The camera refused the command.") };
}

async function ptzCommandOverHomeAssistant(camera, action, haPtz) {
  if (!haPtz) return { ok: false, error: "Home Assistant is not connected." };

  if (action === "stop") {
    haPtz.stop(camera.haEntityId);
    return { ok: true };
  }

  const result = await haPtz.move(camera.haEntityId, action);
  return result.ok ? { ok: true } : { ok: false, error: safeMessage(result.error, "The camera refused the command.") };
}

// The gear panel on a Home Assistant camera's tile: whatever that camera's
// Home Assistant DEVICE offers (camera/homeAssistantCameraControls.js), drawn
// from a live discovery every time the panel opens. `directory` is the one
// shared CameraControlsDirectory built in server/localServer.js.
//
// Entity ids are stripped before anything reaches the renderer. The panel
// names a control by `key` on the way back, and cameraSettingSet looks that
// key up in a FRESH discovery here - so a console page can only ever change
// a control this camera's device really has, never an entity it names.
async function cameraSettingsList(cameraService, room, id, directory) {
  const resolved = resolveHomeAssistantCamera(cameraService, room, id, directory);
  if (!resolved.ok) return { ok: false, error: resolved.error, controls: [] };

  const result = await directory.discover(resolved.camera.haEntityId);
  if (!result.ok) return { ok: false, error: safeMessage(result.error, "Could not reach Home Assistant."), controls: [] };

  return {
    ok: true,
    deviceName: result.deviceName,
    controls: result.controls.map(({ entityId, muteEntityId, ...rendererSafe }) => rendererSafe),
  };
}

async function cameraSettingSet(cameraService, room, id, key, value, directory, getHaClient) {
  const resolved = resolveHomeAssistantCamera(cameraService, room, id, directory);
  if (!resolved.ok) return { ok: false, error: resolved.error };

  const result = await directory.discover(resolved.camera.haEntityId);
  if (!result.ok) return { ok: false, error: safeMessage(result.error, "Could not reach Home Assistant.") };

  const control = result.controls.find((c) => c.key === key);
  if (!control) return { ok: false, error: "This camera has no such setting." };

  const plan = homeAssistantCameraControls.planControlCall(control, value);
  if (!plan.ok) return { ok: false, error: plan.error };

  const client = getHaClient ? getHaClient() : null;
  if (!client) return { ok: false, error: "Home Assistant is not connected." };

  // In order, not in parallel: an unmute must land before the volume that
  // follows it, or the camera briefly reports the new level while muted.
  try {
    for (const call of plan.calls) {
      await client.callService(call.domain, call.service, call.data);
    }
  } catch (error) {
    return { ok: false, error: safeMessage(error && error.message, "Home Assistant refused the change.") };
  }
  return { ok: true };
}

// resolveDevice's Home Assistant branch, turned the right way round for the
// settings panel: a Home Assistant camera is the only kind it serves.
function resolveHomeAssistantCamera(cameraService, room, id, directory) {
  if (!directory) return { ok: false, error: "Home Assistant is not connected." };
  const resolved = resolveDevice(cameraService, room, id);
  if (resolved.ok || !resolved.homeAssistant) {
    return { ok: false, error: resolved.ok ? "This camera has no adjustable settings." : resolved.error };
  }
  return { ok: true, camera: resolved.camera };
}

// Phase C11: the image, night-vision, audio and preset controls that sit beside
// the pad. Same contract as ptzCommand - the renderer sends an action key and,
// where the control takes one, a value whose shape camera/foscamPtz.js declares
// and checks. Neither reaches the device as free text.
async function cameraControl(cameraService, room, id, action, value) {
  if (!foscamPtz.isKnownControl(action)) {
    return { ok: false, error: "Unknown camera control command." };
  }

  const resolved = resolveControlDevice(cameraService, room, id);
  if (!resolved.ok) return { ok: false, error: resolved.error };

  const result = await foscamPtz.sendControlCommand({ ...resolved.device, action, value });
  if (result.ok) return { ok: true };

  return {
    ok: false,
    unsupported: !!result.unsupported,
    error: safeMessage(result.error, "The camera refused the command."),
  };
}

// Asks one camera what controls it has and how they are currently set, so the
// console can render its real state instead of a guess.
//
// CAMERA_PLAN.md is explicit that Foscam models differ, and these controls vary
// far more between models than pan/tilt does - so the console probes rather
// than assumes, and a control this camera does not have arrives switched off.
//
// Every field it returns is a setting, never a credential.
async function cameraControlState(cameraService, room, id) {
  const resolved = resolveControlDevice(cameraService, room, id);
  if (!resolved.ok) return { ok: false, error: resolved.error };

  try {
    const state = await foscamPtz.readControlState(resolved.device);
    return { ok: true, ...state };
  } catch (error) {
    return { ok: false, error: safeMessage(error.message, "Could not read the camera's settings.") };
  }
}

// The tile's Presets panel. One pair of channels for every camera that has
// saved positions, whichever way it is connected: a Foscam wired straight in
// keeps them on the camera and answers over CGI; a Tapo through Home
// Assistant keeps them on the camera too, listed and moved by tapo_control.
//
// Replies to the renderer carry preset NAMES and what the camera can do with
// them - never an entity id. A Foscam through Home Assistant has no preset
// list there (foscam.ptz_preset can only go to a name it is given), so it
// needs direct controls (resolveControlDevice) to have presets at all; without
// them it gets an honest "not available" rather than an empty list.
const PRESET_ACTIONS = new Set(["goto", "save", "delete"]);
const FOSCAM_PRESET_ACTION = { goto: "preset-goto", save: "preset-add", delete: "preset-delete" };

async function cameraPresetList(cameraService, room, id, directory) {
  const resolved = resolveControlDevice(cameraService, room, id);

  if (resolved.ok) {
    const result = await foscamPtz.readPresets(resolved.device);
    if (!result.ok) {
      return {
        ok: true,
        supported: false,
        names: [],
        reason: result.unsupported
          ? "This camera does not have presets."
          : safeMessage(result.error, "Could not read this camera's presets."),
      };
    }
    return { ok: true, supported: true, names: result.names, canSave: true, canDelete: true };
  }

  if (!resolved.homeAssistant || resolved.directControls) return { ok: false, error: resolved.error, names: [] };
  if (!directory) return { ok: false, error: "Home Assistant is not connected.", names: [] };

  const result = await directory.discover(resolved.camera.haEntityId);
  if (!result.ok) return { ok: false, error: safeMessage(result.error, "Could not reach Home Assistant."), names: [] };

  const presets = result.presets;
  if (!presets) {
    return {
      ok: true,
      supported: false,
      names: [],
      reason:
        "Home Assistant does not list presets for this camera. For a Foscam, add its address and login under Direct controls in the Cameras window.",
    };
  }
  if (presets.unavailable) {
    return { ok: true, supported: false, names: [], reason: "Home Assistant says this camera's presets are unavailable right now." };
  }
  return { ok: true, supported: true, names: presets.names, canSave: presets.canSave, canDelete: presets.canDelete };
}

async function cameraPreset(cameraService, room, id, action, name, directory, getHaClient) {
  if (!PRESET_ACTIONS.has(action)) return { ok: false, error: "Unknown preset action." };

  const resolved = resolveControlDevice(cameraService, room, id);

  if (resolved.ok) {
    const result = await foscamPtz.sendControlCommand({
      ...resolved.device,
      action: FOSCAM_PRESET_ACTION[action],
      value: name,
    });
    if (result.ok) return { ok: true };
    return { ok: false, error: safeMessage(result.error, "The camera refused the command.") };
  }

  if (!resolved.homeAssistant || resolved.directControls) return { ok: false, error: resolved.error };
  if (!directory) return { ok: false, error: "Home Assistant is not connected." };

  const result = await directory.discover(resolved.camera.haEntityId);
  if (!result.ok) return { ok: false, error: safeMessage(result.error, "Could not reach Home Assistant.") };

  const plan = homeAssistantCameraControls.planPresetCall(result.presets, action, name);
  if (!plan.ok) return { ok: false, error: plan.error };

  const client = getHaClient ? getHaClient() : null;
  if (!client) return { ok: false, error: "Home Assistant is not connected." };

  try {
    for (const call of plan.calls) {
      await client.callService(call.domain, call.service, call.data);
    }
  } catch (error) {
    return { ok: false, error: safeMessage(error && error.message, "Home Assistant refused the preset.") };
  }
  return { ok: true };
}

// Record a camera's main stream on the server PC (camera/cameraRecorder.js).
// `action` is "start" or "stop"; `mode` is "browser" for a Home Assistant
// camera, whose video the browser records and uploads. A stop for a camera that is not recording is
// a success, so two consoles pressing Stop together do not fight.
async function cameraRecording(cameraService, room, id, action, mode, container) {
  if (action !== "start" && action !== "stop") return { ok: false, error: "Unknown recording action." };
  const recorder = cameraService && cameraService.recorder;
  if (!recorder || !room) return { ok: false, error: "The camera service is not running." };

  const cameraId = asStringId(id);
  try {
    if (action === "stop") {
      const result = await recorder.stop(room.id, cameraId);
      return { ok: true, recording: false, elapsedMs: result.elapsedMs || 0 };
    }

    const camera = (cameraService.cameras || []).find((entry) => entry.id === cameraId && entry.roomId === room.id);
    if (camera && camera.enabled === false) return { ok: false, error: "That camera is disabled." };
    const result = await recorder.start(room.id, camera, { mode: mode === cameraRecorder.BROWSER_MODE ? mode : null, container });
    if (!result.ok) return { ok: false, error: safeMessage(result.error, "Could not start recording.") };
    // `recordingId` exists only for a browser recording, and only the console
    // that started it is told: it is what that page uploads its pieces under.
    return { ok: true, recording: true, elapsedMs: result.elapsedMs, ...(result.recordingId ? { recordingId: result.recordingId } : {}) };
  } catch (error) {
    return { ok: false, error: safeMessage(error && error.message, "Could not change recording.") };
  }
}

// The Recordings window's list: this room's files, newest first, with camera
// names resolved from the room's own camera list. No path leaves this module -
// the window gets file NAMES and asks for one by name.
async function cameraRecordingsList(cameraService, room) {
  const recorder = cameraService && cameraService.recorder;
  if (!recorder || !room) return { ok: false, error: "The camera service is not running.", recordings: [] };
  try {
    const names = {};
    for (const camera of getCameras(cameraService, room)) names[camera.id] = camera.name || camera.id;
    return { ok: true, roomId: room.id, recordings: recorder.listRecordings(room.id, names) };
  } catch (error) {
    return { ok: false, error: safeMessage(error && error.message, "Could not list the recordings."), recordings: [] };
  }
}

// Deletes one of this room's recordings by file name. Operator-level like
// delete-camera and the inventory deletes, pinned to the sender's room; the
// recorder validates the name and refuses a file still being recorded.
async function cameraRecordingDelete(cameraService, room, fileName) {
  const recorder = cameraService && cameraService.recorder;
  if (!recorder || !room) return { ok: false, error: "The camera service is not running." };
  try {
    const result = recorder.deleteRecording(room.id, fileName);
    return result.ok ? { ok: true } : { ok: false, error: safeMessage(result.error, "Could not delete the recording.") };
  } catch (error) {
    return { ok: false, error: safeMessage(error && error.message, "Could not delete the recording.") };
  }
}

// Appends one line to data/camera-disconnects.log (see
// camera/cameraDisconnectLog.js). Fire-and-forget by design: the renderer
// never waits on it and a failure to write is swallowed there, so this can
// never hold up or break a reconnect. Returns { ok } only so a test can tell.
async function logCameraDisconnect(room, record) {
  return { ok: cameraDisconnectLog.logDisconnect(room, record) };
}

function asStringId(value) {
  return typeof value === "string" ? value : String(value == null ? "" : value);
}

// There is deliberately no register(ipcMain, ...) here any more. PLAN.md Phase 3
// retired the Electron IPC path along with preload.js, so every camera
// channel is registered in exactly one place: buildInvokeHandlers() in
// server/localServer.js, behind the ACCESS_TOKEN gate. A second registration
// site would be a way to reach camera administration without that gate.

module.exports = {
  setHaConfigSource,
  getCameras,
  getCameraStatus,
  getStreamInfo,
  listHomeAssistantCameras,
  startWebrtc,
  closeWebrtc,
  logCameraDisconnect,
  saveCamera,
  deleteCamera,
  testCamera,
  restartService,
  ptzCommand,
  reorderCameras,
  cameraControl,
  cameraControlState,
  cameraSettingsList,
  cameraSettingSet,
  cameraPresetList,
  cameraPreset,
  cameraRecording,
  cameraRecordingsList,
  cameraRecordingDelete,
  // Exported for tests and for the web transport's channel table.
  RENDERER_CAMERA_STATES,
  TEST_RESULTS,
  safeMessage,
  clearHaEntityInfoCache,
  HA_ENTITY_INFO_TTL_MS,
};
