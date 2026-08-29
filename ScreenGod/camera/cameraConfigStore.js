const fs = require("fs");
const path = require("path");

const { redactStreamUrl, WEBRTC_BASE } = require("./mediamtxConfig.js");

// Phase C3 (CAMERA_PLAN.md): the persistent, multi-camera configuration store.
//
// This module replaces the temporary Phase C2 `testCameraSource.js`. It owns:
//
//   - the on-disk camera records (under Electron's userData, never the repo)
//   - validation of those records
//   - camera ID derivation and uniqueness
//   - password encryption/decryption via Electron safeStorage
//   - turning enabled cameras into MediaMTX path definitions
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

const MAX_NAME_LENGTH = 64;
const MAX_ID_LENGTH = 48;

// ---------------------------------------------------------------------------
// Paths under userData
// ---------------------------------------------------------------------------

function getStoreDir(userDataPath) {
  return path.join(userDataPath, "camera");
}

function getStorePath(userDataPath) {
  return path.join(getStoreDir(userDataPath), "cameras.json");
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

  const host = asString(record.host);
  if (!host) errors.push("Camera IP address or hostname is required.");
  else if (!isValidHost(host)) errors.push(`"${host}" is not a valid IP address or hostname.`);

  const rtspPortRaw = record.rtspPort;
  const rtspPort =
    typeof rtspPortRaw === "number" ? rtspPortRaw : Number.parseInt(asString(rtspPortRaw), 10);
  if (!isValidPort(rtspPort)) errors.push("RTSP port must be a whole number between 1 and 65535.");

  // Optional: the port the camera's own HTTP/CGI API answers on, used for
  // pan/tilt (camera/foscamPtz.js). Left unset it falls back to rtspPort, which
  // is correct on the single-port Foscam models where both share port 88.
  const httpPortRaw = record.httpPort;
  let httpPort = null;
  if (httpPortRaw !== undefined && httpPortRaw !== null && asString(httpPortRaw) !== "") {
    httpPort =
      typeof httpPortRaw === "number" ? httpPortRaw : Number.parseInt(asString(httpPortRaw), 10);
    if (!isValidPort(httpPort)) {
      errors.push("HTTP port must be a whole number between 1 and 65535.");
      httpPort = null;
    }
  }

  const username = asString(record.username);
  if (!username) errors.push("Camera username is required.");
  else if (/[\s\u0000-\u001f]/.test(username))
    errors.push("Camera username must not contain spaces or control characters.");

  const subStreamPath = normalizeStreamPath(
    record.subStreamPath === undefined ? DEFAULT_SUB_STREAM_PATH : record.subStreamPath
  );
  if (!subStreamPath) errors.push("Substream path is required (for example videoSub).");
  else if (!STREAM_PATH_PATTERN.test(subStreamPath)) errors.push(`"${subStreamPath}" is not a valid stream path.`);

  // The main stream is optional: a camera with no main stream simply gets no
  // cam-<id>-main path, and Phase C5's expanded view falls back to the sub.
  const mainStreamPath = normalizeStreamPath(
    record.mainStreamPath === undefined ? DEFAULT_MAIN_STREAM_PATH : record.mainStreamPath
  );
  if (mainStreamPath && !STREAM_PATH_PATTERN.test(mainStreamPath)) {
    errors.push(`"${mainStreamPath}" is not a valid stream path.`);
  }

  const transport = (asString(record.transport) || DEFAULT_TRANSPORT).toLowerCase();
  if (!SUPPORTED_TRANSPORTS.includes(transport)) {
    errors.push(`Transport must be one of: ${SUPPORTED_TRANSPORTS.join(", ")}.`);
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
      host,
      rtspPort,
      httpPort,
      username,
      encryptedPassword: null, // filled in by the store
      subStreamPath,
      mainStreamPath: mainStreamPath || null,
      transport,
      // Phase C9: carried through, never acted on. Do not build room logic here.
      roomId: record.roomId === undefined ? null : record.roomId,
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
  constructor({ userDataPath, safeStorage = null } = {}) {
    this.userDataPath = userDataPath;
    this.safeStorage = safeStorage;

    this.storePath = getStorePath(userDataPath);
    this.config = defaultConfig();
    this.loaded = false;
    this.existedOnDisk = false;
    this.loadError = null;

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
  // buildMediaMtxPaths() in the main process. Returns
  // { ok: true, password } or { ok: false, error } - never throws, so one
  // undecryptable camera cannot take out the others.
  _decrypt(camera) {
    if (!camera.encryptedPassword) {
      return { ok: false, error: "No password is stored for this camera. Enter it in camera settings." };
    }
    if (!this.isEncryptionAvailable()) {
      return {
        ok: false,
        error:
          "Operating-system encryption is unavailable, so the saved camera password cannot be decrypted.",
      };
    }
    try {
      const password = this.safeStorage.decryptString(Buffer.from(camera.encryptedPassword, "base64"));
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
      this.loaded = true;
      return this.config;
    }

    this.config = normalizeStoredConfig(parsed);
    this.loaded = true;
    return this.config;
  }

  ensureLoaded() {
    if (!this.loaded) this.load();
    return this.config;
  }

  // Atomic (temp file + rename) and 0600, matching how the MediaMTX YAML is
  // written. Returns { ok } / { ok: false, error }.
  save() {
    try {
      fs.mkdirSync(getStoreDir(this.userDataPath), { recursive: true });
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
    return this.ensureLoaded().cameras.map((camera) => toSafeCamera(camera));
  }

  // ---- writes -------------------------------------------------------------

  // Creates a camera. `input.password` is the plaintext, used once and then
  // discarded. Returns { ok, camera } or { ok: false, errors }.
  addCamera(input) {
    this.ensureLoaded();

    const existingIds = new Set(this.config.cameras.map((camera) => camera.id));
    const validation = validateCamera(input, { existingIds });
    if (!validation.ok) return validation;

    const password = input && input.password;
    if (password === KEEP_EXISTING_PASSWORD || password === undefined || password === null || password === "") {
      return { ok: false, errors: ["A password is required when adding a camera."] };
    }

    const encrypted = this._encrypt(password);
    if (!encrypted) {
      return { ok: false, errors: [this._encryptionUnavailableMessage()] };
    }

    const camera = { ...validation.camera, encryptedPassword: encrypted };
    this.config.cameras.push(camera);

    const saved = this.save();
    if (!saved.ok) {
      this.config.cameras.pop();
      return { ok: false, errors: [`Could not save camera configuration: ${saved.error}`] };
    }
    return { ok: true, camera: toSafeCamera(camera) };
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

    const merged = { ...toSafeCamera(current), ...(input || {}) };
    const validation = validateCamera(merged, { existingIds, id });
    if (!validation.ok) return validation;

    const password = input ? input.password : undefined;
    let encryptedPassword = current.encryptedPassword;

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

    const updated = { ...validation.camera, encryptedPassword };
    this.config.cameras[index] = updated;

    const saved = this.save();
    if (!saved.ok) {
      this.config.cameras[index] = current;
      return { ok: false, errors: [`Could not save camera configuration: ${saved.error}`] };
    }
    return { ok: true, camera: toSafeCamera(updated) };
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
    return { ok: true, id };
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
      const description = describeCamera(stored);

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
        // Grid substreams are pulled continuously so a tile is live the instant
        // it appears (CAMERA_PLAN.md Phase C3).
        sourceOnDemand: false,
      };
      description.redactedSubSource = redactStreamUrl(subSource);

      if (stored.mainStreamPath) {
        const mainSource = buildRtspUrl(stored, decrypted.password, stored.mainStreamPath);
        paths[description.mainPathName] = {
          source: mainSource,
          rtspTransport: stored.transport,
          // The high-resolution stream only costs camera/network resources
          // when somebody actually opens the expanded view.
          sourceOnDemand: true,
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

    config.cameras.push({
      id,
      name: asString(raw.name) || id,
      enabled: raw.enabled === undefined ? true : !!raw.enabled,
      host: asString(raw.host),
      rtspPort: Number.isInteger(port) ? port : null,
      httpPort: Number.isInteger(httpPortRaw) ? httpPortRaw : null,
      username: asString(raw.username),
      encryptedPassword: typeof raw.encryptedPassword === "string" ? raw.encryptedPassword : null,
      subStreamPath: normalizeStreamPath(raw.subStreamPath) || DEFAULT_SUB_STREAM_PATH,
      mainStreamPath: normalizeStreamPath(raw.mainStreamPath) || null,
      transport: SUPPORTED_TRANSPORTS.includes(asString(raw.transport).toLowerCase())
        ? asString(raw.transport).toLowerCase()
        : DEFAULT_TRANSPORT,
      roomId: raw.roomId === undefined ? null : raw.roomId,
    });
  }

  return config;
}

// Strips the encrypted password. Everything that leaves this module for
// logging, status or (in Phase C4) the renderer goes through here.
function toSafeCamera(camera) {
  const { encryptedPassword, ...rest } = camera;
  return { ...rest, hasPassword: !!encryptedPassword };
}

function subPathNameFor(id) {
  return `cam-${id}-sub`;
}

function mainPathNameFor(id) {
  return `cam-${id}-main`;
}

// The credential-free description of a camera used for status and logging.
function describeCamera(camera) {
  const subPathName = subPathNameFor(camera.id);
  const mainPathName = camera.mainStreamPath ? mainPathNameFor(camera.id) : null;

  return {
    ...toSafeCamera(camera),
    subPathName,
    mainPathName,
    subWhepUrl: `${WEBRTC_BASE}/${subPathName}/whep`,
    mainWhepUrl: mainPathName ? `${WEBRTC_BASE}/${mainPathName}/whep` : null,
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
  DEFAULT_SUB_STREAM_PATH,
  DEFAULT_MAIN_STREAM_PATH,
  DEFAULT_TRANSPORT,
  getStoreDir,
  getStorePath,
  slugifyId,
  validateCamera,
  subPathNameFor,
  mainPathNameFor,
};
