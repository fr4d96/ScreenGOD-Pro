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
// Same numbers as server/updater.js.
const UPDATE_DEFAULTS = { repo: "", pollMinutes: 10 };
const MIN_POLL_MINUTES = 1;
const MAX_POLL_MINUTES = 24 * 60;
// AI Assist (ipc/agentHandlers.js). Same defaults as that file, which stays
// the authority on what they mean; repeated here only so the Settings tab can
// show what is in effect.
const AGENT_DEFAULTS = {
  baseUrl: "https://app.base44.com",
  agentId: "6a793c28b7a7b781fe3165a7",
  agentName: "your_agent",
};
const MAX_AGENT_FIELD_LENGTH = 64;
// GitHub's own rules: owner up to 39 chars of letters, digits and hyphens;
// repo names also allow dots and underscores.
const REPO_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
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

// The UPDATE_* lines exactly as server/updater.js used to read them.
function readUpdateEnv(env) {
  const repo = env.UPDATE_REPO === undefined ? null : String(env.UPDATE_REPO).trim();
  const token = (env.UPDATE_TOKEN || "").trim();
  const minutes = Number(env.UPDATE_POLL_MINUTES);
  return {
    repo,
    token: token || null,
    pollMinutes:
      env.UPDATE_POLL_MINUTES !== undefined && Number.isFinite(minutes) && minutes >= MIN_POLL_MINUTES
        ? minutes
        : null,
  };
}

// The CAMERA_STREAM_* lines exactly as main.js used to read them.
function readCameraStreamEnv(env) {
  const user = (env.CAMERA_STREAM_USER || "").trim();
  const pass = env.CAMERA_STREAM_PASSWORD || "";
  return {
    lanExposed: env.CAMERA_STREAM_LAN === undefined ? null : env.CAMERA_STREAM_LAN === "true",
    user: user || null,
    pass: pass || null,
  };
}

// The three startup lines exactly as main.js used to read them. Note the
// relay one is ON unless .env says "false", and the display one is only on
// for the exact word "always".
const STARTUP_DEFAULTS = { startInTray: false, relayAssertOnStartup: true, displayWindowAlways: false };

function readStartupEnv(env) {
  return {
    startInTray: env.START_IN_TRAY === undefined ? null : env.START_IN_TRAY === "true",
    relayAssertOnStartup:
      env.RELAY_ASSERT_ON_STARTUP === undefined ? null : env.RELAY_ASSERT_ON_STARTUP !== "false",
    displayWindowAlways: env.DISPLAY_WINDOW === undefined ? null : env.DISPLAY_WINDOW === "always",
  };
}

// The BASE44_AGENT_* lines exactly as ipc/agentHandlers.js used to read them.
function readAgentEnv(env) {
  const pick = (name) => {
    const value = (env[name] || "").trim();
    return value || null;
  };
  return {
    apiKey: pick("BASE44_AGENT_API_KEY"),
    baseUrl: pick("BASE44_AGENT_BASE_URL"),
    agentId: pick("BASE44_AGENT_ID"),
    agentName: pick("BASE44_AGENT_NAME"),
  };
}

function isValidToken(token) {
  return token.length <= MAX_TOKEN_LENGTH && !/\s/.test(token);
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
      return { version: SCHEMA_VERSION, homeAssistant: {}, update: {}, agent: {}, cameraStream: {}, startup: {}, ...parsed };
    } catch (error) {
      if (error.code !== "ENOENT") {
        // A corrupt file must not stop the app booting: .env still works.
        console.error(`${LOG_PREFIX} Could not read ${this.filePath}, using .env only:`, error.message);
      }
      return { version: SCHEMA_VERSION, homeAssistant: {}, update: {}, agent: {}, cameraStream: {}, startup: {} };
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
      if (!isValidToken(token)) {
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

  // --- Software update ------------------------------------------------------
  //
  // An empty repo is a real value - "update checking is off" - so a saved ""
  // wins over UPDATE_REPO in .env rather than falling through to it.
  //
  // Unlike Home Assistant, the token can be removed on purpose: it is only
  // needed while the release repo is private.

  getUpdate() {
    const saved = this.data.update || {};
    const env = readUpdateEnv(this.env);
    const savedToken = saved.tokenCleared ? null : this.decrypt(saved.tokenEncrypted);
    return {
      repo: saved.repo ?? env.repo ?? UPDATE_DEFAULTS.repo,
      pollMinutes: saved.pollMinutes ?? env.pollMinutes ?? UPDATE_DEFAULTS.pollMinutes,
      token: saved.tokenCleared ? null : savedToken ?? env.token ?? null,
    };
  }

  describeUpdate() {
    const saved = this.data.update || {};
    const env = readUpdateEnv(this.env);
    const effective = this.getUpdate();
    const sourceOf = (field) =>
      saved[field] !== undefined ? "saved" : env[field] !== null ? "env" : "default";

    const tokenUnreadable =
      !saved.tokenCleared && !!saved.tokenEncrypted && this.decrypt(saved.tokenEncrypted) === null;
    let tokenSource = "none";
    if (saved.tokenCleared) tokenSource = "saved";
    else if (saved.tokenEncrypted && !tokenUnreadable) tokenSource = "saved";
    else if (env.token) tokenSource = "env";

    return {
      repo: effective.repo,
      pollMinutes: effective.pollMinutes,
      tokenSet: !!effective.token,
      tokenUnreadable,
      sources: { repo: sourceOf("repo"), pollMinutes: sourceOf("pollMinutes"), token: tokenSource },
      hasSaved: Object.keys(saved).length > 0,
      canEncrypt: this.canEncrypt(),
    };
  }

  // `token`: omitted or "" keeps what is in effect; a string replaces it.
  // `clearToken: true` removes it, overriding any UPDATE_TOKEN in .env.
  validateUpdate(input = {}) {
    const repo = String(input.repo ?? "").trim();
    if (repo !== "" && !REPO_PATTERN.test(repo)) {
      return { ok: false, error: "Enter the release repo as owner/name, e.g. WebTZ-dev/ScreenGod - or leave it empty to turn update checks off." };
    }
    const pollMinutes = Number(input.pollMinutes);
    if (!Number.isInteger(pollMinutes) || pollMinutes < MIN_POLL_MINUTES || pollMinutes > MAX_POLL_MINUTES) {
      return { ok: false, error: `Check every must be a whole number of minutes from ${MIN_POLL_MINUTES} to ${MAX_POLL_MINUTES}.` };
    }
    const clearToken = input.clearToken === true;
    let token = null;
    if (!clearToken && typeof input.token === "string" && input.token.trim() !== "") {
      token = input.token.trim();
      if (!isValidToken(token)) return { ok: false, error: "That does not look like a GitHub token." };
    }
    return { ok: true, value: { repo, pollMinutes, token, clearToken } };
  }

  resolveUpdateDraft(input) {
    const checked = this.validateUpdate(input);
    if (!checked.ok) return checked;
    const { repo, pollMinutes, token, clearToken } = checked.value;
    return {
      ok: true,
      value: { repo, pollMinutes, token: clearToken ? null : token ?? this.getUpdate().token },
    };
  }

  saveUpdate(input) {
    const checked = this.validateUpdate(input);
    if (!checked.ok) return { success: false, error: checked.error };
    const { repo, pollMinutes, token, clearToken } = checked.value;

    const next = { ...(this.data.update || {}), repo, pollMinutes };
    if (clearToken) {
      delete next.tokenEncrypted;
      next.tokenCleared = true;
    } else if (token !== null) {
      if (!this.canEncrypt()) {
        return {
          success: false,
          error: "This PC cannot encrypt secrets, so the token was not saved. Keep it in .env instead.",
        };
      }
      next.tokenEncrypted = this.encrypt(token);
      delete next.tokenCleared;
    }

    this.data.update = next;
    this.persist();
    console.log(`${LOG_PREFIX} Update settings saved (${repo || "checking off"}, every ${pollMinutes} min)`);
    return { success: true };
  }

  resetUpdate() {
    this.data.update = {};
    this.persist();
    console.log(`${LOG_PREFIX} Update settings cleared - using .env`);
    return { success: true };
  }

  // --- AI Assist ------------------------------------------------------------
  //
  // The key is a Base44 personal access token: anyone holding it spends the
  // venue's quota, so it gets the same encrypted-only treatment as the other
  // tokens. Like the update token it can be removed on purpose, which turns
  // AI Assist off even when .env has a key.
  //
  // The other three fields are not secret and almost never change - they are
  // only for pointing at a staging agent. A blank one means "the default".

  getAgent() {
    const saved = this.data.agent || {};
    const env = readAgentEnv(this.env);
    const savedKey = saved.apiKeyCleared ? null : this.decrypt(saved.apiKeyEncrypted);
    return {
      apiKey: saved.apiKeyCleared ? null : savedKey ?? env.apiKey ?? null,
      baseUrl: saved.baseUrl ?? env.baseUrl ?? AGENT_DEFAULTS.baseUrl,
      agentId: saved.agentId ?? env.agentId ?? AGENT_DEFAULTS.agentId,
      agentName: saved.agentName ?? env.agentName ?? AGENT_DEFAULTS.agentName,
    };
  }

  describeAgent() {
    const saved = this.data.agent || {};
    const env = readAgentEnv(this.env);
    const effective = this.getAgent();
    const sourceOf = (field) =>
      saved[field] !== undefined ? "saved" : env[field] !== null ? "env" : "default";

    const keyUnreadable =
      !saved.apiKeyCleared && !!saved.apiKeyEncrypted && this.decrypt(saved.apiKeyEncrypted) === null;
    let keySource = "none";
    if (saved.apiKeyCleared) keySource = "saved";
    else if (saved.apiKeyEncrypted && !keyUnreadable) keySource = "saved";
    else if (env.apiKey) keySource = "env";

    return {
      keySet: !!effective.apiKey,
      keyUnreadable,
      baseUrl: effective.baseUrl,
      agentId: effective.agentId,
      agentName: effective.agentName,
      defaults: { ...AGENT_DEFAULTS },
      sources: {
        apiKey: keySource,
        baseUrl: sourceOf("baseUrl"),
        agentId: sourceOf("agentId"),
        agentName: sourceOf("agentName"),
      },
      hasSaved: Object.keys(saved).length > 0,
      canEncrypt: this.canEncrypt(),
    };
  }

  // `apiKey`: omitted or "" keeps what is in effect; a string replaces it.
  // `clearKey: true` removes it. Blank baseUrl/agentId/agentName mean the
  // default, and are stored as the default so .env cannot override them.
  validateAgent(input = {}) {
    const text = (value) => String(value ?? "").trim();

    let baseUrl = text(input.baseUrl).replace(/\/+$/, "") || AGENT_DEFAULTS.baseUrl;
    let parsed;
    try {
      parsed = new URL(baseUrl);
    } catch {
      parsed = null;
    }
    if (!parsed || parsed.protocol !== "https:" || parsed.search || parsed.hash) {
      return { ok: false, error: "Base URL must be an https:// address, e.g. https://app.base44.com." };
    }

    const agentId = text(input.agentId) || AGENT_DEFAULTS.agentId;
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(agentId)) {
      return { ok: false, error: "Agent ID is letters and digits only, as shown in the Base44 dashboard." };
    }

    const agentName = text(input.agentName) || AGENT_DEFAULTS.agentName;
    if (agentName.length > MAX_AGENT_FIELD_LENGTH) {
      return { ok: false, error: `Agent name can be at most ${MAX_AGENT_FIELD_LENGTH} characters.` };
    }

    const clearKey = input.clearKey === true;
    let apiKey = null;
    if (!clearKey && text(input.apiKey) !== "") {
      apiKey = text(input.apiKey);
      if (!isValidToken(apiKey)) return { ok: false, error: "That does not look like a Base44 API key." };
    }
    return { ok: true, value: { baseUrl, agentId, agentName, apiKey, clearKey } };
  }

  resolveAgentDraft(input) {
    const checked = this.validateAgent(input);
    if (!checked.ok) return checked;
    const { apiKey, clearKey, ...rest } = checked.value;
    return { ok: true, value: { ...rest, apiKey: clearKey ? null : apiKey ?? this.getAgent().apiKey } };
  }

  saveAgent(input) {
    const checked = this.validateAgent(input);
    if (!checked.ok) return { success: false, error: checked.error };
    const { baseUrl, agentId, agentName, apiKey, clearKey } = checked.value;

    const next = { ...(this.data.agent || {}), baseUrl, agentId, agentName };
    if (clearKey) {
      delete next.apiKeyEncrypted;
      next.apiKeyCleared = true;
    } else if (apiKey !== null) {
      if (!this.canEncrypt()) {
        return {
          success: false,
          error: "This PC cannot encrypt secrets, so the key was not saved. Keep it in .env instead.",
        };
      }
      next.apiKeyEncrypted = this.encrypt(apiKey);
      delete next.apiKeyCleared;
    }

    this.data.agent = next;
    this.persist();
    console.log(`${LOG_PREFIX} AI Assist settings saved (${clearKey ? "key removed" : "agent " + agentId})`);
    return { success: true };
  }

  resetAgent() {
    this.data.agent = {};
    this.persist();
    console.log(`${LOG_PREFIX} AI Assist settings cleared - using .env`);
    return { success: true };
  }

  // --- Camera streaming -----------------------------------------------------
  //
  // Whether room PCs on the network may watch the camera streams, and the
  // login they watch with. camera/mediamtxConfig.js refuses to expose the
  // streams without both a user and a password; validation here refuses the
  // same thing up front, so the form says so instead of MediaMTX failing to
  // start. Live video and microphone audio of players: the password is stored
  // encrypted like every other secret.

  getCameraStream() {
    const saved = this.data.cameraStream || {};
    const env = readCameraStreamEnv(this.env);
    return {
      lanExposed: saved.lanExposed ?? env.lanExposed ?? false,
      user: saved.user ?? env.user ?? null,
      pass: this.decrypt(saved.passEncrypted) ?? env.pass ?? null,
    };
  }

  describeCameraStream() {
    const saved = this.data.cameraStream || {};
    const env = readCameraStreamEnv(this.env);
    const effective = this.getCameraStream();
    const sourceOf = (field) =>
      saved[field] !== undefined ? "saved" : env[field] !== null ? "env" : "default";
    const passUnreadable = !!saved.passEncrypted && this.decrypt(saved.passEncrypted) === null;
    let passSource = "none";
    if (saved.passEncrypted && !passUnreadable) passSource = "saved";
    else if (env.pass) passSource = "env";

    return {
      lanExposed: effective.lanExposed,
      user: effective.user || "",
      passSet: !!effective.pass,
      passUnreadable,
      sources: { lanExposed: sourceOf("lanExposed"), user: sourceOf("user"), pass: passSource },
      hasSaved: Object.keys(saved).length > 0,
      canEncrypt: this.canEncrypt(),
    };
  }

  // `pass`: omitted or "" keeps the one in effect; a string replaces it.
  validateCameraStream(input = {}) {
    const lanExposed = input.lanExposed === true;
    const user = String(input.user ?? "").trim();
    if (user !== "" && !/^[A-Za-z0-9._-]{1,64}$/.test(user)) {
      return { ok: false, error: "User name is letters, digits, dots, dashes and underscores only." };
    }
    let pass = null;
    if (typeof input.pass === "string" && input.pass !== "") {
      pass = input.pass;
      if (pass.length < 8 || pass.length > 128 || /[\s\u0000-\u001f]/.test(pass)) {
        return { ok: false, error: "Password must be 8 to 128 characters with no spaces." };
      }
    }
    if (lanExposed) {
      const passInEffect = pass ?? this.getCameraStream().pass;
      if (!user || !passInEffect) {
        return {
          ok: false,
          error: "Streams can only be shared on the network with a user name and a password.",
        };
      }
    }
    return { ok: true, value: { lanExposed, user, pass } };
  }

  saveCameraStream(input) {
    const checked = this.validateCameraStream(input);
    if (!checked.ok) return { success: false, error: checked.error };
    const { lanExposed, user, pass } = checked.value;

    const next = { ...(this.data.cameraStream || {}), lanExposed, user };
    if (pass !== null) {
      if (!this.canEncrypt()) {
        return {
          success: false,
          error: "This PC cannot encrypt secrets, so the password was not saved. Keep it in .env instead.",
        };
      }
      next.passEncrypted = this.encrypt(pass);
    }

    this.data.cameraStream = next;
    this.persist();
    console.log(`${LOG_PREFIX} Camera streaming saved (${lanExposed ? "shared on the network" : "this PC only"})`);
    return { success: true };
  }

  // Refused like a save would be when .env shares the streams on the network
  // without a login: MediaMTX would then not start at all.
  resetCameraStream() {
    const env = readCameraStreamEnv(this.env);
    if (env.lanExposed && (!env.user || !env.pass)) {
      return {
        success: false,
        error: ".env shares the streams on the network without a user and password, so it was not used.",
      };
    }
    this.data.cameraStream = {};
    this.persist();
    console.log(`${LOG_PREFIX} Camera streaming settings cleared - using .env`);
    return { success: true };
  }

  // --- Startup switches -----------------------------------------------------
  //
  // Read once when ScreenGOD starts, so a change takes effect on the next
  // start - the tab says so. Plain booleans, nothing secret. Per machine by
  // nature: userData is, and "start in the tray" is right for the server PC
  // and wrong for the office PC opening the same exe.

  getStartup() {
    const saved = this.data.startup || {};
    const env = readStartupEnv(this.env);
    const pick = (field) => saved[field] ?? env[field] ?? STARTUP_DEFAULTS[field];
    return {
      startInTray: pick("startInTray"),
      relayAssertOnStartup: pick("relayAssertOnStartup"),
      displayWindowAlways: pick("displayWindowAlways"),
    };
  }

  describeStartup() {
    const saved = this.data.startup || {};
    const env = readStartupEnv(this.env);
    const sourceOf = (field) =>
      saved[field] !== undefined ? "saved" : env[field] !== null ? "env" : "default";
    return {
      ...this.getStartup(),
      sources: {
        startInTray: sourceOf("startInTray"),
        relayAssertOnStartup: sourceOf("relayAssertOnStartup"),
        displayWindowAlways: sourceOf("displayWindowAlways"),
      },
      hasSaved: Object.keys(saved).length > 0,
    };
  }

  saveStartup(input = {}) {
    const next = {};
    for (const field of Object.keys(STARTUP_DEFAULTS)) {
      if (typeof input[field] !== "boolean") {
        return { success: false, error: `Missing a yes/no value for ${field}.` };
      }
      next[field] = input[field];
    }
    this.data.startup = next;
    this.persist();
    console.log(`${LOG_PREFIX} Startup settings saved - they apply the next time ScreenGOD starts`);
    return { success: true };
  }

  resetStartup() {
    this.data.startup = {};
    this.persist();
    console.log(`${LOG_PREFIX} Startup settings cleared - using .env`);
    return { success: true };
  }
}

module.exports = {
  AppSettingsStore,
  getSettingsPath,
  HA_DEFAULTS,
  UPDATE_DEFAULTS,
  AGENT_DEFAULTS,
  STARTUP_DEFAULTS,
};
