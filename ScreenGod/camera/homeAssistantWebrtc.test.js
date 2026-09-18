// camera/homeAssistantWebrtc.js drives Home Assistant's WebRTC signalling
// over a raw WebSocket. These tests never touch the network: options.createSocket
// is the injection seam, and FakeSocket below lets a test feed the exact
// measured frame sequence by hand (see the module header for the protocol).

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

const { HomeAssistantWebrtcSessions } = require("./homeAssistantWebrtc.js");

class FakeSocket extends EventEmitter {
  constructor(url) {
    super();
    this.url = url;
    this.sent = [];
    this.closeCalls = 0;
  }
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.closeCalls += 1;
  }
}

function makeManager(config = {}) {
  const sockets = [];
  const manager = new HomeAssistantWebrtcSessions({
    host: "ha.local",
    port: 8123,
    token: "super-secret-token",
    ...config,
  });
  const createSocket = (url) => {
    const socket = new FakeSocket(url);
    sockets.push(socket);
    return socket;
  };
  return { manager, sockets, createSocket };
}

// Drives auth_required -> auth_ok on a socket and returns once the module has
// sent its camera/webrtc/offer (frame index 1, after the auth frame).
function driveAuth(socket) {
  socket.emit("message", JSON.stringify({ type: "auth_required" }));
  assert.deepEqual(socket.sent[0], { type: "auth", access_token: "super-secret-token" });
  socket.emit("message", JSON.stringify({ type: "auth_ok" }));
}

test("happy path: auth, result, session, answer, candidates resolves with all of it", async () => {
  const { manager, sockets, createSocket } = makeManager();
  const promise = manager.startSession("camera.front_door", "v=0 offer", {
    createSocket,
    candidateWindowMs: 10,
  });
  const socket = sockets[0];

  driveAuth(socket);
  assert.deepEqual(socket.sent[1], {
    id: 1,
    type: "camera/webrtc/offer",
    entity_id: "camera.front_door",
    offer: "v=0 offer",
  });

  socket.emit("message", JSON.stringify({ id: 1, type: "result", success: true, result: null }));
  socket.emit(
    "message",
    JSON.stringify({ id: 1, type: "event", event: { type: "session", session_id: "SESS1" } })
  );
  socket.emit(
    "message",
    JSON.stringify({ id: 1, type: "event", event: { type: "answer", answer: "v=0 answer" } })
  );
  socket.emit(
    "message",
    JSON.stringify({
      id: 1,
      type: "event",
      event: { type: "candidate", candidate: { candidate: "candidate:1 host", sdpMLineIndex: 0 } },
    })
  );
  socket.emit(
    "message",
    JSON.stringify({
      id: 1,
      type: "event",
      event: { type: "candidate", candidate: { candidate: "candidate:2 srflx", sdpMLineIndex: 0 } },
    })
  );

  const result = await promise;
  assert.equal(result.sessionId, "SESS1");
  assert.equal(result.answerSdp, "v=0 answer");
  assert.equal(result.candidates.length, 2);
  assert.equal(result.candidates[0].candidate, "candidate:1 host");
  assert.equal(result.candidates[1].candidate, "candidate:2 srflx");
});

test("resolves with zero candidates rather than hanging past the settle window", async () => {
  const { manager, sockets, createSocket } = makeManager();
  const promise = manager.startSession("camera.front_door", "v=0 offer", {
    createSocket,
    candidateWindowMs: 10,
  });
  const socket = sockets[0];

  driveAuth(socket);
  socket.emit("message", JSON.stringify({ id: 1, type: "result", success: true, result: null }));
  socket.emit(
    "message",
    JSON.stringify({ id: 1, type: "event", event: { type: "session", session_id: "SESS2" } })
  );
  socket.emit(
    "message",
    JSON.stringify({ id: 1, type: "event", event: { type: "answer", answer: "v=0 answer" } })
  );

  const result = await promise;
  assert.equal(result.sessionId, "SESS2");
  assert.deepEqual(result.candidates, []);
});

test("an error event rejects with its message", async () => {
  const { manager, sockets, createSocket } = makeManager();
  const promise = manager.startSession("camera.front_door", "v=0 offer", { createSocket });
  const socket = sockets[0];

  driveAuth(socket);
  socket.emit(
    "message",
    JSON.stringify({ id: 1, type: "event", event: { type: "error", code: "x", message: "camera busy" } })
  );

  await assert.rejects(promise, /camera busy/);
});

test("auth_invalid rejects, and the message does not contain the token", async () => {
  const { manager, sockets, createSocket } = makeManager();
  const promise = manager.startSession("camera.front_door", "v=0 offer", { createSocket });
  const socket = sockets[0];

  socket.emit("message", JSON.stringify({ type: "auth_required" }));
  socket.emit("message", JSON.stringify({ type: "auth_invalid", message: "Invalid access token" }));

  await assert.rejects(promise, (err) => {
    assert.match(err.message, /Invalid access token/);
    assert.doesNotMatch(err.message, /super-secret-token/);
    return true;
  });
});

test("closeSession closes the socket and removes it from listSessions(); twice does not throw", async () => {
  const { manager, sockets, createSocket } = makeManager();
  const promise = manager.startSession("camera.front_door", "v=0 offer", {
    createSocket,
    candidateWindowMs: 10,
  });
  const socket = sockets[0];
  driveAuth(socket);
  socket.emit("message", JSON.stringify({ id: 1, type: "result", success: true, result: null }));
  socket.emit(
    "message",
    JSON.stringify({ id: 1, type: "event", event: { type: "session", session_id: "SESS3" } })
  );
  socket.emit(
    "message",
    JSON.stringify({ id: 1, type: "event", event: { type: "answer", answer: "v=0 answer" } })
  );
  const { sessionId } = await promise;

  assert.equal(manager.listSessions().length, 1);
  assert.doesNotThrow(() => manager.closeSession(sessionId));
  assert.equal(socket.closeCalls, 1);
  assert.deepEqual(manager.listSessions(), []);
  assert.doesNotThrow(() => manager.closeSession(sessionId));
  assert.equal(socket.closeCalls, 1); // second close() is a no-op, not a second real close
});

test("closeAll closes multiple sessions", async () => {
  const { manager, sockets, createSocket } = makeManager();

  const p1 = manager.startSession("camera.front_door", "v=0 offer", { createSocket, candidateWindowMs: 10 });
  const s1 = sockets[0];
  driveAuth(s1);
  s1.emit("message", JSON.stringify({ id: 1, type: "result", success: true, result: null }));
  s1.emit("message", JSON.stringify({ id: 1, type: "event", event: { type: "session", session_id: "A" } }));
  s1.emit("message", JSON.stringify({ id: 1, type: "event", event: { type: "answer", answer: "v=0 a" } }));
  await p1;

  const p2 = manager.startSession("camera.back_yard", "v=0 offer", { createSocket, candidateWindowMs: 10 });
  const s2 = sockets[1];
  driveAuth(s2);
  s2.emit("message", JSON.stringify({ id: 1, type: "result", success: true, result: null }));
  s2.emit("message", JSON.stringify({ id: 1, type: "event", event: { type: "session", session_id: "B" } }));
  s2.emit("message", JSON.stringify({ id: 1, type: "event", event: { type: "answer", answer: "v=0 b" } }));
  await p2;

  assert.equal(manager.listSessions().length, 2);
  manager.closeAll();
  assert.deepEqual(manager.listSessions(), []);
  assert.equal(s1.closeCalls, 1);
  assert.equal(s2.closeCalls, 1);
});

test("an unexpected socket close while live removes the session and fires onSessionLost", async () => {
  const { manager, sockets, createSocket } = makeManager();
  const lost = [];
  const promise = manager.startSession("camera.front_door", "v=0 offer", {
    createSocket,
    candidateWindowMs: 10,
    onSessionLost: (sessionId) => lost.push(sessionId),
  });
  const socket = sockets[0];
  driveAuth(socket);
  socket.emit("message", JSON.stringify({ id: 1, type: "result", success: true, result: null }));
  socket.emit(
    "message",
    JSON.stringify({ id: 1, type: "event", event: { type: "session", session_id: "SESS4" } })
  );
  socket.emit(
    "message",
    JSON.stringify({ id: 1, type: "event", event: { type: "answer", answer: "v=0 answer" } })
  );
  const { sessionId } = await promise;
  assert.equal(manager.listSessions().length, 1);

  socket.emit("close");

  assert.deepEqual(manager.listSessions(), []);
  assert.deepEqual(lost, [sessionId]);
});

test("an invalid entityId throws before any socket is created", async () => {
  const { manager } = makeManager();
  let createSocketCalls = 0;
  const createSocket = () => {
    createSocketCalls += 1;
    return new FakeSocket();
  };

  await assert.rejects(
    manager.startSession("not-a-camera-entity", "v=0 offer", { createSocket }),
    /Invalid Home Assistant camera entity id/
  );
  assert.equal(createSocketCalls, 0);
});
