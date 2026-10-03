// Pins that the Home Assistant camera paths follow the Settings tab, not .env.
// They open their own short-lived Home Assistant sockets, so they did not move
// when haClient was re-pointed - a host saved in Settings changed the lights
// and left every Home Assistant camera tile on the old address.
const test = require("node:test");
const assert = require("node:assert/strict");

const homeAssistantCamera = require("../camera/homeAssistantCamera.js");
const cameraHandlers = require("./cameraHandlers.js");

test("the camera picker uses the plugged-in settings, not the HA_ lines", async (t) => {
  const seen = [];
  t.mock.method(homeAssistantCamera, "listCameraEntities", async (config) => {
    seen.push(config);
    return [];
  });
  const savedEnv = { ...process.env };
  process.env.HA_HOST = "192.168.178.180";
  process.env.HA_TOKEN = "env-token";
  t.after(() => {
    process.env = savedEnv;
    cameraHandlers.setHaConfigSource(null);
  });

  cameraHandlers.setHaConfigSource(() => ({ host: "100.67.78.39", port: 80, ssl: false, token: "saved" }));
  const result = await cameraHandlers.listHomeAssistantCameras();
  assert.equal(result.ok, true);
  assert.equal(seen[0].host, "100.67.78.39");
  assert.equal(seen[0].token, "saved");
});

test("with no token in the settings, the picker says Home Assistant is not configured", async (t) => {
  t.after(() => cameraHandlers.setHaConfigSource(null));
  cameraHandlers.setHaConfigSource(() => ({ host: "ha", port: 8123, ssl: false, token: null }));
  const result = await cameraHandlers.listHomeAssistantCameras();
  assert.equal(result.ok, false);
  assert.match(result.error, /not configured/);
});

test("without a plugged-in source it still reads .env, as before", async (t) => {
  const seen = [];
  t.mock.method(homeAssistantCamera, "listCameraEntities", async (config) => {
    seen.push(config);
    return [];
  });
  const savedEnv = { ...process.env };
  process.env.HA_HOST = "from-env";
  process.env.HA_TOKEN = "env-token";
  t.after(() => (process.env = savedEnv));
  cameraHandlers.setHaConfigSource(null);
  await cameraHandlers.listHomeAssistantCameras();
  assert.equal(seen[0].host, "from-env");
});
