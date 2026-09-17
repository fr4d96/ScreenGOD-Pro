const fs = require("fs");
const path = require("path");

const {
  RELAY_MIN_CHANNEL,
  RELAY_MAX_CHANNEL,
} = require("./lonhandProtocol.js");

// Phase R3 (RELAY_PLAN.md): the persistent relay configuration store.
//
// Deliberately modelled on camera/cameraConfigStore.js. Same split, same
// reasons, same security posture - a reviewer who knows that file knows this
// one. Where it differs, it differs because the hardware differs:
//
//   cameras : MANY devices per room, one password EACH
//   relay   : ONE board per room, one password for the BOARD, MANY channels
//
// WHERE THINGS LIVE, AND WHY THEY LIVE APART
//
//     data/rooms/<roomId>/relay.json       board identity + channel map
//     <userData>/relay/credentials.json    board password, encrypted, by room
//
// A room folder is meant to be copyable between machines as a self-contained
// unit. safeStorage ciphertext is machine- and account-bound, so a password
// copied elsewhere cannot be decrypted there. Splitting them means a copied
// room arrives with its board and channels DEFINED and NEEDING A PASSWORD -
// visible and fixable - instead of a board that silently refuses commands.
//
// SECURITY MODEL
//
//   * Only ciphertext is persisted. The plaintext exists in memory for as long
//     as it takes to encrypt it (on save) or to construct a transport (on
//     buildDriverOptions).
//   * There is deliberately no getPassword() and no getBoardUrl(). This store
//     exists so the IPC layer above it has nothing dangerous to expose.
//   * buildDriverOptions() is the ONLY decryption point, called only from the
//     main process, on its way into a transport.
//
// THE SAFETY-RELEVANT PART
//
// Every channel carries a `kind`: "lock" or "door". That field is not
// decoration and it is not cosmetic. canFire() refuses a "door" channel that
// has not been signed off, and no amount of correct-looking configuration gets
// past it. See the safety gate at the foot of RELAY_PLAN.md.
//
// A channel whose id begins "door." may not be typed as a lock. Someone
// renaming a door to look like a lock is far likelier to be a mistake than an
// intention, and the store refuses it rather than quietly obeying.

const LOG_PREFIX = "[Relay]";

const SCHEMA_VERSION = 1;

// Sentinel a UI sends in the password field when the operator did not touch it:
// "keep whatever is already encrypted for this room". A plain string rather
// than a Symbol so it survives an IPC/JSON round trip. Same contract as the
// camera store's constant of the same name.
const KEEP_EXISTING_PASSWORD = "__SCREENGOD_KEEP_EXISTING_PASSWORD__";

// Defaults from the openHAB reverse-engineering. Both unverified against the
// venue's boards - see RELAY_PLAN.md Phase R2.
const DEFAULT_PORT = 8899;

// lock - HELD. Energised continuously (a cabinet maglock), released to open.
//        Has a restingState; the service re-asserts it at game start.
// door  - an egress door a person passes through. Gated by canFire().
//
// There is no "prop" kind. It existed while the venue's channels were believed
// to be momentary; every one of them turned out to be a held maglock, so a
// stored "prop" is migrated to a lock when the file loads - see
// migrateLegacyProp() below.
const CHANNEL_KINDS = ["lock", "door"];

const RESTING_STATES = ["on", "off"];

const MAX_LABEL_LENGTH = 64;
const MAX_ID_LENGTH = 64;
const MAX_BOARD_NAME_LENGTH = 64;

// ---------------------------------------------------------------------------
// Paths under userData
// ---------------------------------------------------------------------------

function getStoreDir(userDataPath) {
  return path.join(userDataPath, "relay");
}

// Machine-bound secrets for every room on this machine. One file rather than
// one per room, so a failure to read safeStorage is a single coherent error
// rather than one per room.
function getCredentialsPath(userDataPath) {
  return path.join(getStoreDir(userDataPath), "credentials.json");
}

function getRoomStorePath(roomFolderPath) {
  return path.join(roomFolderPath, "relay.json");
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

// Semantic channel ids are dotted and lowercase: lock.horse-heads,
// light.vault, door.entrance.maglock. The dot is required - a namespace makes
// the channel list legible at a glance and makes the "door." rule below
// possible in the first place.
const CHANNEL_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.[a-z0-9]+(?:-[a-z0-9]+)*)+$/;

const IPV4_LOOKING = /^[0-9.]+$/;
const HOSTNAME_PATTERN = /^(?=.{1,253}$)[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
const MAC_PATTERN = /^[0-9a-f]{12}$/;

function asString(value) {
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

function isValidIpv4(value) {
  const parts = value.split(".");
  if (parts.length !== 4) return false;
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) >= 0 && Number(part) <= 255);
}

function isValidHost(value) {
  if (!value) return false;
  if (IPV4_LOOKING.test(value)) return isValidIpv4(value);
  return HOSTNAME_PATTERN.test(value);
}

function isValidPort(value) {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

// "D8-B0-4C-B3-67-E8", "d8:b0:4c:b3:67:e8" and "d8b04cb367e8" all normalise to
// the canonical dashed uppercase form the vendor app displays. Stored so that a
// board which has moved address can be re-found with scripts/relay-bench.js arp
// rather than guessed at - see the DHCP note in RELAY_PLAN.md.
function normalizeMac(value) {
  const bare = asString(value).toLowerCase().replace(/[^0-9a-f]/g, "");
  if (!MAC_PATTERN.test(bare)) return null;
  return (bare.match(/.{2}/g) || []).join("-").toUpperCase();
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function validateBoard(input) {
  const errors = [];
  const record = input && typeof input === "object" ? input : {};

  const name = asString(record.name);
  if (!name) errors.push("Board name is required.");
  else if (name.length > MAX_BOARD_NAME_LENGTH)
    errors.push(`Board name must be ${MAX_BOARD_NAME_LENGTH} characters or fewer.`);

  const host = asString(record.host);
  if (!host) errors.push("Board IP address or hostname is required.");
  else if (!isValidHost(host)) errors.push(`"${host}" is not a valid IP address or hostname.`);

  const portRaw = record.port === undefined || asString(record.port) === "" ? DEFAULT_PORT : record.port;
  const port = typeof portRaw === "number" ? portRaw : Number.parseInt(asString(portRaw), 10);
  if (!isValidPort(port)) errors.push("Board port must be a whole number between 1 and 65535.");

  // Optional, but strongly wanted: it is what makes a moved board findable.
  let mac = null;
  if (record.mac !== undefined && asString(record.mac) !== "") {
    mac = normalizeMac(record.mac);
    if (!mac) errors.push(`"${asString(record.mac)}" is not a valid MAC address.`);
  }

  if (errors.length > 0) return { ok: false, errors };

  return { ok: true, board: { name, host, port, mac } };
}

function validateChannel(input, { existingIds = new Set(), id = null } = {}) {
  const errors = [];
  const record = input && typeof input === "object" ? input : {};

  const finalId = asString(id === null || id === undefined ? record.id : id).toLowerCase();
  if (!finalId) errors.push("Channel id is required (for example lock.horse-heads).");
  else if (!CHANNEL_ID_PATTERN.test(finalId))
    errors.push(
      `"${finalId}" is not a valid channel id. Use lowercase, dot-separated names such as lock.horse-heads or door.entrance.maglock.`,
    );
  else if (finalId.length > MAX_ID_LENGTH)
    errors.push(`Channel id must be ${MAX_ID_LENGTH} characters or fewer.`);

  if (existingIds.has(finalId)) errors.push(`Channel id "${finalId}" is already in use.`);

  const channelRaw = record.channel;
  const channel = typeof channelRaw === "number" ? channelRaw : Number.parseInt(asString(channelRaw), 10);
  if (!Number.isInteger(channel) || channel < RELAY_MIN_CHANNEL || channel > RELAY_MAX_CHANNEL) {
    errors.push(`Channel number must be a whole number between ${RELAY_MIN_CHANNEL} and ${RELAY_MAX_CHANNEL}.`);
  }

  // Deliberately REQUIRED, with no default.
  //
  // It once defaulted to "prop" while this venue was believed to have no
  // doors. It has doors (RELAY_PLAN.md R9), and a default that is not "door"
  // means a door channel added without a kind silently becomes something that
  // fires freely - which is precisely what canFire()'s gate exists to prevent. An unknown channel is
  // unknown, not safe. The "door.*" naming rule below catches a well-named
  // door; this catches the badly-named one.
  const kind = asString(record.kind).toLowerCase();
  if (!kind) {
    errors.push(
      `Channel kind is required for "${finalId}": "lock" (held, e.g. a cabinet maglock) or "door" (a person walks through it).`,
    );
  } else if (!CHANNEL_KINDS.includes(kind)) {
    errors.push(`Channel kind must be one of: ${CHANNEL_KINDS.join(", ")}.`);
  }

  // A channel named "door.*" may not be typed as anything else. Renaming a
  // door to look like a lock is far likelier to be an error than an intention,
  // and it is exactly what would bypass the gate in canFire().
  if (finalId.startsWith("door.") && kind !== "door") {
    errors.push(`"${finalId}" is named as a door, so its kind must be "door".`);
  }
  // Same idea, lower stakes: a mistyped lock does not endanger anyone, it just
  // never gets energised at game start and the cabinet sits open all game.
  if (finalId.startsWith("lock.") && kind !== "lock") {
    errors.push(`"${finalId}" is named as a lock, so its kind must be "lock".`);
  }

  // The relay state this channel holds while a game is running.
  //
  // A lock or a door rests ON by default, because the common wiring energises to hold, but
  // that depends on NO/NC and so is recorded per channel rather than inferred.
  //
  // This is a RELAY state, not a semantic one. "on" does not mean "locked"; it
  // means the relay is closed. Which of those equals locked is a wiring fact
  // that belongs in the channel table in RELAY_PLAN.md.
  const restingState = (asString(record.restingState) || "on").toLowerCase();
  if (!RESTING_STATES.includes(restingState)) {
    errors.push(`Channel resting state must be one of: ${RESTING_STATES.join(", ")}.`);
  }

  // The name printed in the vendor app, kept so the two can be reconciled by a
  // human standing in front of both. Optional - defaults to the id.
  const label = asString(record.label);
  if (label.length > MAX_LABEL_LENGTH) {
    errors.push(`Channel label must be ${MAX_LABEL_LENGTH} characters or fewer.`);
  }

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    channel: {
      id: finalId,
      label: label || finalId,
      channel,
      kind,
      restingState,
      enabled: record.enabled === undefined ? true : !!record.enabled,
      // Doors start unsigned. Only an explicit sign-off, recorded against the
      // safety register, flips this - and only a door consults it.
      signedOff: kind === "door" ? !!record.signedOff : false,
    },
  };
}

// ---------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------

class RelayConfigStore {
  // `safeStorage` is injected rather than required from "electron", so these
  // relay modules stay testable and free of an Electron import - the same
  // reason CameraConfigStore takes it.
  constructor({ userDataPath, safeStorage = null, room } = {}) {
    if (!room) throw new Error("RelayConfigStore requires a room - a relay board belongs to a room.");

    this.userDataPath = userDataPath;
    this.safeStorage = safeStorage;

    this.room = room;
    this.roomId = room.id;

    this.storePath = getRoomStorePath(room.folderPath);
    this.credentialsPath = getCredentialsPath(userDataPath);

    this.config = defaultConfig();

    // Base64 ciphertext of THIS room's board password, or null. Never written
    // into `config`, so it can never reach the room folder.
    this.credential = null;

    this.loaded = false;
    this.existedOnDisk = false;
    this.loadError = null;
    this.credentialsError = null;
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
      console.error(`${LOG_PREFIX} Could not encrypt the board password:`, error.message);
      return null;
    }
  }

  // The ONLY decryption point, called only from buildDriverOptions() in the
  // main process. Returns { ok: true, password } or { ok: false, error } and
  // never throws, so an undecryptable board degrades to a clear message rather
  // than taking out the app.
  _decrypt() {
    if (!this.credential) {
      // The expected state for a room folder copied from another machine: the
      // board is fully defined, its password simply did not travel with it.
      return {
        ok: false,
        error: "No password is stored for this room's relay board on this computer. Enter it in relay settings.",
      };
    }
    if (!this.isEncryptionAvailable()) {
      return {
        ok: false,
        error: "Operating-system encryption is unavailable, so the saved board password cannot be decrypted.",
      };
    }
    try {
      const password = this.safeStorage.decryptString(Buffer.from(this.credential, "base64"));
      if (typeof password !== "string") {
        return { ok: false, error: "The stored board password decrypted to an unusable value. Re-enter it." };
      }
      return { ok: true, password };
    } catch {
      // safeStorage keys are bound to this machine and user account, so this is
      // the expected outcome when a store is copied between computers. Does not
      // echo the error detail, which on some platforms can quote key material.
      return {
        ok: false,
        error:
          "The stored board password could not be decrypted on this computer. Passwords are encrypted per machine and user account - re-enter it in relay settings.",
      };
    }
  }

  hasPassword() {
    // ensureLoaded, because `credential` is populated by loadCredentials() and
    // a freshly constructed store has not read anything yet. Without this a
    // new store reports "no password" for a room that has one, which reads as
    // data loss to an operator.
    this.ensureLoaded();
    return !!this.credential;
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
      // aside so the operator can recover it, and carry on with an empty
      // configuration rather than refusing to start.
      const backup = `${this.storePath}.invalid-${Date.now()}`;
      try {
        fs.renameSync(this.storePath, backup);
        console.error(
          `${LOG_PREFIX} Relay configuration is not valid JSON (${error.message}). ` +
            `The file was moved to ${backup} and an empty configuration is being used.`,
        );
      } catch {
        console.error(`${LOG_PREFIX} Relay configuration is not valid JSON (${error.message}).`);
      }
      this.loadError = error.message;
      this.existedOnDisk = false;
      this.config = defaultConfig();
      this.loadCredentials();
      this.loaded = true;
      return this.config;
    }

    this.config = normalizeStoredConfig(parsed);
    // Write a migration back straight away, so relay.json on disk says what
    // the app is actually driving instead of waiting for the next edit.
    if (this.config.migrated) {
      delete this.config.migrated;
      this.save();
    }
    this.loadCredentials();
    this.loaded = true;
    return this.config;
  }

  loadCredentials() {
    this.credentialsError = null;
    this.credential = null;

    let raw;
    try {
      raw = fs.readFileSync(this.credentialsPath, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") {
        this.credentialsError = error.message;
        console.error(`${LOG_PREFIX} Could not read ${this.credentialsPath}: ${error.message}`);
      }
      return this.credential;
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      const backup = `${this.credentialsPath}.invalid-${Date.now()}`;
      try {
        fs.renameSync(this.credentialsPath, backup);
        console.error(
          `${LOG_PREFIX} Relay credentials are not valid JSON (${error.message}). ` +
            `The file was moved to ${backup}; board passwords must be re-entered.`,
        );
      } catch {
        console.error(`${LOG_PREFIX} Relay credentials are not valid JSON (${error.message}).`);
      }
      this.credentialsError = error.message;
      return this.credential;
    }

    this.credential = readRoomCredential(parsed, this.roomId);
    return this.credential;
  }

  ensureLoaded() {
    if (!this.loaded) this.load();
    return this.config;
  }

  // Atomic (temp file + rename) and 0600, matching the camera store.
  save() {
    try {
      this.room.ensureFolder();
      const tempPath = `${this.storePath}.tmp`;
      fs.writeFileSync(tempPath, `${JSON.stringify(this.config, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      fs.renameSync(tempPath, this.storePath);
      this.existedOnDisk = true;
      return { ok: true };
    } catch (error) {
      console.error(`${LOG_PREFIX} Could not save relay configuration:`, error.message);
      return { ok: false, error: error.message };
    }
  }

  // Read-modify-write of the machine-wide credential file: it holds every
  // room's ciphertext, so this room may only replace its own slice.
  saveCredentials() {
    let whole = { schemaVersion: SCHEMA_VERSION, rooms: {} };
    try {
      const raw = fs.readFileSync(this.credentialsPath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && parsed.rooms && typeof parsed.rooms === "object") {
        whole = { schemaVersion: SCHEMA_VERSION, rooms: { ...parsed.rooms } };
      }
    } catch {
      // Missing or unreadable: start fresh. Other rooms' ciphertext can be lost
      // here only if the file was already unreadable, in which case it was lost
      // anyway - and passwords are re-enterable by design.
    }

    if (!this.credential) delete whole.rooms[this.roomId];
    else whole.rooms[this.roomId] = this.credential;

    try {
      fs.mkdirSync(getStoreDir(this.userDataPath), { recursive: true });
      const tempPath = `${this.credentialsPath}.tmp`;
      fs.writeFileSync(tempPath, `${JSON.stringify(whole, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tempPath, this.credentialsPath);
      return { ok: true };
    } catch (error) {
      console.error(`${LOG_PREFIX} Could not save relay credentials:`, error.message);
      return { ok: false, error: error.message };
    }
  }

  // ---- reads --------------------------------------------------------------

  isServiceEnabled() {
    return this.ensureLoaded().enabled !== false;
  }

  // Board identity, never a password. Safe to hand to a renderer.
  getBoard() {
    const config = this.ensureLoaded();
    if (!config.board) return null;
    return { ...config.board, hasPassword: this.hasPassword() };
  }

  listChannels() {
    return this.ensureLoaded().channels.map((channel) => ({ ...channel }));
  }

  getChannel(id) {
    const wanted = asString(id).toLowerCase();
    const found = this.ensureLoaded().channels.find((channel) => channel.id === wanted);
    return found ? { ...found } : null;
  }

  // Semantic id -> physical channel, exactly the shape LonhandOutputDriver
  // wants. Disabled channels are omitted, so a disabled channel resolves to
  // "unknown channel" in the driver rather than firing.
  channelMap() {
    const map = {};
    for (const channel of this.ensureLoaded().channels) {
      if (channel.enabled) map[channel.id] = channel.channel;
    }
    return map;
  }

  // Every enabled channel that has something to hold, as { id: "on"|"off" }.
  //
  // NO CALLERS YET, deliberately. R4's relay service is standalone and never
  // acts on its own; this is for R7, where ScreenGod's game lifecycle exists
  // and something can assert these at game start and at reset. Asserting them
  // any earlier - at app start, say - would relock every cabinet a team had
  // already opened, every time the app restarted mid-game.
  //
  // It has to happen eventually because the protocol is write-only: the only
  // way to know a cabinet is locked is to have just told it to be, and a board
  // that lost power between games is sitting there open with nothing in
  // software able to see it.
  restingStates() {
    const states = {};
    for (const channel of this.ensureLoaded().channels) {
      if (!channel.enabled) continue;
      states[channel.id] = channel.restingState;
    }
    return states;
  }

  // ---- the safety gate ----------------------------------------------------
  //
  // Asked before every command, by the service. A door that has not been
  // signed off is refused here, where the answer is one place and testable,
  // rather than in the UI, where it would be one of several places and
  // bypassable by the web client.
  canFire(id) {
    const channel = this.getChannel(id);
    if (!channel) return { ok: false, reason: `No channel "${id}" is configured for this room.` };
    if (!this.isServiceEnabled()) return { ok: false, reason: "The relay board is disabled for this room." };
    if (!channel.enabled) return { ok: false, reason: `Channel "${id}" is disabled.` };
    if (channel.kind === "door" && !channel.signedOff) {
      return {
        ok: false,
        reason:
          `Channel "${id}" is a door and has not been signed off. Complete the door register and the ` +
          `power-loss test in RELAY_PLAN.md before it can be driven.`,
      };
    }
    return { ok: true };
  }

  // ---- writes -------------------------------------------------------------

  setBoard(input) {
    this.ensureLoaded();
    const result = validateBoard(input);
    if (!result.ok) return result;

    this.config.board = result.board;

    // Identity is persisted BEFORE the password is attempted, and separately
    // from it. The two can fail independently: a board address is not a secret
    // and there is no reason for an unavailable Keychain to also discard the
    // operator's typing. Failing the other way round leaves the store claiming
    // in memory a board that was never written to disk.
    const saved = this.save();
    if (!saved.ok) return { ok: false, errors: [saved.error] };

    const password = input && input.password;
    if (password !== undefined && password !== KEEP_EXISTING_PASSWORD) {
      const stored = this.setPassword(password);
      if (!stored.ok) return { ...stored, board: this.getBoard() };
    }

    return { ok: true, board: this.getBoard() };
  }

  // An empty string clears the stored password; anything else replaces it.
  setPassword(plaintext) {
    if (plaintext === KEEP_EXISTING_PASSWORD) return { ok: true };

    if (asString(plaintext) === "") {
      this.credential = null;
      const cleared = this.saveCredentials();
      return cleared.ok ? { ok: true } : { ok: false, errors: [cleared.error] };
    }

    const ciphertext = this._encrypt(plaintext);
    if (!ciphertext) {
      // Refuse rather than fall back to plaintext. A board password in the
      // clear on disk is worse than a board that will not answer.
      return {
        ok: false,
        errors: [
          "Operating-system encryption is unavailable, so the board password cannot be stored safely. It has not been saved.",
        ],
      };
    }
    this.credential = ciphertext;
    const saved = this.saveCredentials();
    return saved.ok ? { ok: true } : { ok: false, errors: [saved.error] };
  }

  addChannel(input) {
    this.ensureLoaded();
    const existingIds = new Set(this.config.channels.map((c) => c.id));
    const result = validateChannel(input, { existingIds });
    if (!result.ok) return result;

    const clash = this.config.channels.find((c) => c.channel === result.channel.channel);
    if (clash) {
      // Two names on one physical channel is almost always a mis-typed sweep
      // result, and it would make the relay log unreadable after the fact.
      return {
        ok: false,
        errors: [`Channel ${result.channel.channel} is already used by "${clash.id}".`],
      };
    }

    this.config.channels.push(result.channel);
    const saved = this.save();
    if (!saved.ok) return { ok: false, errors: [saved.error] };
    return { ok: true, channel: { ...result.channel } };
  }

  updateChannel(id, input) {
    this.ensureLoaded();
    const wanted = asString(id).toLowerCase();
    const index = this.config.channels.findIndex((c) => c.id === wanted);
    if (index === -1) return { ok: false, errors: [`No channel "${wanted}" is configured.`] };

    const existingIds = new Set(this.config.channels.filter((_, i) => i !== index).map((c) => c.id));
    const merged = { ...this.config.channels[index], ...(input && typeof input === "object" ? input : {}) };
    const result = validateChannel(merged, { existingIds, id: wanted });
    if (!result.ok) return result;

    const clash = this.config.channels.find((c, i) => i !== index && c.channel === result.channel.channel);
    if (clash) return { ok: false, errors: [`Channel ${result.channel.channel} is already used by "${clash.id}".`] };

    this.config.channels[index] = result.channel;
    const saved = this.save();
    if (!saved.ok) return { ok: false, errors: [saved.error] };
    return { ok: true, channel: { ...result.channel } };
  }

  deleteChannel(id) {
    this.ensureLoaded();
    const wanted = asString(id).toLowerCase();
    const index = this.config.channels.findIndex((c) => c.id === wanted);
    if (index === -1) return { ok: false, errors: [`No channel "${wanted}" is configured.`] };
    this.config.channels.splice(index, 1);
    const saved = this.save();
    if (!saved.ok) return { ok: false, errors: [saved.error] };
    return { ok: true };
  }

  setChannelEnabled(id, enabled) {
    return this.updateChannel(id, { enabled: !!enabled });
  }

  setServiceEnabled(enabled) {
    this.ensureLoaded();
    this.config.enabled = !!enabled;
    const saved = this.save();
    if (!saved.ok) return { ok: false, errors: [saved.error] };
    return { ok: true, enabled: this.config.enabled };
  }

  // ---- the one dangerous method -------------------------------------------
  //
  // Everything a transport and driver need, including the decrypted password.
  // The analogue of CameraConfigStore.buildMediaMtxPaths(): the single point
  // where a secret is in the clear, in the main process, on its way into a
  // socket. It is never exposed over IPC and must never be.
  buildDriverOptions() {
    const config = this.ensureLoaded();
    if (!config.enabled) return { ok: false, error: "The relay board is disabled for this room." };
    if (!config.board) return { ok: false, error: "No relay board is configured for this room." };

    const decrypted = this._decrypt();
    if (!decrypted.ok) return { ok: false, error: decrypted.error };

    return {
      ok: true,
      options: {
        host: config.board.host,
        port: config.board.port,
        password: decrypted.password,
        channels: this.channelMap(),
      },
    };
  }
}

// ---------------------------------------------------------------------------
// Normalisation
// ---------------------------------------------------------------------------

function defaultConfig() {
  return { schemaVersion: SCHEMA_VERSION, enabled: true, board: null, channels: [] };
}

// Defensive normalisation of whatever was on disk: a hand-edited or
// half-written file must not be able to crash startup, and must not be able to
// smuggle a door through as a lock.
function normalizeStoredConfig(parsed) {
  const config = defaultConfig();
  if (!parsed || typeof parsed !== "object") return config;

  config.schemaVersion = Number.isInteger(parsed.schemaVersion) ? parsed.schemaVersion : SCHEMA_VERSION;
  config.enabled = parsed.enabled === undefined ? true : !!parsed.enabled;

  if (parsed.board && typeof parsed.board === "object") {
    const board = validateBoard(parsed.board);
    if (board.ok) {
      config.board = board.board;
    } else {
      console.error(
        `${LOG_PREFIX} Ignoring an invalid relay board in configuration: ${board.errors.join(" ")}`,
      );
    }
  }

  const seenIds = new Set();
  const seenChannels = new Set();
  const channels = Array.isArray(parsed.channels) ? parsed.channels : [];

  for (const raw of channels) {
    if (!raw || typeof raw !== "object") continue;
    const migrated = migrateLegacyProp(raw);
    if (migrated !== raw) {
      config.migrated = true;
      console.log(`${LOG_PREFIX} Migrated prop channel "${raw.id}" to lock "${migrated.id}".`);
    }
    const result = validateChannel(migrated, { existingIds: seenIds });
    if (!result.ok) {
      console.error(
        `${LOG_PREFIX} Ignoring an invalid relay channel in configuration: ${result.errors.join(" ")}`,
      );
      continue;
    }
    if (seenChannels.has(result.channel.channel)) {
      console.error(
        `${LOG_PREFIX} Ignoring "${result.channel.id}": physical channel ${result.channel.channel} is already used.`,
      );
      continue;
    }
    seenIds.add(result.channel.id);
    seenChannels.add(result.channel.channel);
    config.channels.push(result.channel);
  }

  return config;
}

// A channel written while "prop" was a kind becomes a lock: prop.bomb ->
// lock.bomb, resting on. Only the "prop." namespace is renamed - a door is
// never touched, and a "door.*" id typed as a prop still fails the naming rule
// in validateChannel() rather than being quietly re-typed.
//
// Resting state is reset to "on" rather than kept: a prop was forced to rest
// "off", which for a maglock means released - and a lock that rests released
// is an open cabinet all game.
function migrateLegacyProp(raw) {
  if (asString(raw.kind).toLowerCase() !== "prop") return raw;
  const id = asString(raw.id).toLowerCase();
  if (id.startsWith("door.")) return raw;
  return {
    ...raw,
    id: id.startsWith("prop.") ? `lock.${id.slice("prop.".length)}` : id,
    kind: "lock",
    restingState: "on",
  };
}

// Pulls one room's ciphertext out of the machine-wide file, ignoring anything
// that is not a non-empty string so a hand-edited file cannot inject an object
// where a ciphertext is expected.
function readRoomCredential(parsed, roomId) {
  if (!parsed || typeof parsed !== "object") return null;
  const rooms = parsed.rooms;
  if (!rooms || typeof rooms !== "object") return null;
  const value = rooms[roomId];
  return typeof value === "string" && value.length > 0 ? value : null;
}

module.exports = {
  RelayConfigStore,
  KEEP_EXISTING_PASSWORD,
  SCHEMA_VERSION,
  DEFAULT_PORT,
  CHANNEL_KINDS,
  getStoreDir,
  getCredentialsPath,
  getRoomStorePath,
  normalizeMac,
  validateBoard,
  validateChannel,
};
