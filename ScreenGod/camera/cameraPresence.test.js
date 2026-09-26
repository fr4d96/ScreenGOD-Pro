// camera/cameraPresence.js turns Home Assistant's state_changed events into
// per-room presence pushes. Nothing here touches Home Assistant, the
// renderer or a real clock - listCameras, presenceSensor and push are all
// fakes, and `now` is an injectable counter so a test can advance time by
// hand, the same style as homeAssistantPtz.test.js's FakeClock.

const test = require("node:test");
const assert = require("node:assert/strict");

const { CameraPresence, MAP_TTL_MS, SNAPSHOT_WINDOW_MS } = require("./cameraPresence.js");

const JP = { id: "jp" };
const GH = { id: "gh" };

// Two rooms, one Home Assistant-backed camera each, plus a disabled one and
// a non-Home Assistant one that must never be looked up.
function twoRoomCameras() {
  return [
    { room: JP, camera: { id: "jp-1", enabled: true, source: "homeassistant", haEntityId: "camera.jp1_sd_stream" } },
    { room: GH, camera: { id: "gh-1", enabled: true, source: "homeassistant", haEntityId: "camera.gh1_sd_stream" } },
  ];
}

// A presenceSensor fake driven by a plain map of haEntityId -> sensor (or a
// function for tests that need call-counting/throwing/pending behaviour).
function fakePresenceSensor(byEntityId) {
  const calls = [];
  const fn = async (haEntityId) => {
    calls.push(haEntityId);
    const entry = byEntityId[haEntityId];
    if (typeof entry === "function") return entry();
    return entry === undefined ? null : entry;
  };
  fn.calls = calls;
  return fn;
}

function fakePush() {
  const pushed = [];
  const fn = (room, payload) => pushed.push({ room, payload });
  fn.pushed = pushed;
  return fn;
}

function makePresence({ listCameras, presenceSensor, push, now, mapTtlMs } = {}) {
  return new CameraPresence({
    listCameras: listCameras || (() => twoRoomCameras()),
    presenceSensor: presenceSensor || fakePresenceSensor({}),
    push: push || fakePush(),
    now,
    mapTtlMs,
  });
}

function stateChanged(entityId, { old = null, next } = {}) {
  return {
    entity_id: entityId,
    old_state: old === null ? null : { state: old },
    new_state: next === undefined ? null : { state: next },
  };
}

test("1: off->on of the person sensor pushes exactly one seen-now event to its room", async () => {
  const presenceSensor = fakePresenceSensor({
    "camera.jp1_sd_stream": { entityId: "binary_sensor.jp1_person", kind: "person" },
  });
  const push = fakePush();
  const presence = makePresence({ presenceSensor, push, now: () => 1000 });

  await presence.handleStateChanged(stateChanged("binary_sensor.jp1_person", { old: "off", next: "on" }));

  assert.equal(push.pushed.length, 1);
  assert.deepEqual(push.pushed[0], { room: JP, payload: { cameraId: "jp-1", kind: "person", ageMs: 0 } });
});

test("2: on->off, on->on (attribute-only) and a non-binary_sensor entity all push nothing", async () => {
  const presenceSensor = fakePresenceSensor({
    "camera.jp1_sd_stream": { entityId: "binary_sensor.jp1_person", kind: "person" },
  });
  const push = fakePush();
  const presence = makePresence({ presenceSensor, push, now: () => 1000 });

  await presence.handleStateChanged(stateChanged("binary_sensor.jp1_person", { old: "on", next: "off" }));
  assert.equal(push.pushed.length, 0, "the falling edge carries nothing worth sending");

  await presence.handleStateChanged(stateChanged("binary_sensor.jp1_person", { old: "on", next: "on" }));
  assert.equal(push.pushed.length, 0, "an attribute-only change while already on must not re-push");

  await presence.handleStateChanged(stateChanged("sensor.jp1_temperature", { old: "20", next: "21" }));
  assert.equal(push.pushed.length, 0);
  assert.equal(presenceSensor.calls.length, 0, "a non-binary_sensor entity must never reach presenceSensor");
});

test("3: an unrelated binary_sensor pushes nothing, and a burst of unrelated events builds the map only once", async () => {
  const presenceSensor = fakePresenceSensor({
    "camera.jp1_sd_stream": { entityId: "binary_sensor.jp1_person", kind: "person" },
  });
  const push = fakePush();
  const presence = makePresence({ presenceSensor, push, now: () => 1000 });

  for (let i = 0; i < 20; i += 1) {
    await presence.handleStateChanged(stateChanged("binary_sensor.jp1_door", { old: "off", next: "on" }));
  }

  assert.equal(push.pushed.length, 0);
  // One rebuild walks every camera once (two cameras in the fixture), no
  // matter how many unrelated events triggered it.
  assert.equal(presenceSensor.calls.length, 2, "20 unrelated events within the TTL must only rebuild the map once");
});

test("4: the map is rebuilt after MAP_TTL_MS elapses", async () => {
  const presenceSensor = fakePresenceSensor({
    "camera.jp1_sd_stream": { entityId: "binary_sensor.jp1_person", kind: "person" },
  });
  let now = 0;
  const presence = makePresence({ presenceSensor, now: () => now });

  await presence.handleStateChanged(stateChanged("binary_sensor.jp1_door", { old: "off", next: "on" }));
  assert.equal(presenceSensor.calls.length, 2);

  now += MAP_TTL_MS - 1;
  await presence.handleStateChanged(stateChanged("binary_sensor.jp1_door", { old: "off", next: "on" }));
  assert.equal(presenceSensor.calls.length, 2, "still within the ttl, no rebuild");

  now += 2;
  await presence.handleStateChanged(stateChanged("binary_sensor.jp1_door", { old: "off", next: "on" }));
  assert.equal(presenceSensor.calls.length, 4, "past the ttl, the map is rebuilt");
});

test("5: a disabled camera or a mediamtx-sourced camera is never looked up", async () => {
  const listCameras = () => [
    { room: JP, camera: { id: "jp-1", enabled: false, source: "homeassistant", haEntityId: "camera.jp1_sd_stream" } },
    { room: GH, camera: { id: "gh-1", enabled: true, source: "mediamtx", haEntityId: "camera.gh1_sd_stream" } },
  ];
  const presenceSensor = fakePresenceSensor({});
  const presence = makePresence({ listCameras, presenceSensor, now: () => 1000 });

  await presence.handleStateChanged(stateChanged("binary_sensor.jp1_person", { old: "off", next: "on" }));

  assert.equal(presenceSensor.calls.length, 0, "neither a disabled camera nor a non-homeassistant one should be looked up");
});

test("6: the same haEntityId in two rooms pushes to both rooms from one sensor change", async () => {
  const listCameras = () => [
    { room: JP, camera: { id: "jp-1", enabled: true, source: "homeassistant", haEntityId: "camera.shared" } },
    { room: GH, camera: { id: "gh-1", enabled: true, source: "homeassistant", haEntityId: "camera.shared" } },
  ];
  const presenceSensor = fakePresenceSensor({
    "camera.shared": { entityId: "binary_sensor.shared_person", kind: "person" },
  });
  const push = fakePush();
  const presence = makePresence({ listCameras, presenceSensor, push, now: () => 1000 });

  await presence.handleStateChanged(stateChanged("binary_sensor.shared_person", { old: "off", next: "on" }));

  assert.equal(push.pushed.length, 2);
  const rooms = push.pushed.map((p) => p.room.id).sort();
  assert.deepEqual(rooms, ["gh", "jp"]);
  assert.ok(push.pushed.every((p) => p.payload.cameraId === (p.room.id === "jp" ? "jp-1" : "gh-1")));
});

test("7: a presenceSensor that throws for one camera still maps the others, and leaves the map stale", async () => {
  const presenceSensor = fakePresenceSensor({
    "camera.jp1_sd_stream": () => {
      throw new Error("Home Assistant mid-reconnect");
    },
    "camera.gh1_sd_stream": { entityId: "binary_sensor.gh1_person", kind: "person" },
  });
  const push = fakePush();
  const presence = makePresence({ presenceSensor, push, now: () => 1000 });

  await presence.handleStateChanged(stateChanged("binary_sensor.gh1_person", { old: "off", next: "on" }));
  assert.equal(push.pushed.length, 1, "the camera whose lookup succeeded must still be mapped");
  assert.equal(push.pushed[0].room.id, "gh");
  assert.equal(presenceSensor.calls.length, 2);

  // The map is marked stale by the earlier failure, so the very next event
  // rebuilds rather than waiting out the full ttl.
  await presence.handleStateChanged(stateChanged("binary_sensor.gh1_person", { old: "off", next: "on" }));
  assert.equal(presenceSensor.calls.length, 4, "a map left stale by a failed lookup must rebuild on the next event");
});

test("8: concurrent events during an in-flight rebuild share one rebuild", async () => {
  let resolveSensor;
  const pending = new Promise((resolve) => {
    resolveSensor = resolve;
  });
  const presenceSensor = fakePresenceSensor({
    "camera.jp1_sd_stream": () => pending,
    "camera.gh1_sd_stream": () => pending,
  });
  const push = fakePush();
  const presence = makePresence({ presenceSensor, push, now: () => 1000 });

  const first = presence.handleStateChanged(stateChanged("binary_sensor.jp1_person", { old: "off", next: "on" }));
  const second = presence.handleStateChanged(stateChanged("binary_sensor.jp1_person", { old: "off", next: "on" }));

  resolveSensor({ entityId: "binary_sensor.jp1_person", kind: "person" });
  await Promise.all([first, second]);

  assert.equal(presenceSensor.calls.length, 2, "two cameras, one rebuild - not two");
});

test("9: snapshot(room) returns only that room's entries with ageMs, excluding stale ones", async () => {
  const presenceSensor = fakePresenceSensor({
    "camera.jp1_sd_stream": { entityId: "binary_sensor.jp1_person", kind: "person" },
    "camera.gh1_sd_stream": { entityId: "binary_sensor.gh1_person", kind: "person" },
  });
  let now = 1000;
  const presence = makePresence({ presenceSensor, now: () => now });

  await presence.handleStateChanged(stateChanged("binary_sensor.jp1_person", { old: "off", next: "on" }));
  await presence.handleStateChanged(stateChanged("binary_sensor.gh1_person", { old: "off", next: "on" }));

  now += 5000;
  let snap = presence.snapshot(JP);
  assert.deepEqual(snap, [{ cameraId: "jp-1", kind: "person", ageMs: 5000 }]);

  now += SNAPSHOT_WINDOW_MS; // the jp sighting is now older than the window
  snap = presence.snapshot(JP);
  assert.deepEqual(snap, [], "an entry older than SNAPSHOT_WINDOW_MS must be excluded");

  const ghSnap = presence.snapshot(GH);
  assert.deepEqual(ghSnap, [], "gh's own sighting is also past the window by now");
});

test("10: handleStateChanged never rejects, even when push throws or the event is malformed", async () => {
  const presenceSensor = fakePresenceSensor({
    "camera.jp1_sd_stream": { entityId: "binary_sensor.jp1_person", kind: "person" },
  });
  const throwingPush = () => {
    throw new Error("renderer channel closed");
  };
  const presence = makePresence({ presenceSensor, push: throwingPush, now: () => 1000 });

  await assert.doesNotReject(() => presence.handleStateChanged(stateChanged("binary_sensor.jp1_person", { old: "off", next: "on" })));
  await assert.doesNotReject(() => presence.handleStateChanged(null));
  await assert.doesNotReject(() => presence.handleStateChanged({}));
  await assert.doesNotReject(() => presence.handleStateChanged({ entity_id: "binary_sensor.jp1_person" })); // missing new_state
  await assert.doesNotReject(() => presence.handleStateChanged({ entity_id: "binary_sensor.jp1_person", new_state: {} })); // no .state
});
