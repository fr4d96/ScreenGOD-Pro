// Pins the two ways HomeAssistantClient recovers from a connection that has
// gone away: requests in flight fail at once instead of waiting out their
// timeout, and a socket that died silently (a sleep, a network drop - no
// 'close' ever raised) is found by the ping/pong heartbeat and terminated so
// the reconnect runs. Both were found live: a camera settings panel stuck on
// "Loading", and a person badge that never appeared after the Mac woke up.

const test = require("node:test");
const assert = require("node:assert/strict");

const HomeAssistantClient = require("./homeAssistantClient.js");

const HEARTBEAT_MS = 20 * 1000;

function clientWithFakeSocket() {
  const client = new HomeAssistantClient({ host: "ha.test", port: 1, token: "t" });
  const sent = [];
  const socket = {
    readyState: 1, // WebSocket.OPEN
    send: (raw) => sent.push(JSON.parse(raw)),
    terminations: 0,
    terminate() {
      this.terminations += 1;
    },
  };
  client.ws = socket;
  return { client, socket, sent };
}

test("a ping answered by a pong keeps the connection", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { client, socket, sent } = clientWithFakeSocket();

  client.startHeartbeat();
  t.mock.timers.tick(HEARTBEAT_MS);
  const ping = sent.find((m) => m.type === "ping");
  assert.ok(ping, "a ping was sent");

  client.handleMessage(JSON.stringify({ id: ping.id, type: "pong" }));
  t.mock.timers.tick(HEARTBEAT_MS);

  assert.equal(socket.terminations, 0);
  assert.equal(sent.filter((m) => m.type === "ping").length, 2);
  client.stopHeartbeat();
});

test("a ping still unanswered at the next beat terminates the dead socket", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { client, socket } = clientWithFakeSocket();

  client.startHeartbeat();
  t.mock.timers.tick(HEARTBEAT_MS);
  assert.equal(socket.terminations, 0, "the first beat only sends a ping");
  t.mock.timers.tick(HEARTBEAT_MS);
  assert.equal(socket.terminations, 1);
  client.stopHeartbeat();
});

test("stopHeartbeat stops the beats", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { client, socket, sent } = clientWithFakeSocket();

  client.startHeartbeat();
  client.stopHeartbeat();
  t.mock.timers.tick(HEARTBEAT_MS * 3);

  assert.equal(sent.length, 0);
  assert.equal(socket.terminations, 0);
});

test("auth_ok starts the heartbeat", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { client, sent } = clientWithFakeSocket();

  client.handleMessage(JSON.stringify({ type: "auth_ok" }));
  t.mock.timers.tick(HEARTBEAT_MS);

  assert.ok(sent.some((m) => m.type === "ping"));
  client.stopHeartbeat();
});

test("rejectPending fails every waiting request at once and clears them", async () => {
  const { client } = clientWithFakeSocket();
  const waiting = [1, 2].map(
    (id) => new Promise((resolve, reject) => client.pendingRequests.set(id, { resolve, reject }))
  );

  client.rejectPending(new Error("dropped"));

  for (const request of waiting) await assert.rejects(request, /dropped/);
  assert.equal(client.pendingRequests.size, 0);
});
