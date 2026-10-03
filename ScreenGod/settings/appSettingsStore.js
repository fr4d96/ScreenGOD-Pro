const fs = require("fs");
const path = require("path");

// SETTINGS THAT USED TO LIVE ONLY IN .env
//
// Editing .env meant finding the file beside the exe on the server PC, opening
// it in Notepad (it is CRLF, and a stray quote breaks dotenv silently) and
// restarting. This store lets the Admin window's Settings tab do the same job.
//
// .env is NOT retired. Every value here falls back to it, field by field, so
// an install that never opens the Settings tab behaves exactly as before, and
// "Use .env" in the tab simply forgets what was saved here. Only settings that
// cannot lock you out of the admin page belong here - the server port, host,
// access token and certificates stay in .env, because a wrong value set from
// the page is a page you can no longer reach to fix it.
//
// WHERE IT LIVES
//
//     <userData>/settings/app-settings.json
//
// Beside the camera and relay credentials, for the same reason: secrets are
// stored as safeStorage ciphertext, and safeStorage's key lives in userData,
// bound to this machine and Windows account. A token copied to another PC
// cannot be decrypted there; it is reported as "needs re-entering" and the
// .env value is used meanwhile, rather than failing silently.
//
// SECURITY MODEL - same as camera/cameraConfigStore.js
//
//   * Secrets are persisted only as ciphertext, never in plain text. If
//     encryption is unavailable a secret is refused, not written in the clear.
//   * describe() never returns a secret, only whether one is set. It is the
//     only thing the IPC layer sends to a page.
//   * get*() decrypts, and is called only from the main process on its way
//     into a client.

const LOG_PREFIX = "[Settings]";
const SCHEMA_VERSION = 1;
const FILE_NAME = "app-settings.json";

const HA_DEFAULTS = { host: "homeassistant.local", port: 8123, ssl: false };
const MAX_HOST_LENGTH = 253;
const MAX_TOKEN_LENGTH = 4096;

function getSettingsPath(userDataPath) {
  return path.join(userDataPath, "settings", FILE_NAME);
}

// Hostname or IPv4/IPv6 literal. Deliberately loose about the name itself -
// "homeassistant.local", a Tailscale 100.x address and "ha" are all real - but
// no scheme, path or port, which people paste from the browser bar.
function isValidHost(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_HOST_LENGTH &&
    /^[A-Za-z0-9.\-:\[\]]+$/.test(value)
  );
}

function parsePort(value) {
  const n = typeof value === "number" ? value : Number(String(value).trim());
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

// The HA_* lines exactly as main.js used to read them.
function readHomeAssistantEnv(env) {
  const host = (env.HA_HOST || "").trim();
  const port = parsePort(env.HA_PORT || "");
  const token = (env.HA_TOKEN || "").trim();
  return {
    host: host || null,
    port,
    token: token || null,
    ssl: env.HA_SSL === undefined ? null : env.HA_SSL === "true",
  };
}

class AppSettingsStore {
  // `safeStorage` and `env` are injected so tests need neither Electron nor a
  // real process.env.
  constructor({ userDataPath, safeStorage = null, env = process.env } = {}) {
    if (!userDataPath) throw new Error(`${LOG_PREFIX} userDataPath is required`);
    this.filePath = getSettingsPath(userDataPath);
    this.safeStorage = safeStorage;
    this.env = env;
    this.data = this.load();
  }

  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      return { version: SCHEMA_VERSION, homeAssistant: {}, ...parsed };
    } catch (error) {
      if (error.code !== "ENOENT") {
        // A corrupt file must not stop the app booting: .env still works.
        console.error(`${LOG_PREFIX} Could not read ${this.filePath}, using .env only:`, error.message);
      }
      return { version: SCHEMA_VERSION, homeAssistant: {} };
    }
  }

  // Write to a temp file and rename over the old one, so a crash or power cut
  // mid-write leaves the previous settings rather than half a JSON file.
  persist() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.filePath);
  }

  canEncrypt() {
    try {
      return !!this.safeStorage && this.safeStorage.isEncryptionAvailable();
    } catch {
      return false;
    }
  }

  encrypt(plaintext) {
    return this.safeStorage.encryptString(String(plaintext)).toString("base64");
  }

  // null when there is nothing saved OR it cannot be decrypted here; the
  // second case is told apart by describe() via tokenUnreadable.
  decrypt(ciphertext) {
    if (!ciphertext || !this.safeStorage) return null;
    try {
      return this.safeStorage.decryptString(Buffer.from(ciphertext, "base64"));
    } catch {
      return null;
    }
  }

  // --- Home Assistant -------------------------------------------------------

  // The effective connection: saved value, else .env, else the default.
  // Main process only - this is the one place the token is decrypted.
  getHomeAssistant() {
    const saved = this.data.homeAssistant || {};
    const env = readHomeAssistantEnv(this.env);
    const savedToken = this.decrypt(saved.tokenEncrypted);
    return {
      host: saved.host ?? env.host ?? HA_DEFAULTS.host,
      port: saved.port ?? env.port ?? HA_DEFAULTS.port,
      ssl: saved.ssl ?? env.ssl ?? HA_DEFAULTS.ssl,
      token: savedToken ?? env.token ?? null,
    };
  }

  // What the Settings tab draws. Never contains the token.
  describeHomeAssistant() {
    const saved = this.data.homeAssistant || {};
    const env = readHomeAssistantEnv(this.env);
    const effective = this.getHomeAssistant();
    const sourceOf = (field) =>
      saved[field] !== undefined ? "saved" : env[field] !== null ? "env" : "default";

    const tokenUnreadable = !!saved.tokenEncrypted && this.decrypt(saved.tokenEncrypted) === null;
    let tokenSource = "none";
    if (saved.tokenEncrypted && !tokenUnreadable) tokenSource = "saved";
    else if (env.token) tokenSource = "env";

    return {
      host: effective.host,
      port: effective.port,
      ssl: effective.ssl,
      tokenSet: !!effective.token,
      tokenUnreadable,
      sources: {
        host: sourceOf("host"),
        port: sourceOf("port"),
        ssl: sourceOf("ssl"),
        token: tokenSource,
      },
      hasSaved: Object.keys(saved).length > 0,
      canEncrypt: this.canEncrypt(),
    };
  }

  // Validates without saving. Returns { ok, value } or { ok: false, error }.
  // `token`: omitted or "" keeps whatever is in effect; a string replaces it.
  validateHomeAssistant(input = {}) {
    const host = String(input.host ?? "").trim();
    if (!isValidHost(host)) {
      return { ok: false, error: "Enter a host name or IP address only - no http://, path or port." };
    }
    const port = parsePort(input.port);
    if (port === null) return { ok: false, error: "Port must be a number from 1 to 65535." };
    const ssl = input.ssl === true;

    let token = null;
    if (typeof input.token === "string" && input.token.trim() !== "") {
      token = input.token.trim();
      if (token.length > MAX_TOKEN_LENGTH || /\s/.test(token)) {
        return { ok: false, error: "That does not look like a Home Assistant token." };
      }
    }
    return { ok: true, value: { host, port, ssl, token } };
  }

  // Same rules as validate, plus: the resulting connection details, token
  // included, for testing a connection before saving it.
  resolveHomeAssistantDraft(input) {
    const checked = this.validateHomeAssistant(input);
    if (!checked.ok) return checked;
    const { token, ...rest } = checked.value;
    return { ok: true, value: { ...rest, token: token ?? this.getHomeAssistant().token } };
  }

  saveHomeAssistant(input) {
    const checked = this.validateHomeAssistant(input);
    if (!checked.ok) return { success: false, error: checked.error };
    const { host, port, ssl, token } = checked.value;

    const next = { ...(this.data.homeAssistant || {}), host, port, ssl };
    if (token !== null) {
      if (!this.canEncrypt()) {
        return {
          success: false,
          error: "This PC cannot encrypt secrets, so the token was not saved. Keep it in .env instead.",
        };
      }
      next.tokenEncrypted = this.encrypt(token);
    }

    this.data.homeAssistant = next;
    this.persist();
    console.log(`${LOG_PREFIX} Home Assistant settings saved (${host}:${port}${ssl ? ", SSL" : ""})`);
    return { success: true };
  }

  // Forget everything saved here; .env takes over again.
  resetHomeAssistant() {
    this.data.homeAssistant = {};
    this.persist();
    console.log(`${LOG_PREFIX} Home Assistant settings cleared - using .env`);
    return { success: true };
  }
}

module.exports = { AppSettingsStore, getSettingsPath, HA_DEFAULTS };
