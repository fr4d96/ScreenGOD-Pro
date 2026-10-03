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
