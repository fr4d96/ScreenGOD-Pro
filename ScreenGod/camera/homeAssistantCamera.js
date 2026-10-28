const WebSocket = require("ws");

// Resolves a *playable video stream URL* for a Home Assistant camera entity.
//
// WHY A SEPARATE MODULE
//   automation/homeAssistantClient.js is the long-lived, reconnecting HA
//   connection used for state/events/services. Resolving a camera stream is a
//   one-shot request-response exchange (open a socket, authenticate, ask for
//   a stream url or a states list, close), so it does not belong on that
//   persistent connection or its reconnect/backoff machinery. This module
//   opens its own short-lived WebSocket per call and always closes it.
//
// MAIN PROCESS ONLY
//   This file touches no DOM and never requires 'electron'. It is pure Node
//   (ws + http/https), safe to run in the main process or a test runner.
//
// CREDENTIALS
//   config.token is the long-lived HA access token. It authenticates the
//   WebSocket connection only - it is never logged, never thrown into an
//   Error message, and never placed in a returned URL. The URLs this module
//   builds carry a *different*, short-lived, per-entity access_token that HA
//   itself hands back in get_states/camera_stream results; see
//   buildProxyStreamUrl and buildStillImageUrl below for why that one is safe
//   to put in a query string. This project has a real incident on record
//   (v1.0.0 shipped an exe with live HA/Foscam credentials baked in) so this
//   boundary is treated strictly.
//
// TEST SEAM
//   listCameraEntities() and resolveStream() both accept an optional
//   options.sendCommand(config, command, timeoutMs) that replaces
//   sendOneCommand as the transport. Production code never sets it -
//   it defaults to the real one-shot WebSocket helper below. It exists so
//   camera/homeAssistantCamera.test.js can drive this module's logic without
//   opening a real socket, instead of monkey-patching the `ws` module.

const DEFAULT_HOST = "homeassistant.local";
const DEFAULT_PORT = 8123;
const DEFAULT_TIMEOUT_MS = 10000;

// HA's signed HLS path lives for about 5 minutes; refresh before that.
const HLS_EXPIRES_IN_MS = 4 * 60 * 1000;

// entity_id goes straight into a URL path/query, so it is validated rather
// than trusted - same posture as foscamPtz.js's VALUE_KINDS validators.
const ENTITY_ID_RE = /^camera\.[a-z0-9_]+$/;

// HA's SUPPORT_STREAM feature-flag bit. This, together with
// attributes.frontend_stream_type, was the *only* capability signal before
// the camera/capabilities WebSocket command existed. HA 2025.10 dropped
// frontend_stream_type from get_states entirely, so this whole block is now
// strictly a fallback for older cores that don't have camera/capabilities -
// see getCameraCapabilities() and legacyCapabilityFlags() below.
const SUPPORTED_FEATURES_STREAM_BIT = 2;

function normalizeConfig(config) {
  const cfg = config || {};
  return {
    host: cfg.host || DEFAULT_HOST,
    port: cfg.port || DEFAULT_PORT,
    token: cfg.token,
    ssl: cfg.ssl || false,
  };
}

function getHttpBaseUrl(config) {
  const protocol = config.ssl ? "https" : "http";
  return `${protocol}://${config.host}:${config.port}`;
}

function getWebSocketUrl(config) {
  const protocol = config.ssl ? "wss" : "ws";
  return `${protocol}://${config.host}:${config.port}/api/websocket`;
}

function assertValidEntityId(entityId) {
  if (typeof entityId !== "string" || !ENTITY_ID_RE.test(entityId)) {
    throw new Error("Invalid camera entity id.");
  }
}

// One-shot: connect, authenticate, send a single get_states or
// camera/capabilities/camera/stream command, resolve with its result, and
// always close the socket - on success, on failure, and on timeout. Mirrors
// the connect/authenticate/send/message-id pattern in
// homeAssistantClient.js, but as a single Promise instead of a long-lived
// EventEmitter connection. This is the default transport; callers may swap
// it out via options.sendCommand (see the TEST SEAM comment up top).
function sendOneCommand(config, command, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (!config.token) {
      reject(new Error("Home Assistant token is not configured."));
      return;
    }

    let settled = false;
    let ws;
    let timer;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (!ws) return;

      ws.removeAllListeners();

      // The no-op error listener is NOT belt and braces - it is the only
      // thing standing between an unreachable Home Assistant and the whole
      // app quitting, and the try/catch below cannot do its job.
      //
      // Closing a socket that is still CONNECTING does not close it quietly.
      // ws aborts the handshake instead (node_modules/ws/lib/websocket.js,
      // close() -> abortHandshake) and re-emits the failure as an "error"
      // event on a LATER tick - so it lands outside the try/catch, which has
      // already returned, and it lands after removeAllListeners() has taken
      // away the handler that would have caught it. An EventEmitter with no
      // "error" listener THROWS, and a throw on a timer tick in the main
      // process is an uncaughtException, which this app treats as fatal:
      // window closed, app.quit(), exit code 1.
      //
      // That is exactly the shape of the timeout path here - a venue PC off
      // the tailnet, a camera request that never gets a handshake, the
      // timeout firing cleanup on a CONNECTING socket - so the most ordinary
      // network failure this app has was taking the whole app down with it.
      ws.on("error", () => {});

      try {
        ws.close();
      } catch (_err) {
        // already closing/closed - nothing to do
      }
    };

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };

    let url;
    try {
      url = getWebSocketUrl(config);
    } catch (error) {
      reject(new Error("Could not build Home Assistant WebSocket URL."));
      return;
    }

    try {
      ws = new WebSocket(url);
    } catch (error) {
      finish(reject, new Error("Could not reach Home Assistant."));
      return;
    }

    timer = setTimeout(() => {
      finish(reject, new Error("Home Assistant request timed out."));
    }, timeoutMs);

    const messageId = 1;

    ws.on("message", (data) => {
      let message;
      try {
        message = JSON.parse(data);
      } catch (_err) {
        return; // ignore anything unparsable, keep waiting for a real reply
      }

      switch (message.type) {
        case "auth_required":
          ws.send(JSON.stringify({ type: "auth", access_token: config.token }));
          break;

        case "auth_invalid":
          finish(reject, new Error("Home Assistant rejected the token."));
          break;

        case "auth_ok":
          ws.send(JSON.stringify({ id: messageId, ...command }));
          break;

        case "result":
          if (message.id !== messageId) break;
          if (message.success === false) {
            finish(reject, new Error(message.error?.message || "Home Assistant request failed."));
          } else {
            finish(resolve, message.result);
          }
          break;

        default:
          // events and anything else are not relevant to a one-shot request
          break;
      }
    });

    ws.on("error", (error) => {
      finish(reject, new Error(error?.message || "Home Assistant connection error."));
    });

    ws.on("close", () => {
      finish(reject, new Error("Home Assistant connection closed before answering."));
    });
  });
}

// Modern signal (HA 2025.10+): a per-entity camera/capabilities command
// replaced the frontend_stream_type attribute that used to ride along on
// every get_states entry. Unlike get_states, this is scoped to one entity,
// so it never pulls the full state dump just to answer a capability
// question. Returns the raw frontend_stream_types array (e.g.
// ["web_rtc", "hls"]); throws if the command fails or the core doesn't
// support it (older HA), which callers treat as "fall back".
async function getCameraCapabilities(config, entityId, timeoutMs, sendCommand) {
  const result = await sendCommand(config, { type: "camera/capabilities", entity_id: entityId }, timeoutMs);
  const streamTypes = result && result.frontend_stream_types;
  if (!Array.isArray(streamTypes)) {
    throw new Error("Home Assistant did not return camera capabilities.");
  }
  return streamTypes;
}

function capabilityFlagsFromStreamTypes(streamTypes) {
  return {
    supportsWebRtc: streamTypes.includes("web_rtc"),
    supportsHls: streamTypes.includes("hls"),
  };
}

// Fallback capability check for HA cores old enough to not have
// camera/capabilities: attributes.frontend_stream_type, falling back
// further still to the raw SUPPORT_STREAM feature bit. This is the entire
// pre-2025.10 logic, kept verbatim as a fallback rather than deleted.
function legacyCapabilityFlags(attributes) {
  const streamType = attributes.frontend_stream_type;
  const supportedFeatures = attributes.supported_features || 0;
  const hasStreamBit = (supportedFeatures & SUPPORTED_FEATURES_STREAM_BIT) === SUPPORTED_FEATURES_STREAM_BIT;

  if (streamType === "web_rtc") {
    return { supportsWebRtc: true, supportsHls: hasStreamBit };
  }
  if (streamType === "hls") {
    return { supportsWebRtc: false, supportsHls: true };
  }
  return { supportsWebRtc: false, supportsHls: hasStreamBit };
}

// Prefers camera/capabilities; falls back to the legacy attribute/feature-bit
// check for this one entity's attributes if that command fails (unavailable
// on older cores, or any other error) rather than failing the whole caller.
async function getCapabilityFlags(config, entityId, attributes, timeoutMs, sendCommand) {
  try {
    const streamTypes = await getCameraCapabilities(config, entityId, timeoutMs, sendCommand);
    return capabilityFlagsFromStreamTypes(streamTypes);
  } catch (_err) {
    return legacyCapabilityFlags(attributes);
  }
}

async function listCameraEntities(config, options = {}) {
  const cfg = normalizeConfig(config);
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const sendCommand = options.sendCommand || sendOneCommand;

  const states = await sendCommand(cfg, { type: "get_states" }, timeoutMs);
  if (!Array.isArray(states)) return [];

  const cameraStates = states.filter(
    (state) => typeof state.entity_id === "string" && state.entity_id.startsWith("camera.")
  );

  // camera/capabilities is a per-entity round trip. A venue can have many
  // cameras, so these run together rather than one-at-a-time in series; a
  // single entity's capabilities call failing falls back for that entity
  // alone (see getCapabilityFlags) instead of failing the whole list.
  return Promise.all(cameraStates.map((state) => describeState(cfg, state, timeoutMs, sendCommand)));
}

async function describeState(cfg, state, timeoutMs, sendCommand) {
  const attributes = state.attributes || {};
  const flags = await getCapabilityFlags(cfg, state.entity_id, attributes, timeoutMs, sendCommand);
  return {
    entityId: state.entity_id,
    name: attributes.friendly_name || state.entity_id,
    supportsWebRtc: flags.supportsWebRtc,
    supportsHls: flags.supportsHls,
    // HA keeps a dead camera in get_states with state "unavailable"
    // rather than dropping it, so being listed says nothing about
    // whether it is up.
    available: state.state !== "unavailable",
  };
}

// The same answer listCameraEntities() gives, for ONE entity: one get_states
// plus one camera/capabilities call, instead of a capabilities call for
// every camera Home Assistant has. Each camera tile asks this when it starts,
// so with the whole venue's cameras in HA the full listing made a wall of N
// tiles open N x (cameras + 1) sockets at once (2026-10-29). Resolves null
// when HA does not know the entity.
async function describeCameraEntity(config, entityId, options = {}) {
  assertValidEntityId(entityId);
  const cfg = normalizeConfig(config);
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const sendCommand = options.sendCommand || sendOneCommand;

  const states = await sendCommand(cfg, { type: "get_states" }, timeoutMs);
  const state = Array.isArray(states) ? states.find((s) => s.entity_id === entityId) : null;
  if (!state) return null;
  return describeState(cfg, state, timeoutMs, sendCommand);
}

// The entity's own short-lived access_token (attributes.access_token from
// get_states), NOT config.token. HA mints this per-entity token specifically
// so it can be handed to a video element/query string - it is scoped to
// camera_proxy/camera_proxy_stream and expires on its own, unlike the
// long-lived HA_TOKEN this module authenticates with.
function buildProxyStreamUrl(config, entityId, accessToken) {
  assertValidEntityId(entityId);
  const cfg = normalizeConfig(config);
  const base = getHttpBaseUrl(cfg);
  return `${base}/api/camera_proxy_stream/${entityId}?token=${encodeURIComponent(accessToken || "")}`;
}

function buildStillImageUrl(config, entityId, accessToken) {
  assertValidEntityId(entityId);
  const cfg = normalizeConfig(config);
  const base = getHttpBaseUrl(cfg);
  return `${base}/api/camera_proxy/${entityId}?token=${encodeURIComponent(accessToken || "")}`;
}

async function findCameraState(config, entityId, timeoutMs, sendCommand) {
  const cfg = normalizeConfig(config);
  const states = await sendCommand(cfg, { type: "get_states" }, timeoutMs);
  const state = Array.isArray(states) ? states.find((s) => s.entity_id === entityId) : null;
  if (!state) {
    throw new Error("Camera entity was not found in Home Assistant.");
  }
  return state;
}

async function resolveStream(config, entityId, options = {}) {
  assertValidEntityId(entityId);
  const cfg = normalizeConfig(config);
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const prefer = options.prefer || "hls";
  const sendCommand = options.sendCommand || sendOneCommand;

  if (prefer === "webrtc") {
    // Signature kept stable for when the offer/answer exchange is added;
    // deliberately not implemented yet.
    throw new Error("webrtc not implemented");
  }

  if (prefer === "mjpeg") {
    const state = await findCameraState(cfg, entityId, timeoutMs, sendCommand);
    const accessToken = state.attributes && state.attributes.access_token;
    return {
      kind: "mjpeg",
      url: buildProxyStreamUrl(cfg, entityId, accessToken),
      expiresInMs: null,
    };
  }

  // prefer === "hls" (default). camera/capabilities answers for one entity,
  // so it replaces pulling get_states' entire state dump just to read one
  // attribute off it. Only fall back to a get_states call - for older cores
  // without camera/capabilities, or any other failure - when it doesn't
  // answer. Falling back to mjpeg needs attributes.access_token, which only
  // get_states carries, so that extra round trip only happens for cameras
  // that actually end up needing it, not on every call.
  let supportsHls;
  let fallbackState = null;

  try {
    const streamTypes = await getCameraCapabilities(cfg, entityId, timeoutMs, sendCommand);
    supportsHls = streamTypes.includes("hls");
  } catch (_err) {
    fallbackState = await findCameraState(cfg, entityId, timeoutMs, sendCommand);
    supportsHls = legacyCapabilityFlags(fallbackState.attributes || {}).supportsHls;
  }

  if (!supportsHls) {
    const state = fallbackState || (await findCameraState(cfg, entityId, timeoutMs, sendCommand));
    const accessToken = state.attributes && state.attributes.access_token;
    return {
      kind: "mjpeg",
      url: buildProxyStreamUrl(cfg, entityId, accessToken),
      expiresInMs: null,
    };
  }

  const result = await sendCommand(
    cfg,
    { type: "camera/stream", entity_id: entityId, format: "hls" },
    timeoutMs
  );

  const relativeUrl = result && result.url;
  if (typeof relativeUrl !== "string" || !relativeUrl) {
    throw new Error("Home Assistant did not return a stream URL.");
  }

  // HA returns a *relative* path (e.g. "/api/hls/<token>/master_playlist.m3u8");
  // resolve it against this config's own base URL so the caller gets
  // something directly playable.
  const base = getHttpBaseUrl(cfg);
  const absoluteUrl = new URL(relativeUrl, base).toString();

  return {
    kind: "hls",
    url: absoluteUrl,
    expiresInMs: HLS_EXPIRES_IN_MS,
  };
}

module.exports = {
  listCameraEntities,
  describeCameraEntity,
  resolveStream,
  buildProxyStreamUrl,
  buildStillImageUrl,
};
