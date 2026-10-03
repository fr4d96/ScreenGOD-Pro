// Pins the Settings tab's live reconnect: reconfigure() moves the client to
// new connection details without a restart and without leaving the old
// socket's close to schedule a second, duplicate connection; testConnection()
// checks details before they are saved.

const test = require("node:test");
const assert = require("node:assert/strict");
const { WebSocketServer } = require("ws");

const HomeAssistantClient = require("./homeAssistantClient.js");

// The smallest Home Assistant that the client can sign in to: auth_required,
// then auth_ok for the right token and auth_invalid for anything else.
function fakeHomeAssistant(goodToken) {
  return new Promise((resolve) => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    const sockets = new Set();
    wss.on("connection", (ws) => {
      sockets.add(ws);
      ws.on("close", () => sockets.delete(ws));
      ws.send(JSON.stringify({ type: "auth_required" }));
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw);
        if (msg.type === "auth") {
          ws.send(
            JSON.stringify(
              msg.access_token === goodToken
                ? { type: "auth_ok", ha_version: "2026.9.0" }
                : { type: "auth_invalid", message: "Invalid access token" }
            )
          );
        }
      });
    });
    wss.on("listening", () =>
      resolve({
        port: wss.address().port,
        sockets,
        close: () => new Promise((r) => { for (const s of sockets) s.terminate(); wss.close(r); }),
      })
    );
  });
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("testConnection signs in with a good token and reports the version", async () => {
  const ha = await fakeHomeAssistant("good");
  try {
    const result = await HomeAssistantClient.testConnection({ host: "127.0.0.1", port: ha.port, token: "good" });
    assert.deepEqual(result, { success: true, version: "2026.9.0" });
  } finally {
    await ha.close();
  }
});

test("testConnection reports a rejected token", async () => {
  const ha = await fakeHomeAssistant("good");
  try {
    const result = await HomeAssistantClient.testConnection({ host: "127.0.0.1", port: ha.port, token: "bad" });
    assert.equal(result.success, false);
    assert.match(result.error, /rejected the token/);
  } finally {
    await ha.close();
  }
});

test("testConnection reports an unreachable host without hanging", async () => {
  const ha = await fakeHomeAssistant("good");
  const port = ha.port;
  await ha.close();
  const result = await HomeAssistantClient.testConnection({ host: "127.0.0.1", port, token: "good" }, { timeoutMs: 3000 });
  assert.equal(result.success, false);
});

test("reconfigure moves to the new server and leaves exactly one socket open", async () => {
  const first = await fakeHomeAssistant("t1");
  const second = await fakeHomeAssistant("t2");
  const client = new HomeAssistantClient({ host: "127.0.0.1", port: first.port, token: "t1" });
  try {
    await client.connect();
    assert.equal(client.isAuthenticated, true);

    await client.reconfigure({ host: "127.0.0.1", port: second.port, token: "t2" });
    assert.equal(client.isAuthenticated, true);

    // Long enough for the old socket's close to arrive. Before the stale
    // socket guard, that close scheduled a reconnect alongside the new one.
    await wait(300);
    assert.equal(first.sockets.size, 0);
    assert.equal(second.sockets.size, 1);
    assert.equal(client.reconnectTimer ?? null, null);
  } finally {
    await client.disconnect();
    await first.close();
    await second.close();
  }
});

test("reconfigure with a wrong token rejects", async () => {
  const ha = await fakeHomeAssistant("good");
  const client = new HomeAssistantClient({ host: "127.0.0.1", port: ha.port, token: "good" });
  try {
    await client.connect();
    await assert.rejects(client.reconfigure({ host: "127.0.0.1", port: ha.port, token: "wrong" }));
    assert.equal(client.isAuthenticated, false);
  } finally {
    await client.disconnect();
    await ha.close();
  }
});
