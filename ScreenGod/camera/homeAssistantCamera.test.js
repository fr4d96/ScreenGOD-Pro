// Home Assistant 2025.10 dropped attributes.frontend_stream_type from
// get_states - it was replaced by a per-entity camera/capabilities
// WebSocket command. Real measured responses from a live 2025.10.3 instance
// are what these fixtures are built from: frontend_stream_type absent
// entirely, supported_features still carrying the STREAM bit (2), and
// camera/capabilities answering { frontend_stream_types: ["web_rtc", "hls"] }
// for a camera that genuinely supports both.
//
// No real Home Assistant, no real socket: every test here injects
// options.sendCommand (see the TEST SEAM comment in homeAssistantCamera.js)
// as a fake transport, the same way test/tlsConfig.test.js swaps in a temp
// dir instead of touching the real filesystem HA/MediaMTX would use.

const test = require("node:test");
const assert = require("node:assert/strict");

const homeAssistantCamera = require("./homeAssistantCamera.js");

const CONFIG = { host: "homeassistant.local", port: 8123, token: "fake-long-lived-token", ssl: false };

// Builds a fake options.sendCommand(config, command, timeoutMs) that answers
// by command.type, the same shape sendOneCommand resolves with (the bare
// `result` field of a WS "result" message, not the whole envelope). A
// handler may throw/reject to simulate a command HA doesn't support or that
// otherwise fails - callers use that to exercise the legacy fallback.
function fakeTransport(handlers) {
  return async (_config, command) => {
    const handler = handlers[command.type];
    if (!handler) {
      throw new Error(`unexpected command in test: ${command.type}`);
    }
    return handler(command);
  };
}

// A camera.fi9900e get_states entry with frontend_stream_type absent
// entirely (the 2025.10 shape) and the STREAM feature bit set.
function fi9900eState(overrides = {}) {
  return {
    entity_id: "camera.fi9900e",
    state: "idle",
    attributes: {
      friendly_name: "Fi9900e",
      supported_features: 2,
      access_token: "per-entity-short-lived-token",
      ...overrides,
    },
  };
}

test("camera/capabilities reporting web_rtc and hls yields both flags true", async () => {
  const sendCommand = fakeTransport({
    get_states: () => [fi9900eState()],
    "camera/capabilities": (command) => {
      assert.equal(command.entity_id, "camera.fi9900e");
      return { frontend_stream_types: ["web_rtc", "hls"] };
    },
  });

  const cameras = await homeAssistantCamera.listCameraEntities(CONFIG, { sendCommand });

  assert.equal(cameras.length, 1);
  assert.deepEqual(cameras[0], {
    entityId: "camera.fi9900e",
    name: "Fi9900e",
    supportsWebRtc: true,
    supportsHls: true,
    available: true,
  });
});

test("an entity HA reports as unavailable is still listed, but not available", async () => {
  const sendCommand = fakeTransport({
    get_states: () => [{ ...fi9900eState(), state: "unavailable" }],
    "camera/capabilities": () => ({ frontend_stream_types: ["web_rtc", "hls"] }),
  });

  const cameras = await homeAssistantCamera.listCameraEntities(CONFIG, { sendCommand });

  assert.equal(cameras.length, 1);
  assert.equal(cameras[0].available, false);
});

test("a failing camera/capabilities command falls back to the supported_features bit", async () => {
  const sendCommand = fakeTransport({
    get_states: () => [fi9900eState()],
    "camera/capabilities": () => {
      throw new Error("unknown command (older HA core)");
    },
  });

  const cameras = await homeAssistantCamera.listCameraEntities(CONFIG, { sendCommand });

  assert.equal(cameras.length, 1);
  assert.equal(cameras[0].supportsHls, true);
  assert.equal(cameras[0].supportsWebRtc, false);
});

test("listCameraEntities keeps the other entities when one's capabilities call fails", async () => {
  const sendCommand = fakeTransport({
    get_states: () => [
      fi9900eState(),
      {
        entity_id: "camera.foyer",
        state: "idle",
        attributes: { friendly_name: "Foyer", supported_features: 0 },
      },
    ],
    "camera/capabilities": (command) => {
      if (command.entity_id === "camera.fi9900e") {
        return { frontend_stream_types: ["web_rtc", "hls"] };
      }
      throw new Error("capabilities failed for this one entity");
    },
  });

  const cameras = await homeAssistantCamera.listCameraEntities(CONFIG, { sendCommand });

  assert.equal(cameras.length, 2);
  const byId = Object.fromEntries(cameras.map((camera) => [camera.entityId, camera]));
  assert.equal(byId["camera.fi9900e"].supportsHls, true);
  assert.equal(byId["camera.fi9900e"].supportsWebRtc, true);
  // camera.foyer's capabilities call failed and its supported_features has
  // no STREAM bit, so it falls back to unsupported rather than the whole
  // list rejecting.
  assert.equal(byId["camera.foyer"].supportsHls, false);
  assert.equal(byId["camera.foyer"].supportsWebRtc, false);
});

test("resolveStream prefer hls returns an absolute url built from HA's relative one", async () => {
  const sendCommand = fakeTransport({
    "camera/capabilities": (command) => {
      assert.equal(command.entity_id, "camera.fi9900e");
      return { frontend_stream_types: ["web_rtc", "hls"] };
    },
    "camera/stream": (command) => {
      assert.equal(command.entity_id, "camera.fi9900e");
      assert.equal(command.format, "hls");
      return { url: "/api/hls/some-signed-token/master_playlist.m3u8" };
    },
  });

  const resolved = await homeAssistantCamera.resolveStream(CONFIG, "camera.fi9900e", { sendCommand });

  assert.equal(resolved.kind, "hls");
  assert.equal(resolved.url, "http://homeassistant.local:8123/api/hls/some-signed-token/master_playlist.m3u8");
  assert.equal(typeof resolved.expiresInMs, "number");
  // get_states was never registered as a handler above - if resolveStream
  // had called it, fakeTransport would have thrown "unexpected command".
});

test("resolveStream prefer webrtc still throws, unimplemented", async () => {
  await assert.rejects(
    () => homeAssistantCamera.resolveStream(CONFIG, "camera.fi9900e", { prefer: "webrtc" }),
    /webrtc not implemented/
  );
});

test("describeCameraEntity asks camera/capabilities for that one entity only", async () => {
  const asked = [];
  const sendCommand = fakeTransport({
    get_states: () => [
      fi9900eState(),
      { entity_id: "camera.pow_1", state: "idle", attributes: {} },
      { entity_id: "camera.gh_2", state: "idle", attributes: {} },
    ],
    "camera/capabilities": (command) => {
      asked.push(command.entity_id);
      return { frontend_stream_types: ["web_rtc", "hls"] };
    },
  });

  const entity = await homeAssistantCamera.describeCameraEntity(CONFIG, "camera.fi9900e", { sendCommand });

  assert.deepEqual(asked, ["camera.fi9900e"]);
  assert.equal(entity.entityId, "camera.fi9900e");
  assert.equal(entity.supportsWebRtc, true);
  assert.equal(entity.available, true);
});

test("describeCameraEntity resolves null for an entity HA does not know", async () => {
  const sendCommand = fakeTransport({ get_states: () => [fi9900eState()] });
  assert.equal(await homeAssistantCamera.describeCameraEntity(CONFIG, "camera.gone", { sendCommand }), null);
});
