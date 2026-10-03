const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { AppSettingsStore, getSettingsPath, HA_DEFAULTS } = require("./appSettingsStore.js");

// Reversible and obviously not plaintext, so a test can tell what reached disk.
function fakeSafeStorage({ available = true, key = "k1" } = {}) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (s) => Buffer.from(`${key}:${s}`.split("").reverse().join("")),
    decryptString: (buf) => {
      const plain = buf.toString().split("").reverse().join("");
      if (!plain.startsWith(`${key}:`)) throw new Error("wrong machine");
      return plain.slice(key.length + 1);
    },
  };
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "screengod-settings-"));
}

const ENV = { HA_HOST: "10.0.0.5", HA_PORT: "8123", HA_TOKEN: "env-token", HA_SSL: "false" };

test("with nothing saved, every value comes from .env", () => {
  const store = new AppSettingsStore({ userDataPath: tempDir(), safeStorage: fakeSafeStorage(), env: ENV });
  assert.deepEqual(store.getHomeAssistant(), { host: "10.0.0.5", port: 8123, ssl: false, token: "env-token" });
  const d = store.describeHomeAssistant();
  assert.deepEqual(d.sources, { host: "env", port: "env", ssl: "env", token: "env" });
  assert.equal(d.hasSaved, false);
});

test("with no .env either, the client defaults apply and there is no token", () => {
  const store = new AppSettingsStore({ userDataPath: tempDir(), safeStorage: fakeSafeStorage(), env: {} });
  const ha = store.getHomeAssistant();
  assert.equal(ha.host, HA_DEFAULTS.host);
  assert.equal(ha.port, HA_DEFAULTS.port);
  assert.equal(ha.token, null);
  assert.equal(store.describeHomeAssistant().sources.token, "none");
});

test("saved values win over .env, and the token is never on disk in plain text", () => {
  const dir = tempDir();
  const store = new AppSettingsStore({ userDataPath: dir, safeStorage: fakeSafeStorage(), env: ENV });
  const result = store.saveHomeAssistant({ host: "100.67.78.39", port: 80, ssl: false, token: "saved-token" });
  assert.equal(result.success, true);

  const reopened = new AppSettingsStore({ userDataPath: dir, safeStorage: fakeSafeStorage(), env: ENV });
  assert.deepEqual(reopened.getHomeAssistant(), { host: "100.67.78.39", port: 80, ssl: false, token: "saved-token" });
  assert.equal(fs.readFileSync(getSettingsPath(dir), "utf8").includes("saved-token"), false);
});

test("describe never returns the token", () => {
  const store = new AppSettingsStore({ userDataPath: tempDir(), safeStorage: fakeSafeStorage(), env: ENV });
  store.saveHomeAssistant({ host: "ha", port: 8123, token: "secret-value" });
  const text = JSON.stringify(store.describeHomeAssistant());
  assert.equal(text.includes("secret-value"), false);
  assert.equal(text.includes("env-token"), false);
});

test("a blank token keeps the one already in effect", () => {
  const store = new AppSettingsStore({ userDataPath: tempDir(), safeStorage: fakeSafeStorage(), env: ENV });
  store.saveHomeAssistant({ host: "ha", port: 8123, token: "first" });
  store.saveHomeAssistant({ host: "ha2", port: 8123, token: "" });
  assert.equal(store.getHomeAssistant().token, "first");
  assert.equal(store.getHomeAssistant().host, "ha2");
});

test("a token is refused rather than stored in the clear when encryption is unavailable", () => {
  const dir = tempDir();
  const store = new AppSettingsStore({ userDataPath: dir, safeStorage: fakeSafeStorage({ available: false }), env: ENV });
  const result = store.saveHomeAssistant({ host: "ha", port: 8123, token: "nope" });
  assert.equal(result.success, false);
  assert.equal(fs.existsSync(getSettingsPath(dir)), false);
});

test("a token encrypted on another PC is reported and .env is used meanwhile", () => {
  const dir = tempDir();
  new AppSettingsStore({ userDataPath: dir, safeStorage: fakeSafeStorage({ key: "pc-a" }), env: ENV })
    .saveHomeAssistant({ host: "ha", port: 8123, token: "from-pc-a" });

  const elsewhere = new AppSettingsStore({ userDataPath: dir, safeStorage: fakeSafeStorage({ key: "pc-b" }), env: ENV });
  assert.equal(elsewhere.getHomeAssistant().token, "env-token");
  const d = elsewhere.describeHomeAssistant();
  assert.equal(d.tokenUnreadable, true);
  assert.equal(d.sources.token, "env");
});

test("bad input is refused with a message and nothing is saved", () => {
  const dir = tempDir();
  const store = new AppSettingsStore({ userDataPath: dir, safeStorage: fakeSafeStorage(), env: ENV });
  for (const input of [
    { host: "http://ha.local", port: 8123 },
    { host: "ha.local/path", port: 8123 },
    { host: "", port: 8123 },
    { host: "ha", port: 0 },
    { host: "ha", port: 70000 },
    { host: "ha", port: 8123, token: "has spaces in it" },
  ]) {
    const result = store.saveHomeAssistant(input);
    assert.equal(result.success, false, JSON.stringify(input));
    assert.ok(result.error);
  }
  assert.equal(fs.existsSync(getSettingsPath(dir)), false);
});

test("reset forgets everything saved and .env takes over again", () => {
  const store = new AppSettingsStore({ userDataPath: tempDir(), safeStorage: fakeSafeStorage(), env: ENV });
  store.saveHomeAssistant({ host: "ha", port: 9000, ssl: true, token: "saved" });
  store.resetHomeAssistant();
  assert.deepEqual(store.getHomeAssistant(), { host: "10.0.0.5", port: 8123, ssl: false, token: "env-token" });
  assert.equal(store.describeHomeAssistant().hasSaved, false);
});

test("a corrupt settings file does not stop the app - .env is used", () => {
  const dir = tempDir();
  fs.mkdirSync(path.dirname(getSettingsPath(dir)), { recursive: true });
  fs.writeFileSync(getSettingsPath(dir), "{ not json");
  const store = new AppSettingsStore({ userDataPath: dir, safeStorage: fakeSafeStorage(), env: ENV });
  assert.equal(store.getHomeAssistant().host, "10.0.0.5");
});

test("a draft test uses the saved token when the form's token is blank", () => {
  const store = new AppSettingsStore({ userDataPath: tempDir(), safeStorage: fakeSafeStorage(), env: ENV });
  const draft = store.resolveHomeAssistantDraft({ host: "other", port: 8123, token: "" });
  assert.equal(draft.ok, true);
  assert.equal(draft.value.token, "env-token");
  assert.equal(draft.value.host, "other");
});

// --- Software update --------------------------------------------------------

const UPDATE_ENV = { UPDATE_REPO: "venue/app", UPDATE_TOKEN: "env-gh", UPDATE_POLL_MINUTES: "15" };

test("update: with nothing saved, every value comes from .env", () => {
  const store = new AppSettingsStore({ userDataPath: tempDir(), safeStorage: fakeSafeStorage(), env: UPDATE_ENV });
  assert.deepEqual(store.getUpdate(), { repo: "venue/app", pollMinutes: 15, token: "env-gh" });
  assert.deepEqual(store.describeUpdate().sources, { repo: "env", pollMinutes: "env", token: "env" });
});

test("update: with no .env, checking is off at the updater's default interval", () => {
  const store = new AppSettingsStore({ userDataPath: tempDir(), safeStorage: fakeSafeStorage(), env: {} });
  assert.deepEqual(store.getUpdate(), { repo: "", pollMinutes: 10, token: null });
});

test("update: a saved empty repo turns checking off even when .env names one", () => {
  const store = new AppSettingsStore({ userDataPath: tempDir(), safeStorage: fakeSafeStorage(), env: UPDATE_ENV });
  assert.equal(store.saveUpdate({ repo: "", pollMinutes: 15 }).success, true);
  assert.equal(store.getUpdate().repo, "");
});

test("update: saved values win, the token is encrypted, and describe hides it", () => {
  const dir = tempDir();
  const store = new AppSettingsStore({ userDataPath: dir, safeStorage: fakeSafeStorage(), env: UPDATE_ENV });
  store.saveUpdate({ repo: "other/app", pollMinutes: 5, token: "ghp_saved" });
  const reopened = new AppSettingsStore({ userDataPath: dir, safeStorage: fakeSafeStorage(), env: UPDATE_ENV });
  assert.deepEqual(reopened.getUpdate(), { repo: "other/app", pollMinutes: 5, token: "ghp_saved" });
  assert.equal(fs.readFileSync(getSettingsPath(dir), "utf8").includes("ghp_saved"), false);
  assert.equal(JSON.stringify(reopened.describeUpdate()).includes("ghp_saved"), false);
});

test("update: removing the token overrides .env too, and pasting one brings it back", () => {
  const store = new AppSettingsStore({ userDataPath: tempDir(), safeStorage: fakeSafeStorage(), env: UPDATE_ENV });
  store.saveUpdate({ repo: "venue/app", pollMinutes: 15, clearToken: true });
  assert.equal(store.getUpdate().token, null);
  assert.equal(store.describeUpdate().tokenSet, false);
  store.saveUpdate({ repo: "venue/app", pollMinutes: 15, token: "fresh" });
  assert.equal(store.getUpdate().token, "fresh");
});

test("update: bad repo, interval or token is refused", () => {
  const store = new AppSettingsStore({ userDataPath: tempDir(), safeStorage: fakeSafeStorage(), env: UPDATE_ENV });
  for (const input of [
    { repo: "https://github.com/venue/app", pollMinutes: 10 },
    { repo: "just-a-name", pollMinutes: 10 },
    { repo: "venue/app", pollMinutes: 0 },
    { repo: "venue/app", pollMinutes: 2.5 },
    { repo: "venue/app", pollMinutes: 99999 },
    { repo: "venue/app", pollMinutes: 10, token: "has space" },
  ]) {
    assert.equal(store.saveUpdate(input).success, false, JSON.stringify(input));
  }
});

test("update: a draft with a blank token tests with the one in effect; cleared tests with none", () => {
  const store = new AppSettingsStore({ userDataPath: tempDir(), safeStorage: fakeSafeStorage(), env: UPDATE_ENV });
  assert.equal(store.resolveUpdateDraft({ repo: "a/b", pollMinutes: 10, token: "" }).value.token, "env-gh");
  assert.equal(store.resolveUpdateDraft({ repo: "a/b", pollMinutes: 10, clearToken: true }).value.token, null);
});

test("update: reset goes back to .env and leaves Home Assistant alone", () => {
  const store = new AppSettingsStore({ userDataPath: tempDir(), safeStorage: fakeSafeStorage(), env: { ...ENV, ...UPDATE_ENV } });
  store.saveHomeAssistant({ host: "ha", port: 8123 });
  store.saveUpdate({ repo: "x/y", pollMinutes: 3 });
  store.resetUpdate();
  assert.equal(store.getUpdate().repo, "venue/app");
  assert.equal(store.getHomeAssistant().host, "ha");
});

// --- AI Assist --------------------------------------------------------------

const AGENT_ENV = { BASE44_AGENT_API_KEY: "env-key" };

test("agent: with nothing saved the key comes from .env and the rest are defaults", () => {
  const store = new AppSettingsStore({ userDataPath: tempDir(), safeStorage: fakeSafeStorage(), env: AGENT_ENV });
  const a = store.getAgent();
  assert.equal(a.apiKey, "env-key");
  assert.equal(a.baseUrl, "https://app.base44.com");
  const d = store.describeAgent();
  assert.equal(d.sources.apiKey, "env");
  assert.equal(d.sources.agentId, "default");
  assert.equal(JSON.stringify(d).includes("env-key"), false, "describe never carries the key");
});

test("agent: a saved key is encrypted on disk and wins over .env", () => {
  const dir = tempDir();
  const store = new AppSettingsStore({ userDataPath: dir, safeStorage: fakeSafeStorage(), env: AGENT_ENV });
  assert.equal(store.saveAgent({ apiKey: "saved-key" }).success, true);
  assert.equal(store.getAgent().apiKey, "saved-key");
  assert.equal(fs.readFileSync(getSettingsPath(dir), "utf8").includes("saved-key"), false);
});

test("agent: removing the key turns AI Assist off even with a key in .env", () => {
  const store = new AppSettingsStore({ userDataPath: tempDir(), safeStorage: fakeSafeStorage(), env: AGENT_ENV });
  store.saveAgent({ clearKey: true });
  assert.equal(store.getAgent().apiKey, null);
  assert.equal(store.describeAgent().keySet, false);
  store.resetAgent();
  assert.equal(store.getAgent().apiKey, "env-key");
});

test("agent: blank advanced fields save as the defaults; bad ones are refused", () => {
  const store = new AppSettingsStore({ userDataPath: tempDir(), safeStorage: fakeSafeStorage(), env: AGENT_ENV });
  store.saveAgent({ baseUrl: "", agentId: "", agentName: "", apiKey: "" });
  assert.equal(store.getAgent().agentId, "6a793c28b7a7b781fe3165a7");
  assert.equal(store.getAgent().apiKey, "env-key", "a blank key keeps the one in effect");
  for (const input of [
    { baseUrl: "http://app.base44.com" },
    { baseUrl: "not a url" },
    { agentId: "has spaces" },
    { agentName: "x".repeat(65) },
    { apiKey: "two words" },
  ]) {
    assert.equal(store.saveAgent(input).success, false, JSON.stringify(input));
  }
});

test("agent: a trailing slash on the base URL is dropped", () => {
  const store = new AppSettingsStore({ userDataPath: tempDir(), safeStorage: fakeSafeStorage(), env: {} });
  store.saveAgent({ baseUrl: "https://staging.base44.com///" });
  assert.equal(store.getAgent().baseUrl, "https://staging.base44.com");
});

// --- Camera streaming -------------------------------------------------------

test("camera: with nothing in .env or saved, streams stay on this PC", () => {
  const store = new AppSettingsStore({ userDataPath: tempDir(), safeStorage: fakeSafeStorage(), env: {} });
  assert.deepEqual(store.getCameraStream(), { lanExposed: false, user: null, pass: null });
});

test("camera: .env values are used, and describe never carries the password", () => {
  const env = { CAMERA_STREAM_LAN: "true", CAMERA_STREAM_USER: "viewer", CAMERA_STREAM_PASSWORD: "env-secret" };
  const store = new AppSettingsStore({ userDataPath: tempDir(), safeStorage: fakeSafeStorage(), env });
  assert.deepEqual(store.getCameraStream(), { lanExposed: true, user: "viewer", pass: "env-secret" });
  assert.equal(JSON.stringify(store.describeCameraStream()).includes("env-secret"), false);
});

test("camera: sharing on the network needs a user and a password", () => {
  const store = new AppSettingsStore({ userDataPath: tempDir(), safeStorage: fakeSafeStorage(), env: {} });
  assert.equal(store.saveCameraStream({ lanExposed: true, user: "", pass: "longenough" }).success, false);
  assert.equal(store.saveCameraStream({ lanExposed: true, user: "viewer", pass: "" }).success, false);
  assert.equal(store.saveCameraStream({ lanExposed: true, user: "viewer", pass: "longenough" }).success, true);
  // Kept password satisfies the rule on the next save.
  assert.equal(store.saveCameraStream({ lanExposed: true, user: "viewer", pass: "" }).success, true);
});

test("camera: the saved password is encrypted on disk", () => {
  const dir = tempDir();
  const store = new AppSettingsStore({ userDataPath: dir, safeStorage: fakeSafeStorage(), env: {} });
  store.saveCameraStream({ lanExposed: true, user: "viewer", pass: "sup3r-secret" });
  assert.equal(fs.readFileSync(getSettingsPath(dir), "utf8").includes("sup3r-secret"), false);
  assert.equal(store.getCameraStream().pass, "sup3r-secret");
});

test("camera: short passwords, spaces and odd user names are refused", () => {
  const store = new AppSettingsStore({ userDataPath: tempDir(), safeStorage: fakeSafeStorage(), env: {} });
  for (const input of [
    { lanExposed: false, user: "viewer", pass: "short" },
    { lanExposed: false, user: "viewer", pass: "has a space" },
    { lanExposed: false, user: "bad user", pass: "" },
    { lanExposed: false, user: "a:b", pass: "" },
  ]) {
    assert.equal(store.saveCameraStream(input).success, false, JSON.stringify(input));
  }
});

test("camera: going back to .env is refused when .env would share without a login", () => {
  const store = new AppSettingsStore({ userDataPath: tempDir(), safeStorage: fakeSafeStorage(), env: { CAMERA_STREAM_LAN: "true" } });
  store.saveCameraStream({ lanExposed: false, user: "", pass: "" });
  assert.equal(store.resetCameraStream().success, false);
  assert.equal(store.getCameraStream().lanExposed, false, "the saved setting is kept");
});

// --- Startup switches -------------------------------------------------------

test("startup: with no .env, the defaults - window shown, relays reset, no forced guest window", () => {
  const store = new AppSettingsStore({ userDataPath: tempDir(), safeStorage: fakeSafeStorage(), env: {} });
  assert.deepEqual(store.getStartup(), { startInTray: false, relayAssertOnStartup: true, displayWindowAlways: false });
});

test("startup: .env is read exactly as main.js read it", () => {
  const read = (env) => new AppSettingsStore({ userDataPath: tempDir(), safeStorage: fakeSafeStorage(), env }).getStartup();
  assert.equal(read({ START_IN_TRAY: "true" }).startInTray, true);
  assert.equal(read({ START_IN_TRAY: "yes" }).startInTray, false, "only the word true");
  assert.equal(read({ RELAY_ASSERT_ON_STARTUP: "false" }).relayAssertOnStartup, false);
  assert.equal(read({ RELAY_ASSERT_ON_STARTUP: "no" }).relayAssertOnStartup, true, "on unless the word false");
  assert.equal(read({ DISPLAY_WINDOW: "always" }).displayWindowAlways, true);
  assert.equal(read({ DISPLAY_WINDOW: "true" }).displayWindowAlways, false, "only the word always");
});

test("startup: saved switches win over .env and survive a reopen", () => {
  const dir = tempDir();
  const env = { START_IN_TRAY: "true", RELAY_ASSERT_ON_STARTUP: "false" };
  const store = new AppSettingsStore({ userDataPath: dir, safeStorage: fakeSafeStorage(), env });
  store.saveStartup({ startInTray: false, relayAssertOnStartup: true, displayWindowAlways: true });
  const reopened = new AppSettingsStore({ userDataPath: dir, safeStorage: fakeSafeStorage(), env });
  assert.deepEqual(reopened.getStartup(), { startInTray: false, relayAssertOnStartup: true, displayWindowAlways: true });
  assert.equal(reopened.describeStartup().sources.startInTray, "saved");
});

test("startup: a missing or non-boolean value is refused", () => {
  const store = new AppSettingsStore({ userDataPath: tempDir(), safeStorage: fakeSafeStorage(), env: {} });
  assert.equal(store.saveStartup({ startInTray: true }).success, false);
  assert.equal(store.saveStartup({ startInTray: "true", relayAssertOnStartup: true, displayWindowAlways: false }).success, false);
});

test("startup: reset goes back to .env", () => {
  const store = new AppSettingsStore({ userDataPath: tempDir(), safeStorage: fakeSafeStorage(), env: { START_IN_TRAY: "true" } });
  store.saveStartup({ startInTray: false, relayAssertOnStartup: true, displayWindowAlways: false });
  store.resetStartup();
  assert.equal(store.getStartup().startInTray, true);
});
