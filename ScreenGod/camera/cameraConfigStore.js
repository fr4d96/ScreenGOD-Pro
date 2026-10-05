const fs = require("fs");
const path = require("path");

const { redactStreamUrl, WEBRTC_BASE } = require("./mediamtxConfig.js");

// Phase C3 (CAMERA_PLAN.md): the persistent, multi-camera configuration store.
//
// This module replaces the temporary Phase C2 `testCameraSource.js`. It owns:
//
//   - the on-disk camera records (in the ROOM's folder, never the repo)
//   - validation of those records
//   - camera ID derivation and uniqueness
//   - password encryption/decryption via Electron safeStorage
//   - turning enabled cameras into MediaMTX path definitions
//
// WHERE THINGS LIVE, AND WHY THEY LIVE APART
//
// Cameras belong to a room - four per room - so their identity lives with the
// rest of the room:
//
//     data/rooms/<roomId>/cameras.json     id, name, address, ports, enabled
//
// Their passwords deliberately DO NOT:
//
//     <userData>/camera/credentials.json   ciphertext, keyed room -> camera
//
// Rooms are meant to be copyable between machines as self-contained units
// (server/room.js). safeStorage ciphertext is machine- and account-bound, so a
// password copied to another machine cannot be decrypted there. Putting one in
// the room folder would produce a folder that copies without error and yields
// cameras that silently fail to authenticate on the destination machine.
// Splitting them means a copied room arrives with its cameras DEFINED and
// NEEDING PASSWORDS - visible and recoverable instead of silently broken.
//
// This follows the precedent BOOKING_SHEET_SETUP.md already set for the Google
// key file, for exactly the same reason.
//
// SECURITY MODEL
//
//   * Only ciphertext is persisted. The plaintext password exists in memory
//     for exactly as long as it takes to encrypt it (on save) or to assemble
//     the RTSP URL (on config generation).
//   * The assembled RTSP URL is NEVER stored. It is built in
//     buildMediaMtxPaths() and handed straight to the YAML generator.
//   * There is deliberately no getCameraPassword() / getRtspUrl() on this
//     class. Phase C4 exposes an IPC API over this store, and it must have
//     nothing dangerous to expose.
//   * safeStorage is machine- and account-bound (Keychain on macOS, DPAPI on
//     Windows). Ciphertext copied to another machine or user account will NOT
//     decrypt. That is treated as a per-camera error which disables that one
//     camera with an actionable message - never a crash, and never something
//     that takes out the other cameras.

const LOG_PREFIX = "[Camera]";

const SCHEMA_VERSION = 1;

// Sentinel a UI (Phase C6) sends in the password field when the operator did
// not touch it: "keep whatever is already encrypted for this camera". A plain
// string rather than a Symbol so it survives an IPC/JSON round trip.
const KEEP_EXISTING_PASSWORD = "__SCREENGOD_KEEP_EXISTING_PASSWORD__";

const DEFAULT_SUB_STREAM_PATH = "videoSub";
const DEFAULT_MAIN_STREAM_PATH = "videoMain";
const DEFAULT_TRANSPORT = "tcp";

// The rtspTransport values MediaMTX v1.20.1 accepts on a path.
const SUPPORTED_TRANSPORTS = ["tcp", "udp", "multicast", "automatic"];

// Client-side display rotation, in degrees clockwise. Purely cosmetic (a CSS
// transform on the room card), so a bad value silently becomes 0 instead of
// producing a validation error that would stop a camera loading.
const SUPPORTED_ROTATIONS = [0, 90, 180, 270];
const DEFAULT_ROTATION = 0;

function normalizeRotation(value) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") {
    return DEFAULT_ROTATION;
  }
  const n = Number(value);
  return SUPPORTED_ROTATIONS.includes(n) ? n : DEFAULT_ROTATION;
}

const MAX_NAME_LENGTH = 64;
const MAX_ID_LENGTH = 48;

// ---------------------------------------------------------------------------
// Paths under userData
// ---------------------------------------------------------------------------

function getStoreDir(userDataPath) {
  return path.join(userDataPath, "camera");
}

// Machine-bound secrets, shared by every room on this machine. One file rather
// than one per room because safeStorage availability is a property of the
// machine, so a single failure to read it is a single, coherent error.
function getCredentialsPath(userDataPath) {
  return path.join(getStoreDir(userDataPath), "credentials.json");
}

// Pre-split location: one venue-wide file holding identity AND ciphertext.
// Read once by migrateLegacyStore() and then renamed aside.
function getLegacyStorePath(userDataPath) {
  return path.join(getStoreDir(userDataPath), "cameras.json");
}

// Camera identity for one room, inside that room's own folder.
function getRoomStorePath(roomFolderPath) {
  return path.join(roomFolderPath, "cameras.json");
}

// ---------------------------------------------------------------------------
// ID rules (CAMERA_PLAN.md Phase C3)
//
// unique | stable | URL safe | lowercase | usable as a MediaMTX path name.
//
// An ID is derived from the display name ONCE, at creation time. Renaming a
// camera afterwards never changes its ID - the ID is what MediaMTX path names,
// WHEP URLs and (eventually) saved UI layouts are built from.
// ---------------------------------------------------------------------------

const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

// MediaMTX reserves these path names. Our generated names are always
// `cam-<id>-sub` / `cam-<id>-main` so a collision is impossible in practice,
// but the ID is rejected anyway rather than relying on the prefix.
const RESERVED_IDS = new Set(["all", "all_others", "any"]);

function slugifyId(name) {
  const slug = String(name || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "") // strip combining accents
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, MAX_ID_LENGTH)
    .replace(/-$/, "");

  if (!slug || !ID_PATTERN.test(slug) || RESERVED_IDS.has(slug)) return "camera";
  return slug;
}

// Appends -2, -3, ... until the ID is free. Only ever called at creation time.
function uniqueId(baseId, takenIds) {
  if (!takenIds.has(baseId)) return baseId;
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const candidate = `${baseId.slice(0, MAX_ID_LENGTH - 4)}-${suffix}`;
    if (!takenIds.has(candidate)) return candidate;
  }
  // Practically unreachable; deterministic fallback rather than a throw.
  return `${baseId.slice(0, MAX_ID_LENGTH - 14)}-${Date.now().toString(36)}`;
}

// ---------------------------------------------------------------------------
// Validation (CAMERA_PLAN.md Phase C3: reject duplicate IDs, missing host,
// invalid ports, empty names, invalid stream paths, malformed IP/hostname,
// unsupported transport)
// ---------------------------------------------------------------------------

const IPV4_LOOKING = /^[0-9.]+$/;
const HOSTNAME_PATTERN =
  /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const STREAM_PATH_PATTERN = /^[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/;

// The two places a camera's stream can come from. "mediamtx" (the historical,
// only option) republishes a Foscam's own RTSP; "homeassistant" resolves a
// live stream through Home Assistant instead (camera/homeAssistantCamera.js).
const SUPPORTED_SOURCES = ["mediamtx", "homeassistant"];
const DEFAULT_SOURCE = "mediamtx";

// Same shape homeAssistantCamera.js validates entity ids against - duplicated
// rather than imported so this store has no dependency on that module.
const HA_ENTITY_ID_PATTERN = /^camera\.[a-z0-9_]+$/;

function isValidIpv4(value) {
  const parts = value.split(".");
  if (parts.length !== 4) return false;
  return parts.every((part) => /^(0|[1-9][0-9]{0,2})$/.test(part) && Number(part) <= 255);
}

function isValidHost(value) {
  if (!value || /\s/.test(value)) return false;
  // An all-digits-and-dots string is an IP attempt, so hold it to IPv4 rules
  // rather than letting the (looser) hostname pattern wave 192.168.1.999
  // through.
  if (IPV4_LOOKING.test(value)) return isValidIpv4(value);
  return HOSTNAME_PATTERN.test(value);
}

function normalizeStreamPath(value) {
  return String(value == null ? "" : value).trim().replace(/^\/+/, "").replace(/\/+$/, "");
}

function isValidPort(value) {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

function asString(value) {
  return typeof value === "string" ? value.trim() : value == null ? "" : String(value).trim();
}

// Normalises and validates one camera record.
//
// `input`  - raw record (from a UI, a migration, or the JSON file)
// `options.existingIds` - IDs already in use by OTHER cameras
// `options.id`          - keep this ID (an edit); omit to derive a new one
//
// Returns { ok: true, camera } or { ok: false, errors: [...] }.
// `camera` never carries a password - password handling is the caller's job.
function validateCamera(input, { existingIds = new Set(), id = null } = {}) {
  const errors = [];
  const record = input && typeof input === "object" ? input : {};

  const name = asString(record.name);
  if (!name) errors.push("Camera name is required.");
  else if (name.length > MAX_NAME_LENGTH) errors.push(`Camera name must be ${MAX_NAME_LENGTH} characters or fewer.`);

  // Which stream source this camera uses. Undefined/omitted means "mediamtx" -
  // that is the whole back-compat guarantee: every camera record written
  // before this field existed has no `source` and must keep working untouched.
  const source = record.source === undefined || record.source === null ? DEFAULT_SOURCE : asString(record.source);
  if (!SUPPORTED_SOURCES.includes(source)) {
    errors.push(`Source must be one of: ${SUPPORTED_SOURCES.join(", ")}.`);
  }
  const isHomeAssistant = source === "homeassistant";

  // A Home Assistant camera's picture comes through Home Assistant, which owns
  // the RTSP side entirely. It MAY still carry the camera's own address and
  // login - "direct controls" - so presets, cruise, mirror/flip and night
  // vision can reach a Foscam's CGI API, which Home Assistant does not expose.
  // Optional: no address means no direct controls, and then host, httpPort and
  // username are all null, exactly as before this existed. The RTSP fields
  // (rtspPort, stream paths, transport) stay null for it either way.
  const directControls = isHomeAssistant && asString(record.host) !== "";

  // The Foscam/MediaMTX fields below are meaningless for a Home Assistant
  // camera without direct controls. They are stored as null rather than
  // required, while staying exactly as strict as before for a mediamtx camera.
  let host = null;
  if (!isHomeAssistant || directControls) {
    host = asString(record.host);
    if (!host) errors.push("Camera IP address or hostname is required.");
    else if (!isValidHost(host)) errors.push(`"${host}" is not a valid IP address or hostname.`);
  }

  let rtspPort = null;
  if (!isHomeAssistant) {
    const rtspPortRaw = record.rtspPort;
    rtspPort = typeof rtspPortRaw === "number" ? rtspPortRaw : Number.parseInt(asString(rtspPortRaw), 10);
    if (!isValidPort(rtspPort)) errors.push("RTSP port must be a whole number between 1 and 65535.");
  }

  // Optional: the port the camera's own HTTP/CGI API answers on, used for
  // pan/tilt (camera/foscamPtz.js). Left unset it falls back to rtspPort, which
  // is correct on the single-port Foscam models where both share port 88.
  let httpPort = null;
  if (!isHomeAssistant || directControls) {
    const httpPortRaw = record.httpPort;
    if (httpPortRaw !== undefined && httpPortRaw !== null && asString(httpPortRaw) !== "") {
      httpPort =
        typeof httpPortRaw === "number" ? httpPortRaw : Number.parseInt(asString(httpPortRaw), 10);
      if (!isValidPort(httpPort)) {
        errors.push("HTTP port must be a whole number between 1 and 65535.");
        httpPort = null;
      }
    }
  }

  let username = null;
  if (!isHomeAssistant || directControls) {
    username = asString(record.username);
    if (!username) errors.push("Camera username is required.");
    else if (/[\s\u0000-\u001f]/.test(username))
      errors.push("Camera username must not contain spaces or control characters.");
  }

  let subStreamPath = null;
  if (!isHomeAssistant) {
    subStreamPath = normalizeStreamPath(
      record.subStreamPath === undefined ? DEFAULT_SUB_STREAM_PATH : record.subStreamPath
    );
    if (!subStreamPath) errors.push("Substream path is required (for example videoSub).");
    else if (!STREAM_PATH_PATTERN.test(subStreamPath)) errors.push(`"${subStreamPath}" is not a valid stream path.`);
  }

  // The main stream is optional: a camera with no main stream simply gets no
  // cam-<id>-main path, and Phase C5's expanded view falls back to the sub.
  let mainStreamPath = null;
  if (!isHomeAssistant) {
    mainStreamPath = normalizeStreamPath(
      record.mainStreamPath === undefined ? DEFAULT_MAIN_STREAM_PATH : record.mainStreamPath
    );
    if (mainStreamPath && !STREAM_PATH_PATTERN.test(mainStreamPath)) {
      errors.push(`"${mainStreamPath}" is not a valid stream path.`);
    }
  }

  let transport = null;
  if (!isHomeAssistant) {
    transport = (asString(record.transport) || DEFAULT_TRANSPORT).toLowerCase();
    if (!SUPPORTED_TRANSPORTS.includes(transport)) {
      errors.push(`Transport must be one of: ${SUPPORTED_TRANSPORTS.join(", ")}.`);
    }
  }

  // The Home Assistant entity id is the mirror image of the fields above:
  // required and validated only for a Home Assistant camera, null otherwise
  // so a mediamtx camera never carries a meaningless HA field.
  let haEntityId = null;
  if (isHomeAssistant) {
    haEntityId = asString(record.haEntityId);
    if (!haEntityId || !HA_ENTITY_ID_PATTERN.test(haEntityId)) {
      errors.push(`Home Assistant entity id is required and must look like "camera.front_door".`);
    }
  }

  // ID: reuse on edit, derive from the name on create. Either way it must end
  // up unique and usable as part of a MediaMTX path name.
  let finalId;
  if (id !== null && id !== undefined) {
    finalId = asString(id).toLowerCase();
    if (!ID_PATTERN.test(finalId) || finalId.length > MAX_ID_LENGTH || RESERVED_IDS.has(finalId)) {
      errors.push(`"${finalId}" is not a valid camera ID.`);
    }
  } else {
    const explicit = asString(record.id).toLowerCase();
    const base = explicit ? slugifyId(explicit) : slugifyId(name);
    finalId = uniqueId(base, existingIds);
  }
  if (existingIds.has(finalId)) errors.push(`Camera ID "${finalId}" is already in use.`);

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    camera: {
      id: finalId,
      name,
      enabled: record.enabled === undefined ? true : !!record.enabled,
      source,
      host,
      rtspPort,
      httpPort,
      username,
      subStreamPath,
      mainStreamPath: mainStreamPath || null,
      transport,
      rotation: normalizeRotation(record.rotation),
      haEntityId,
      // No encryptedPassword and no roomId: the ciphertext lives in this
      // machine's credential file, and the room is the folder this record is
      // written into. A validated camera is pure identity.
    },
  };
}

// ---------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------

class CameraConfigStore {
  // `safeStorage` is injected rather than required from "electron" so these
  // camera modules stay testable and free of an Electron import (same reason
  // CameraService takes userDataPath instead of calling app.getPath()).
  constructor({ userDataPath, safeStorage = null, room } = {}) {
    if (!room) throw new Error("CameraConfigStore requires a room - cameras belong to a room.");

    this.userDataPath = userDataPath;
    this.safeStorage = safeStorage;

    // The room this store speaks for. Its id keys the credential file; its
    // folder holds the identity file.
    this.room = room;
    this.roomId = room.id;

    this.storePath = getRoomStorePath(room.folderPath);
    this.credentialsPath = getCredentialsPath(userDataPath);

    this.config = defaultConfig();

    // cameraId -> base64 ciphertext, for THIS room only. Never written into
    // `config`, so it can never reach the room folder.
    this.credentials = {};

    this.loaded = false;
    this.existedOnDisk = false;
    this.loadError = null;
    this.credentialsError = null;

    // Logged once per process, not once per camera, so an unavailable Keychain
    // doesn't produce a wall of identical lines.
    this.warnedEncryptionUnavailable = false;
  }

  // ---- encryption ---------------------------------------------------------

  isEncryptionAvailable() {
    try {
      return !!this.safeStorage && this.safeStorage.isEncryptionAvailable();
    } catch {
      return false;
    }
  }

  // Plaintext in, base64 ciphertext out. Returns null on failure - the caller
  // must treat that as "refuse to persist", never as "store it in the clear".
  _encrypt(plaintext) {
    if (!this.isEncryptionAvailable()) return null;
    try {
      return this.safeStorage.encryptString(String(plaintext)).toString("base64");
    } catch (error) {
      console.error(`${LOG_PREFIX} Could not encrypt camera password:`, error.message);
      return null;
    }
  }

  // The ONLY decryption point in ScreenGod, called only from
  // buildMediaMtxPaths() and controlPassword() in the main process. Returns
  // { ok: true, password } or { ok: false, error } - never throws, so one
  // undecryptable camera cannot take out the others.
  _decrypt(camera) {
    const encryptedPassword = this.credentials[camera.id];
    if (!encryptedPassword) {
      // The expected state for a room folder copied from another machine: the
      // camera is fully defined, its password simply did not travel with it.
      return { ok: false, error: "No password is stored for this camera on this computer. Enter it in camera settings." };
    }
    if (!this.isEncryptionAvailable()) {
      return {
        ok: false,
        error:
          "Operating-system encryption is unavailable, so the saved camera password cannot be decrypted.",
      };
    }
    try {
      const password = this.safeStorage.decryptString(Buffer.from(encryptedPassword, "base64"));
      if (typeof password !== "string" || password.length === 0) {
        return { ok: false, error: "The stored camera password decrypted to an empty value. Re-enter it." };
      }
      return { ok: true, password };
    } catch {
      // safeStorage keys are bound to this machine and user account, so this is
      // the expected outcome when a store file is copied between computers or
      // the Keychain/DPAPI entry is lost. Deliberately does not echo the error
      // detail, which on some platforms can quote key material.
      return {
        ok: false,
        error:
          "The stored password could not be decrypted on this computer. Passwords are encrypted per machine and user account - re-enter this camera's password.",
      };
    }
  }

  hasPassword(id) {
    return !!this.credentials[id];
  }

  // The password for a Home Assistant camera's direct controls. Such a camera
  // never gets a MediaMTX path, so buildMediaMtxPaths() - the way every other
  // stored password is reached - has nothing to hand back for it. Main process
  // only; refuses anything that is not a Home Assistant camera with an
  // address, so it cannot become a general way to read a password out.
  controlPassword(id) {
    const camera = this.getCamera(id);
    if (!camera || camera.source !== "homeassistant" || !camera.host) {
      return { ok: false, error: "This camera has no direct controls." };
    }
    return this._decrypt(camera);
  }

  // ---- load / save --------------------------------------------------------

  load() {
    this.loadError = null;

    let raw;
    try {
      raw = fs.readFileSync(this.storePath, "utf8");
      this.existedOnDisk = true;
    } catch (error) {
      if (error.code !== "ENOENT") {
        this.loadError = error.message;
        console.error(`${LOG_PREFIX} Could not read ${this.storePath}: ${error.message}`);
      }
      this.existedOnDisk = false;
      this.config = defaultConfig();
      this.loadCredentials();
      this.loaded = true;
      return this.config;
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      // Never silently overwrite something we failed to understand: move it
      // aside so the operator can recover it, and carry on with an empty store
      // rather than refusing to start.
      const backup = `${this.storePath}.invalid-${Date.now()}`;
      try {
        fs.renameSync(this.storePath, backup);
        console.error(
          `${LOG_PREFIX} Camera configuration is not valid JSON (${error.message}). ` +
            `The file was moved to ${backup} and an empty configuration is being used.`
        );
      } catch {
        console.error(`${LOG_PREFIX} Camera configuration is not valid JSON (${error.message}).`);
      }
      this.loadError = error.message;
      this.existedOnDisk = false;
      this.config = defaultConfig();
      this.loadCredentials();
      this.loaded = true;
      return this.config;
    }

    this.config = normalizeStoredConfig(parsed);
    this.loadCredentials();
    this.loaded = true;
    return this.config;
  }

  // Reads this machine's credential file and keeps only this room's slice.
  // A missing file is normal (no camera has been given a password here yet);
  // an unreadable one is reported and treated as empty, which disables the
  // cameras with an actionable message rather than crashing startup.
  loadCredentials() {
    this.credentialsError = null;
    this.credentials = {};

    let raw;
    try {
      raw = fs.readFileSync(this.credentialsPath, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") {
        this.credentialsError = error.message;
        console.error(`${LOG_PREFIX} Could not read ${this.credentialsPath}: ${error.message}`);
      }
      return this.credentials;
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      // Same rule as the identity file: never silently overwrite something we
      // could not understand. Moving it aside loses no identity, only the
      // machine-bound ciphertext, which is re-enterable by design.
      const backup = `${this.credentialsPath}.invalid-${Date.now()}`;
      try {
        fs.renameSync(this.credentialsPath, backup);
        console.error(
          `${LOG_PREFIX} Camera credentials are not valid JSON (${error.message}). ` +
            `The file was moved to ${backup}; camera passwords must be re-entered.`
        );
      } catch {
        console.error(`${LOG_PREFIX} Camera credentials are not valid JSON (${error.message}).`);
      }
      this.credentialsError = error.message;
      return this.credentials;
    }

    this.credentials = readRoomCredentials(parsed, this.roomId);
    return this.credentials;
  }

  ensureLoaded() {
    if (!this.loaded) this.load();
    return this.config;
  }

  // Atomic (temp file + rename) and 0600, matching how the MediaMTX YAML is
  // written. Returns { ok } / { ok: false, error }.
  save() {
    try {
      this.room.ensureFolder();
      const tempPath = `${this.storePath}.tmp`;
      fs.writeFileSync(tempPath, `${JSON.stringify(this.config, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tempPath, this.storePath);
      this.existedOnDisk = true;
      return { ok: true };
    } catch (error) {
      console.error(`${LOG_PREFIX} Could not save camera configuration:`, error.message);
      return { ok: false, error: error.message };
    }
  }

  // Read-modify-write of the machine-wide credential file: it holds every
  // room's ciphertext, so this room may only replace its own slice. Written
  // 0600 and atomically, exactly like the identity file.
  saveCredentials() {
    let whole = { schemaVersion: SCHEMA_VERSION, rooms: {} };
    try {
      const raw = fs.readFileSync(this.credentialsPath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && parsed.rooms && typeof parsed.rooms === "object") {
        whole = { schemaVersion: SCHEMA_VERSION, rooms: { ...parsed.rooms } };
      }
    } catch {
      // Missing or unreadable: start a fresh file. Other rooms' ciphertext can
      // be lost here only if the file was already unreadable, in which case it
      // was lost anyway - and passwords are re-enterable by design.
    }

    if (Object.keys(this.credentials).length === 0) {
      delete whole.rooms[this.roomId];
    } else {
      whole.rooms[this.roomId] = { ...this.credentials };
    }

    try {
      fs.mkdirSync(getStoreDir(this.userDataPath), { recursive: true });
      const tempPath = `${this.credentialsPath}.tmp`;
      fs.writeFileSync(tempPath, `${JSON.stringify(whole, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tempPath, this.credentialsPath);
      return { ok: true };
    } catch (error) {
      console.error(`${LOG_PREFIX} Could not save camera credentials:`, error.message);
      return { ok: false, error: error.message };
    }
  }

  // ---- reads --------------------------------------------------------------

  isServiceEnabled() {
    return this.ensureLoaded().enabled !== false;
  }

  getCamera(id) {
    return this.ensureLoaded().cameras.find((camera) => camera.id === id) || null;
  }

  // Credential-free view, suitable for handing to the renderer in Phase C4.
  // `encryptedPassword` is stripped (there is no reason for a UI to see even
  // the ciphertext) and replaced with a boolean.
  listCameras() {
    return this.ensureLoaded().cameras.map((camera) => this._safe(camera));
  }

  // Credential-free view of one camera, with `hasPassword` answered from this
  // machine's credential file rather than from the record.
  _safe(camera) {
    return toSafeCamera(camera, this.hasPassword(camera.id));
  }

  // ---- writes -------------------------------------------------------------

  // Creates a camera. `input.password` is the plaintext, used once and then
  // discarded. Returns { ok, camera } or { ok: false, errors }.
  addCamera(input) {
    this.ensureLoaded();

    const existingIds = new Set(this.config.cameras.map((camera) => camera.id));
    const validation = validateCamera(input, { existingIds });
    if (!validation.ok) return validation;

    // A Home Assistant camera has no password of its own on this machine.
    // Home Assistant holds the Foscam's credentials; ScreenGod authenticates to
    // Home Assistant (HA_TOKEN) and never to the camera. So there is nothing to
    // encrypt and nothing to write to the credential file - and deliberately no
    // empty ciphertext either, which would later read as a real stored password.
    //
    // The exception is direct controls (see validateCamera): a Home Assistant
    // camera given its own address keeps that login's password here, exactly
    // as a mediamtx camera does. Optional even then - without it the camera is
    // saved and its controls say a password is needed.
    const isHomeAssistant = validation.camera.source === "homeassistant";
    const password = input && input.password;
    const passwordGiven =
      password !== KEEP_EXISTING_PASSWORD && password !== undefined && password !== null && password !== "";

    let encrypted = null;
    if (!isHomeAssistant || (validation.camera.host && passwordGiven)) {
      if (!passwordGiven) {
        return { ok: false, errors: ["A password is required when adding a camera."] };
      }

      encrypted = this._encrypt(password);
      if (!encrypted) {
        return { ok: false, errors: [this._encryptionUnavailableMessage()] };
      }
    }

    // Identity and ciphertext part company here and never meet again on disk.
    const camera = { ...validation.camera };
    this.config.cameras.push(camera);
    if (encrypted) this.credentials[camera.id] = encrypted;

    const saved = this.save();
    if (!saved.ok) {
      this.config.cameras.pop();
      delete this.credentials[camera.id];
      return { ok: false, errors: [`Could not save camera configuration: ${saved.error}`] };
    }

    const savedCredentials = this.saveCredentials();
    if (!savedCredentials.ok) {
      // Identity is already on disk. Roll it back too rather than leaving a
      // camera that exists but can never authenticate.
      this.config.cameras.pop();
      delete this.credentials[camera.id];
      this.save();
      return { ok: false, errors: [`Could not save camera credentials: ${savedCredentials.error}`] };
    }
    return { ok: true, camera: this._safe(camera) };
  }

  // Edits a camera. The ID never changes, whatever the name does.
  //
  // Password handling (what Phase C6's form needs):
  //   password === KEEP_EXISTING_PASSWORD  -> keep the stored ciphertext
  //   password omitted / undefined         -> keep the stored ciphertext
  //   password is a non-empty string       -> re-encrypt and replace
  //   password === ""                      -> rejected (use the sentinel)
  updateCamera(id, input) {
    this.ensureLoaded();

    const index = this.config.cameras.findIndex((camera) => camera.id === id);
    if (index === -1) return { ok: false, errors: [`No camera with ID "${id}".`] };

    const current = this.config.cameras[index];
    const existingIds = new Set(
      this.config.cameras.filter((camera) => camera.id !== id).map((camera) => camera.id)
    );

    const merged = { ...this._safe(current), ...(input || {}) };
    const validation = validateCamera(merged, { existingIds, id });
    if (!validation.ok) return validation;

    const password = input ? input.password : undefined;
    const previousCredential = this.credentials[id];
    let encryptedPassword = previousCredential;

    if (password !== undefined && password !== null && password !== KEEP_EXISTING_PASSWORD) {
      if (password === "") {
        return {
          ok: false,
          errors: ["Password cannot be blank. Leave the field untouched to keep the existing password."],
        };
      }
      const encrypted = this._encrypt(password);
      if (!encrypted) return { ok: false, errors: [this._encryptionUnavailableMessage()] };
      encryptedPassword = encrypted;
    }

    // A Home Assistant camera whose direct controls were cleared (or that
    // never had any) has no business keeping a camera password on this machine.
    if (validation.camera.source === "homeassistant" && !validation.camera.host) {
      encryptedPassword = undefined;
    }

    const updated = { ...validation.camera };
    this.config.cameras[index] = updated;

    const saved = this.save();
    if (!saved.ok) {
      this.config.cameras[index] = current;
      return { ok: false, errors: [`Could not save camera configuration: ${saved.error}`] };
    }

    // Only touch the credential file when the password actually changed - an
    // ordinary rename must not rewrite a machine-wide secrets file.
    if (encryptedPassword !== previousCredential) {
      if (encryptedPassword) this.credentials[id] = encryptedPassword;
      else delete this.credentials[id];

      const savedCredentials = this.saveCredentials();
      if (!savedCredentials.ok) {
        if (previousCredential) this.credentials[id] = previousCredential;
        else delete this.credentials[id];
        this.config.cameras[index] = current;
        this.save();
        return { ok: false, errors: [`Could not save camera credentials: ${savedCredentials.error}`] };
      }
    }
    return { ok: true, camera: this._safe(updated) };
  }

  deleteCamera(id) {
    this.ensureLoaded();
    const index = this.config.cameras.findIndex((camera) => camera.id === id);
    if (index === -1) return { ok: false, errors: [`No camera with ID "${id}".`] };

    const [removed] = this.config.cameras.splice(index, 1);
    const saved = this.save();
    if (!saved.ok) {
      this.config.cameras.splice(index, 0, removed);
      return { ok: false, errors: [`Could not save camera configuration: ${saved.error}`] };
    }

    // Identity is gone, so the orphaned ciphertext must go too - otherwise a
    // camera later recreated with the same id would silently inherit a stale
    // password. A failure here is logged, not fatal: the camera IS deleted.
    if (this.credentials[id]) {
      delete this.credentials[id];
      const savedCredentials = this.saveCredentials();
      if (!savedCredentials.ok) {
        console.error(
          `${LOG_PREFIX} Camera "${id}" was deleted but its stored password could not be removed ` +
            `from ${this.credentialsPath}: ${savedCredentials.error}`
        );
      }
    }
    return { ok: true, id };
  }

  // Puts the cameras in the order given. `ids` must name exactly the cameras
  // that exist - no additions, no omissions, no duplicates - so a stale or
  // hand-made list can never drop a camera from the room by reordering it.
  //
  // Array order IS the wall order: server/localServer.js hands the list to the
  // console in this order and the grid is built from it. Nothing else depends
  // on it - MediaMTX paths are keyed by camera id, so a reorder changes no
  // stream, no path and no credential.
  reorderCameras(ids) {
    this.ensureLoaded();

    if (!Array.isArray(ids)) {
      return { ok: false, errors: ["A camera order must be a list of camera IDs."] };
    }

    const wanted = ids.map((id) => String(id == null ? "" : id));
    if (new Set(wanted).size !== wanted.length) {
      return { ok: false, errors: ["That camera order repeats a camera."] };
    }

    const current = this.config.cameras.map((camera) => camera.id);
    const sameSet =
      wanted.length === current.length && wanted.every((id) => current.includes(id));
    if (!sameSet) {
      return {
        ok: false,
        errors: ["That camera order does not match this room's cameras."],
      };
    }

    const before = this.config.cameras;
    this.config.cameras = wanted.map((id) => before.find((camera) => camera.id === id));

    const saved = this.save();
    if (!saved.ok) {
      this.config.cameras = before;
      return { ok: false, errors: [`Could not save camera order: ${saved.error}`] };
    }
    return { ok: true, order: wanted };
  }

  setCameraEnabled(id, enabled) {
    return this.updateCamera(id, { enabled: !!enabled });
  }

  _encryptionUnavailableMessage() {
    if (!this.warnedEncryptionUnavailable) {
      this.warnedEncryptionUnavailable = true;
      console.error(
        `${LOG_PREFIX} Operating-system encryption (safeStorage) is unavailable, so camera passwords ` +
          `cannot be stored. ScreenGod will NOT fall back to storing them in plain text. ` +
          `Existing cameras keep working only if their password can still be decrypted.`
      );
    }
    return (
      "Operating-system encryption is unavailable on this machine, so the camera password cannot be " +
      "saved. ScreenGod will not store passwords in plain text."
    );
  }

  // ---- MediaMTX path generation -------------------------------------------

  // Turns the stored cameras into the `paths` map mediamtxConfig expects, plus
  // a credential-free description of every camera for status reporting.
  //
  // This is the ONE place a password is decrypted and the ONE place an RTSP
  // URL with credentials is assembled. The credentialed URL exists only inside
  // the returned `paths` object, on its way to the generated YAML.
  buildMediaMtxPaths() {
    this.ensureLoaded();

    const paths = {};
    const cameras = [];
    const serviceEnabled = this.isServiceEnabled();

    for (const stored of this.config.cameras) {
      const description = describeCamera(stored, this.hasPassword(stored.id), this.room.id);

      if (!serviceEnabled) {
        description.state = "disabled";
        description.error = "The camera service is disabled in configuration.";
        cameras.push(description);
        continue;
      }
      if (!stored.enabled) {
        // A disabled camera generates NO MediaMTX paths at all.
        description.state = "disabled";
        cameras.push(description);
        continue;
      }

      if (stored.source === "homeassistant") {
        // A Home Assistant camera's stream is resolved live through
        // homeAssistantCamera.js (ipc/cameraHandlers.js), never through
        // MediaMTX - it has no host/rtspPort/username to build an RTSP URL
        // from, and MediaMTX has no business pulling it. It still gets a
        // description for status reporting, just never a paths entry.
        description.state = "unknown";
        cameras.push(description);
        continue;
      }

      const decrypted = this._decrypt(stored);
      if (!decrypted.ok) {
        // Per-camera failure: this camera gets no paths and a clear message.
        // Every other camera is completely unaffected.
        description.state = "error";
        description.error = decrypted.error;
        cameras.push(description);
        continue;
      }

      const subSource = buildRtspUrl(stored, decrypted.password, stored.subStreamPath);
      paths[description.subPathName] = {
        source: subSource,
        rtspTransport: stored.transport,
        // Nothing streams the substream any more (FORCE_MAIN_STREAM in
        // control_section/cameraStream.js), so pulling it continuously only
        // held an RTSP session open against every camera for no viewer. It
        // stays defined as a fallback for cameras with no main path.
        sourceOnDemand: true,
      };
      description.redactedSubSource = redactStreamUrl(subSource);

      if (stored.mainStreamPath) {
        const mainSource = buildRtspUrl(stored, decrypted.password, stored.mainStreamPath);
        paths[description.mainPathName] = {
          source: mainSource,
          rtspTransport: stored.transport,
          // Every view streams this path now, so it takes over the role the
          // substream used to have: pulled continuously, so a tile is live the
          // instant it appears and cameraService can watch it for liveness.
          // The session count per camera is unchanged - it is the same single
          // pull it always was, on the main stream instead of the sub.
          sourceOnDemand: false,
        };
        description.redactedMainSource = redactStreamUrl(mainSource);
      }

      description.state = "unknown";
      cameras.push(description);
    }

    return { paths, cameras, serviceEnabled };
  }

  // ---- one-time migration from the Phase C2 .env test camera --------------

  // Phase C2 kept the single test camera in `.env` (FOSCAM_TEST_*). Without a
  // settings UI (Phase C6) that is the only practical way to get a password
  // into the store, so the first run with no store file seeds itself from
  // those variables and encrypts the password.
  //
  // Runs only when there is no store file at all, so it cannot resurrect a
  // camera the operator has deleted.
  migrateFromEnv(env = process.env) {
    this.ensureLoaded();

    if (this.existedOnDisk) return { migrated: false, reason: "camera configuration already exists" };
    if (this.credentialsError) return { migrated: false, reason: "camera credentials are unreadable" };
    if (this.config.cameras.length > 0) return { migrated: false, reason: "cameras already configured" };

    const read = (key) => {
      const value = env[key];
      return typeof value === "string" ? value.trim() : "";
    };

    const host = read("FOSCAM_TEST_HOST");
    const rtspPort = read("FOSCAM_TEST_RTSP_PORT");
    const username = read("FOSCAM_TEST_USERNAME");
    const password = read("FOSCAM_TEST_PASSWORD");

    const missing = [];
    if (!host) missing.push("FOSCAM_TEST_HOST");
    if (!rtspPort) missing.push("FOSCAM_TEST_RTSP_PORT");
    if (!username) missing.push("FOSCAM_TEST_USERNAME");
    if (!password) missing.push("FOSCAM_TEST_PASSWORD");
    if (missing.length > 0) {
      return { migrated: false, reason: `no FOSCAM_TEST_* camera in .env (missing: ${missing.join(", ")})` };
    }

    const result = this.addCamera({
      name: read("FOSCAM_TEST_NAME") || "Entrance",
      host,
      rtspPort,
      username,
      password,
      subStreamPath: read("FOSCAM_TEST_SUB_PATH") || DEFAULT_SUB_STREAM_PATH,
      mainStreamPath: read("FOSCAM_TEST_MAIN_PATH") || DEFAULT_MAIN_STREAM_PATH,
      transport: DEFAULT_TRANSPORT,
      enabled: true,
    });

    if (!result.ok) {
      console.error(
        `${LOG_PREFIX} Could not migrate the .env test camera into camera configuration: ${result.errors.join(" ")}`
      );
      return { migrated: false, reason: result.errors.join(" ") };
    }

    console.log(
      `${LOG_PREFIX} Migrated the .env test camera into ${this.storePath} as "${result.camera.name}" ` +
        `(id "${result.camera.id}"). Its password is now encrypted with the operating-system keystore; ` +
        `the FOSCAM_TEST_* lines in .env can be removed.`
    );
    return { migrated: true, camera: result.camera };
  }
}

// ---------------------------------------------------------------------------
// One-time migration off the pre-split, venue-wide store
// ---------------------------------------------------------------------------

// Before the split, every camera on the machine lived in one file under
// userData, identity and ciphertext together. This distributes that file into
// the new shape - identity into each room's folder, ciphertext into the
// machine's credential file - and then renames the old file aside.
//
// Which room does a camera go to? Its `roomId` if that names a room we know
// (the field existed pre-split, "carried through, never acted on"), otherwise
// `fallbackRoom`. That mirrors roomRegistry's own legacy migration, which puts
// unattributed venue-wide data into the default room.
//
// Runs across ALL rooms at once rather than lazily per room: a half-migrated
// store - some cameras moved, the legacy file still present - is a state
// nobody could reason about afterwards.
function migrateLegacyStore({ userDataPath, safeStorage = null, rooms = [], fallbackRoom = null } = {}) {
  const legacyPath = getLegacyStorePath(userDataPath);

  let raw;
  try {
    raw = fs.readFileSync(legacyPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { migrated: false, reason: "no pre-split camera store" };
    console.error(`${LOG_PREFIX} Could not read ${legacyPath}: ${error.message}`);
    return { migrated: false, reason: error.message };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    console.error(
      `${LOG_PREFIX} The pre-split camera store at ${legacyPath} is not valid JSON (${error.message}). ` +
        `It has been left untouched - move it aside by hand once you have recovered anything you need.`
    );
    return { migrated: false, reason: error.message };
  }

  const legacyCameras = Array.isArray(parsed && parsed.cameras) ? parsed.cameras : [];
  const target = fallbackRoom || rooms[0] || null;
  if (!target) return { migrated: false, reason: "no room to migrate cameras into" };

  const byRoomId = new Map(rooms.map((room) => [room.id, room]));

  // Group first, write once per room: one save per room rather than per camera.
  const grouped = new Map();
  for (const legacy of legacyCameras) {
    if (!legacy || typeof legacy !== "object") continue;
    const room = (legacy.roomId && byRoomId.get(legacy.roomId)) || target;
    if (!grouped.has(room.id)) grouped.set(room.id, { room, cameras: [] });
    grouped.get(room.id).cameras.push(legacy);
  }

  const summary = [];
  for (const { room, cameras } of grouped.values()) {
    const store = new CameraConfigStore({ userDataPath, safeStorage, room });
    store.ensureLoaded();

    // Never overwrite a room that already has its own camera file.
    if (store.existedOnDisk && store.config.cameras.length > 0) {
      summary.push(`${room.id}: skipped (already has cameras.json)`);
      continue;
    }

    store.config = normalizeStoredConfig({ ...parsed, cameras });
    for (const legacy of cameras) {
      const id = asString(legacy.id).toLowerCase();
      if (id && typeof legacy.encryptedPassword === "string" && legacy.encryptedPassword) {
        store.credentials[id] = legacy.encryptedPassword;
      }
    }

    const saved = store.save();
    const savedCredentials = store.saveCredentials();
    if (!saved.ok || !savedCredentials.ok) {
      console.error(
        `${LOG_PREFIX} Could not migrate cameras into room "${room.id}": ` +
          `${saved.error || savedCredentials.error}. The pre-split store is being left in place.`
      );
      return { migrated: false, reason: saved.error || savedCredentials.error };
    }
    summary.push(`${room.id}: ${store.config.cameras.length} camera(s)`);
  }

  // Renamed rather than deleted: the ciphertext in it is the only copy of
  // those passwords, and this is the operator's undo.
  const archived = `${legacyPath}.migrated-${Date.now()}`;
  try {
    fs.renameSync(legacyPath, archived);
  } catch (error) {
    console.error(
      `${LOG_PREFIX} Cameras were migrated, but the pre-split store could not be renamed ` +
        `(${error.message}). Remove ${legacyPath} by hand, or it will be migrated again.`
    );
  }

  console.log(
    `${LOG_PREFIX} Migrated the pre-split camera store into per-room files ` +
      `(${summary.join("; ") || "no cameras"}). Identity now lives in each room's folder; ` +
      `passwords stay on this machine in ${getCredentialsPath(userDataPath)}. ` +
      `The old file was renamed to ${archived}.`
  );
  return { migrated: true, rooms: summary };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function defaultConfig() {
  return { schemaVersion: SCHEMA_VERSION, enabled: true, cameras: [] };
}

// Defensive normalisation of whatever was on disk: a hand-edited or
// half-written file must not be able to crash startup.
function normalizeStoredConfig(parsed) {
  const config = defaultConfig();
  if (!parsed || typeof parsed !== "object") return config;

  config.schemaVersion = Number.isInteger(parsed.schemaVersion) ? parsed.schemaVersion : SCHEMA_VERSION;
  config.enabled = parsed.enabled === undefined ? true : !!parsed.enabled;

  const seen = new Set();
  const cameras = Array.isArray(parsed.cameras) ? parsed.cameras : [];

  for (const raw of cameras) {
    if (!raw || typeof raw !== "object") continue;

    const id = asString(raw.id).toLowerCase();
    if (!id || !ID_PATTERN.test(id) || id.length > MAX_ID_LENGTH || RESERVED_IDS.has(id)) {
      console.error(`${LOG_PREFIX} Ignoring a camera with an invalid ID in camera configuration.`);
      continue;
    }
    if (seen.has(id)) {
      // Duplicate IDs are rejected rather than silently merged - two cameras
      // sharing one MediaMTX path name would be a confusing failure later.
      console.error(`${LOG_PREFIX} Ignoring a duplicate camera ID "${id}" in camera configuration.`);
      continue;
    }
    seen.add(id);

    const port = typeof raw.rtspPort === "number" ? raw.rtspPort : Number.parseInt(asString(raw.rtspPort), 10);
    const httpPortRaw =
      typeof raw.httpPort === "number" ? raw.httpPort : Number.parseInt(asString(raw.httpPort), 10);

    // The stored `source` has to be read back here as well as written in
    // validateCamera: this function rebuilds every camera from a whitelist, so
    // a field it does not name is silently dropped. Leaving `source` out made a
    // Home Assistant camera come back off disk as a MediaMTX one with no
    // password. Anything unrecognised - including absent, which is every camera
    // stored before this field existed - normalises to "mediamtx".
    const source = asString(raw.source).toLowerCase() === "homeassistant" ? "homeassistant" : "mediamtx";
    const rawHaEntityId = asString(raw.haEntityId);
    const haEntityId =
      source === "homeassistant" && HA_ENTITY_ID_PATTERN.test(rawHaEntityId) ? rawHaEntityId : null;

    config.cameras.push({
      id,
      name: asString(raw.name) || id,
      enabled: raw.enabled === undefined ? true : !!raw.enabled,
      source,
      haEntityId,
      host: asString(raw.host),
      rtspPort: Number.isInteger(port) ? port : null,
      httpPort: Number.isInteger(httpPortRaw) ? httpPortRaw : null,
      username: asString(raw.username),
      subStreamPath: normalizeStreamPath(raw.subStreamPath) || DEFAULT_SUB_STREAM_PATH,
      mainStreamPath: normalizeStreamPath(raw.mainStreamPath) || null,
      transport: SUPPORTED_TRANSPORTS.includes(asString(raw.transport).toLowerCase())
        ? asString(raw.transport).toLowerCase()
        : DEFAULT_TRANSPORT,
      rotation: normalizeRotation(raw.rotation),
      // No roomId: the file lives in the room's folder, so the room is implied.
      // A stale roomId from the pre-split store is dropped here deliberately -
      // one fact, one place.
    });
  }

  return config;
}

// Strips the encrypted password. Everything that leaves this module for
// logging, status or (in Phase C4) the renderer goes through here.
function toSafeCamera(camera, hasPassword = false) {
  // Records no longer carry a password at all, but a legacy record read during
  // migration still might - so strip it defensively rather than trusting shape.
  const { encryptedPassword, ...rest } = camera;
  return { ...rest, hasPassword: !!hasPassword };
}

// Pulls one room's { cameraId: ciphertext } map out of the machine-wide file,
// ignoring anything that is not a string so a hand-edited file cannot inject
// an object where a ciphertext is expected.
function readRoomCredentials(parsed, roomId) {
  const out = {};
  if (!parsed || typeof parsed !== "object") return out;
  const rooms = parsed.rooms;
  if (!rooms || typeof rooms !== "object") return out;
  const forRoom = rooms[roomId];
  if (!forRoom || typeof forRoom !== "object") return out;

  for (const [cameraId, ciphertext] of Object.entries(forRoom)) {
    if (typeof ciphertext === "string" && ciphertext.length > 0) out[cameraId] = ciphertext;
  }
  return out;
}

// Path names are ROOM-SCOPED.
//
// They used to be `cam-<id>-sub`, which was safe only while MediaMTX streamed
// one room at a time. All three rooms are played simultaneously and are now all
// streamed at once, and camera ids are only unique WITHIN a room - the plan's
// own examples are "entrance", "exit-door", names every room reuses. Without
// the room in the path, two rooms' "entrance" cameras both generate
// `cam-entrance-sub` and one silently overwrites the other in the YAML.
function subPathNameFor(roomId, id) {
  return `cam-${roomId}-${id}-sub`;
}

function mainPathNameFor(roomId, id) {
  return `cam-${roomId}-${id}-main`;
}

// The credential-free description of a camera used for status and logging.
function describeCamera(camera, hasPassword = false, roomId) {
  const subPathName = subPathNameFor(roomId, camera.id);
  const mainPathName = camera.mainStreamPath ? mainPathNameFor(roomId, camera.id) : null;
  // WHEP is MediaMTX's own protocol - meaningless for a Home Assistant camera,
  // whose stream never touches MediaMTX. `...toSafeCamera(camera, ...)` below
  // already carries `source` and `haEntityId` through, since they are plain
  // fields on the stored record now.
  const isHomeAssistant = camera.source === "homeassistant";

  return {
    ...toSafeCamera(camera, hasPassword),
    subPathName,
    mainPathName,
    subWhepUrl: isHomeAssistant ? null : `${WEBRTC_BASE}/${subPathName}/whep`,
    mainWhepUrl: isHomeAssistant || !mainPathName ? null : `${WEBRTC_BASE}/${mainPathName}/whep`,
    subPlayerUrl: `${WEBRTC_BASE}/${subPathName}`,
    mainPlayerUrl: mainPathName ? `${WEBRTC_BASE}/${mainPathName}` : null,
    redactedSubSource: null,
    redactedMainSource: null,
    state: "unknown",
    error: null,
  };
}

// Foscam passwords routinely contain characters that are not legal in a URL
// userinfo component (@ : / ? #), so both halves are percent-encoded.
function buildRtspUrl(camera, password, streamPath) {
  const userinfo = `${encodeURIComponent(camera.username)}:${encodeURIComponent(password)}`;
  return `rtsp://${userinfo}@${camera.host}:${camera.rtspPort}/${streamPath}`;
}

module.exports = {
  CameraConfigStore,
  KEEP_EXISTING_PASSWORD,
  SCHEMA_VERSION,
  SUPPORTED_TRANSPORTS,
  SUPPORTED_ROTATIONS,
  DEFAULT_SUB_STREAM_PATH,
  DEFAULT_MAIN_STREAM_PATH,
  DEFAULT_TRANSPORT,
  getStoreDir,
  getCredentialsPath,
  getLegacyStorePath,
  getRoomStorePath,
  migrateLegacyStore,
  slugifyId,
  validateCamera,
  subPathNameFor,
  mainPathNameFor,
};
