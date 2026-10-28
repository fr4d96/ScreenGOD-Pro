// getStreamInfo asks Home Assistant about the tile's own camera only, and
// keeps a good answer for HA_ENTITY_INFO_TTL_MS. Before 2026-10-29 every
// tile ran the full camera listing - a capabilities call for every HA camera,
// each on its own socket - so a wall of HA tiles flooded HA on every start.
const test = require("node:test");
const assert = require("node:assert/strict");

const homeAssistantCamera = require("../camera/homeAssistantCamera.js");
const cameraHandlers = require("./cameraHandlers.js");

const ROOM = { id: "jp" };
const HA = { host: "100.67.78.39", port: 80, ssl: false, token: "test-token" };
const cameraService = {
  getCameras: () => [
    { id: "jp-1", name: "JP 1", enabled: true, source: "homeassistant", haEntityId: "camera.jp_1" },
  ],
};

function webrtcEntity(overrides = {}) {
  return { entityId: "camera.jp_1", name: "JP 1", supportsWebRtc: true, supportsHls: true, available: true, ...overrides };
}

test.beforeEach(() => cameraHandlers.clearHaEntityInfoCache());

test("tiles starting together share one ask, and the next start uses the kept answer", async (t) => {
  const describe = t.mock.method(homeAssistantCamera, "describeCameraEntity", async () => webrtcEntity());
  const listing = t.mock.method(homeAssistantCamera, "listCameraEntities", async () => []);

  const together = await Promise.all(
    [1, 2, 3].map(() => cameraHandlers.getStreamInfo(cameraService, ROOM, "jp-1", HA))
  );
  const later = await cameraHandlers.getStreamInfo(cameraService, ROOM, "jp-1", HA);

  assert.equal(describe.mock.callCount(), 1);
  assert.equal(listing.mock.callCount(), 0);
  for (const info of [...together, later]) assert.equal(info.streamKind, "webrtc");
});

test("a failed ask is not kept, so the tile's retry asks HA again", async (t) => {
  let calls = 0;
  t.mock.method(homeAssistantCamera, "describeCameraEntity", async () => {
    calls += 1;
    if (calls === 1) throw new Error("Home Assistant request timed out.");
    return webrtcEntity();
  });
  t.mock.method(console, "error", () => {});

  const first = await cameraHandlers.getStreamInfo(cameraService, ROOM, "jp-1", HA);
  const retry = await cameraHandlers.getStreamInfo(cameraService, ROOM, "jp-1", HA);

  assert.equal(first.streamKind, null);
  assert.equal(retry.streamKind, "webrtc");
  assert.equal(calls, 2);
});

test("an unavailable camera is not kept either", async (t) => {
  let calls = 0;
  t.mock.method(homeAssistantCamera, "describeCameraEntity", async () => {
    calls += 1;
    return webrtcEntity({ available: calls > 1 });
  });
  t.mock.method(console, "error", () => {});

  const first = await cameraHandlers.getStreamInfo(cameraService, ROOM, "jp-1", HA);
  const retry = await cameraHandlers.getStreamInfo(cameraService, ROOM, "jp-1", HA);

  assert.equal(first.streamKind, null);
  assert.match(first.lastError, /unavailable/);
  assert.equal(retry.streamKind, "webrtc");
});

test("the kept answer is per Home Assistant: a new host in Settings asks again", async (t) => {
  const describe = t.mock.method(homeAssistantCamera, "describeCameraEntity", async () => webrtcEntity());

  await cameraHandlers.getStreamInfo(cameraService, ROOM, "jp-1", HA);
  await cameraHandlers.getStreamInfo(cameraService, ROOM, "jp-1", { ...HA, host: "192.168.178.180" });

  assert.equal(describe.mock.callCount(), 2);
});

test("the answer is kept for one minute", () => {
  assert.equal(cameraHandlers.HA_ENTITY_INFO_TTL_MS, 60 * 1000);
});
