// Pins where AI Assist gets its key now that the Settings tab can set it:
// the plugged-in source wins over .env, a change applies to the very next
// question, and the Test button checks a draft without caching anything.
// fetch is replaced for every test - nothing here reaches Base44.
const test = require("node:test");
const assert = require("node:assert/strict");

const agent = require("./agentHandlers.js");

function fakeBase44(t, { status = 200 } = {}) {
  const calls = [];
  const original = global.fetch;
  global.fetch = async (url, init) => {
    calls.push({ url, auth: init.headers.Authorization, body: JSON.parse(init.body) });
    if (status !== 200) return { ok: false, status, text: async () => "" };
    return {
      ok: true,
      status: 200,
      json: async () => (url.endsWith("/messages") ? { content: "an answer" } : { id: `conv-${calls.length}` }),
    };
  };
  t.after(() => {
    global.fetch = original;
    agent.setConfigSource(null);
    agent.resetConversations();
  });
  return calls;
}

const room = { id: "gh" };

test("the plugged-in source's key is the one sent", async (t) => {
  const calls = fakeBase44(t);
  agent.setConfigSource(() => ({ apiKey: "from-settings" }));
  const result = await agent.ask(room, "where is the spare key?");
  assert.deepEqual(result, { ok: true, reply: "an answer" });
  assert.ok(calls.every((c) => c.auth === "Bearer from-settings"));
});

test("a key changed in settings applies to the next question, on a fresh conversation", async (t) => {
  const calls = fakeBase44(t);
  let key = "old";
  agent.setConfigSource(() => ({ apiKey: key }));
  await agent.ask(room, "first");

  key = "new";
  agent.resetConversations();
  await agent.ask(room, "second");

  const creates = calls.filter((c) => c.url.endsWith("/agents/conversations"));
  assert.equal(creates.length, 2, "a new conversation for the new key");
  assert.equal(calls.at(-1).auth, "Bearer new");
});

test("no key means AI Assist is off, without calling Base44", async (t) => {
  const calls = fakeBase44(t);
  agent.setConfigSource(() => ({ apiKey: null }));
  assert.equal(agent.isConfigured(), false);
  assert.equal((await agent.ask(room, "hello")).ok, false);
  assert.equal(calls.length, 0);
});

test("blank agent fields fall back to the defaults", async (t) => {
  const calls = fakeBase44(t);
  agent.setConfigSource(() => ({ apiKey: "k", baseUrl: "", agentId: "  ", agentName: null }));
  await agent.ask(room, "hi");
  assert.match(calls[0].url, /^https:\/\/app\.base44\.com\/api\/apps\/6a793c28b7a7b781fe3165a7\//);
  assert.equal(calls[0].body.agent_name, "your_agent");
});

test("testConnection uses the draft, not the running settings, and caches nothing", async (t) => {
  const calls = fakeBase44(t);
  agent.setConfigSource(() => ({ apiKey: "running" }));
  const result = await agent.testConnection({ apiKey: "draft", agentId: "staging1" });
  assert.deepEqual(result, { success: true });
  assert.equal(calls[0].auth, "Bearer draft");
  assert.match(calls[0].url, /\/api\/apps\/staging1\//);
  assert.equal(calls[0].body.metadata.source, "screengod-settings-test");

  // The next real question still opens its own conversation with the running key.
  await agent.ask(room, "real");
  assert.equal(calls.filter((c) => c.url.endsWith("/agents/conversations")).length, 2);
  assert.equal(calls.at(-1).auth, "Bearer running");
});

test("testConnection explains a rejected key and an unknown agent", async (t) => {
  fakeBase44(t, { status: 403 });
  assert.match((await agent.testConnection({ apiKey: "bad" })).error, /rejected the API key/);
  global.fetch = async () => ({ ok: false, status: 404, text: async () => "" });
  assert.match((await agent.testConnection({ apiKey: "k" })).error, /does not know that agent/);
});

test("testConnection with no key says so without calling Base44", async (t) => {
  const calls = fakeBase44(t);
  const result = await agent.testConnection({ apiKey: "" });
  assert.equal(result.success, false);
  assert.equal(calls.length, 0);
});
