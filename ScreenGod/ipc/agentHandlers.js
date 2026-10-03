// The Base44 Superagent assistant: staff questions about the rooms and the
// equipment, answered from our approved SOPs.
//
// WHY THIS LIVES IN THE SERVER PROCESS. The API key is a bearer credential -
// anyone holding it can spend our Base44 quota - and the console pages are
// SERVED, over HTTP, to whatever browser a Game Master happens to open them
// in. Anything the renderer can reach, devtools can read and a curious member
// of staff can copy. So the renderer never sees the key, never sees the URL,
// and never talks to Base44: it sends a question down the WebSocket and gets
// a string back. This file is the only place in the repo that knows the
// credential exists.
//
// Follows ipc/lightHandlers.js: plain exported functions taking the room as a
// parameter, so server/localServer.js runs exactly this logic rather than
// reimplementing it.

// The agent is identified separately from the host so the two can be changed
// independently, and so a base URL pasted from the Base44 dashboard - which
// already has the agent path on the end of it - cannot be joined onto a second
// copy of that same path. Both are overridable from .env for a staging agent;
// neither is a secret.
const DEFAULT_BASE_URL = "https://app.base44.com";
const DEFAULT_AGENT_ID = "6a793c28b7a7b781fe3165a7";

// The name the API knows the agent by, which is NOT the name the Base44
// dashboard shows. "Thrillzone Support" and "TZ Employee Support" are both
// refused as "Agent not found"; the Superagent's own conversations are tagged
// this, and it is the only value the create call below accepts.
const DEFAULT_AGENT_NAME = "your_agent";

// Replies are slow: the agent reads our SOPs before it answers, and several
// seconds is normal. Sixty is the point past which the operator has given up
// and gone to find a laminated sheet instead, so there is nothing to be gained
// by holding the socket open any longer.
const MESSAGE_TIMEOUT_MS = 60_000;

// Creating a conversation is a bare round trip with no model work behind it,
// so it gets a much shorter leash. Without this a hung create would eat the
// operator's patience before the question was even asked.
const CREATE_TIMEOUT_MS = 15_000;

// roomId -> conversationId. One conversation per room, so the agent keeps the
// thread of what this Game Master has already asked about this room, and two
// rooms troubleshooting at once never read each other's questions.
//
// Deliberately in memory only. A conversation id outlives a restart on
// Base44's side, but a Game Master who restarts the server is nearly always
// doing it because something is wrong, and resuming a stale thread from a
// previous shift is the opposite of what they want.
const conversations = new Map();

// roomId -> in-flight creation promise. Two questions fired off before the
// first conversation exists would otherwise create two conversations and keep
// the second, quietly orphaning the first question's context.
const creating = new Map();

// Where the settings come from. main.js plugs in the Settings tab's store
// (settings/appSettingsStore.js getAgent(), which falls back to .env itself);
// without one - the tests, or a server started bare - the .env lines are read
// directly, as they always were.
let configSource = null;

function setConfigSource(source) {
  configSource = typeof source === "function" ? source : null;
}

function envConfig() {
  return {
    apiKey: process.env.BASE44_AGENT_API_KEY,
    baseUrl: process.env.BASE44_AGENT_BASE_URL,
    agentId: process.env.BASE44_AGENT_ID,
    agentName: process.env.BASE44_AGENT_NAME,
  };
}

// Read lazily rather than captured at require time. main.js locates and loads
// the .env itself, from a folder it has to search for, and this module can be
// required as part of that same startup - reading the variable at first use
// removes any question of which happened first. It also means a key saved in
// the Settings tab applies to the very next question, with no restart.
function config(overrides = null) {
  const raw = overrides || (configSource ? configSource() : envConfig());
  const pick = (value, fallback) => String(value || "").trim() || fallback;
  return {
    apiKey: pick(raw.apiKey, ""),
    baseUrl: pick(raw.baseUrl, DEFAULT_BASE_URL).replace(/\/+$/, ""),
    agentId: pick(raw.agentId, DEFAULT_AGENT_ID),
    agentName: pick(raw.agentName, DEFAULT_AGENT_NAME),
  };
}

// After the key or agent changes. A cached conversation belongs to the old
// agent, and the old token may not be able to read it.
function resetConversations() {
  conversations.clear();
  creating.clear();
}

// The console asks this before it offers the button. A missing key is a
// perfectly ordinary state - most installs will not have one - so it is
// reported, not thrown: the button greys out and the rest of the console is
// none the wiser.
function isConfigured() {
  return Boolean(config().apiKey);
}

// One place builds a request, so the key cannot be forgotten on a path added
// later. The key is a Base44 personal access token, and Base44 accepts those
// ONLY as a Bearer token: sent as an `api_key` header it is not rejected but
// ignored, and the reply is the same "This app is private" 403 an anonymous
// request gets - which reads like a wrong key when the key is fine.
async function call(pathname, body, timeoutMs, cfg = config()) {
  const { apiKey, baseUrl } = cfg;
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    // The body is read but NOT passed on. An upstream error page can echo the
    // request back, headers and all, and that would put the key in a toast on
    // a console screen - the one place this whole design exists to keep it out
    // of. The status is enough to tell 401 from 500 in the log.
    await response.text().catch(() => "");
    const error = new Error(`Base44 replied ${response.status}.`);
    error.status = response.status;
    throw error;
  }

  return response.json();
}

// Lazily, on the room's first question. A room whose console is open all shift
// and never asked anything costs nothing.
async function ensureConversation(roomId) {
  const existing = conversations.get(roomId);
  if (existing) return existing;

  const inFlight = creating.get(roomId);
  if (inFlight) return inFlight;

  // Created through the APP's agent route, not the Superagent route the
  // messages go to. The Superagent route's create is get-or-create per token:
  // it hands back the same conversation every time, whatever the body says, so
  // every room would share one thread. The app route makes a new one per call,
  // and the Superagent route answers on it all the same.
  const { agentId, agentName } = config();
  const attempt = call(
    `/api/apps/${agentId}/agents/conversations`,
    { agent_name: agentName, metadata: { source: "screengod", room: roomId } },
    CREATE_TIMEOUT_MS
  )
    .then((created) => {
      const id = created && (created.id || created.conversation_id);
      if (!id) throw new Error("Base44 did not return a conversation id.");
      conversations.set(roomId, id);
      return id;
    })
    .finally(() => creating.delete(roomId));

  creating.set(roomId, attempt);
  return attempt;
}

// The reply's field name is not something we control, and an agent platform
// renaming it in a minor release would turn every answer into a blank bubble
// that looks like our bug. So several plausible shapes are accepted, and the
// one thing that is never done is showing the operator an empty message.
function extractReply(payload) {
  if (typeof payload === "string") return payload;
  if (!payload || typeof payload !== "object") return "";

  const direct = payload.content || payload.message || payload.reply || payload.text || payload.response;
  if (typeof direct === "string" && direct.trim()) return direct;
  if (direct && typeof direct === "object") return extractReply(direct);

  // Some shapes hand back the whole thread and leave it to the caller to take
  // the last turn off the end.
  const list = Array.isArray(payload) ? payload : payload.messages;
  if (Array.isArray(list) && list.length) return extractReply(list[list.length - 1]);

  return "";
}

async function sendMessage(roomId, text) {
  const question = typeof text === "string" ? text.trim() : "";
  if (!question) throw new Error("Ask a question first.");

  const { agentId } = config();
  const conversationId = await ensureConversation(roomId);
  const payload = await call(
    `/api/agents/${agentId}/conversations/${conversationId}/messages`,
    { content: question },
    MESSAGE_TIMEOUT_MS
  );

  const reply = extractReply(payload);
  if (!reply) throw new Error("The assistant sent an empty reply.");
  return reply;
}

// What the console actually calls. Failures come back as a value rather than a
// rejection, because every one of them has a sentence a Game Master mid-game
// can act on, and a rejected promise would arrive as whatever the shim chose
// to call it.
async function ask(room, text) {
  if (!isConfigured()) {
    return { ok: false, error: "API key not configured." };
  }

  try {
    const reply = await sendMessage(room.id, text);
    return { ok: true, reply };
  } catch (err) {
    // A conversation that has gone bad on Base44's side - deleted, expired,
    // rejected - would otherwise fail identically forever, because the broken
    // id is cached. Dropping it means the next question starts a fresh thread
    // rather than retrying into the same wall.
    if (err && (err.status === 404 || err.status === 410)) {
      conversations.delete(room.id);
    }

    if (err && err.name === "TimeoutError") {
      return { ok: false, error: "The assistant took too long to answer. Try again." };
    }
    // 403 belongs here too: it is what Base44 sends when the token is missing
    // from the request or does not reach this app.
    if (err && (err.status === 401 || err.status === 403)) {
      return { ok: false, error: "Base44 rejected the API key. Check it in Admin > Settings." };
    }
    if (err && err.status === 429) {
      return { ok: false, error: "Too many questions at once. Wait a moment and try again." };
    }
    if (err && err.status >= 500) {
      return { ok: false, error: "The assistant is having trouble. Try again shortly." };
    }
    if (err && typeof err.status === "number") {
      return { ok: false, error: err.message };
    }
    // Everything left is the network: no route to Base44, DNS, TLS. The venue
    // loses its connection often enough that this deserves plain words.
    return { ok: false, error: "Could not reach the assistant. Check the internet connection." };
  }
}

// The Settings tab's Test button. Creates one conversation with the draft
// details - the cheapest call that proves the key reaches this agent, with no
// model work behind it - tagged so it is recognisable in the Base44 dashboard.
// Nothing is cached: the next real question still starts its own thread.
async function testConnection(draft) {
  const cfg = config(draft);
  if (!cfg.apiKey) return { success: false, error: "No API key - paste one from the Base44 dashboard." };
  try {
    const created = await call(
      `/api/apps/${cfg.agentId}/agents/conversations`,
      { agent_name: cfg.agentName, metadata: { source: "screengod-settings-test" } },
      CREATE_TIMEOUT_MS,
      cfg
    );
    if (!created || !(created.id || created.conversation_id)) {
      return { success: false, error: "Base44 answered, but did not open a conversation." };
    }
    return { success: true };
  } catch (err) {
    if (err && (err.status === 401 || err.status === 403)) {
      return { success: false, error: "Base44 rejected the API key." };
    }
    if (err && err.status === 404) {
      return { success: false, error: "Base44 does not know that agent ID or agent name." };
    }
    if (err && err.name === "TimeoutError") {
      return { success: false, error: "Base44 did not answer within 15 s." };
    }
    if (err && typeof err.status === "number") return { success: false, error: err.message };
    return { success: false, error: "Could not reach Base44. Check the internet connection." };
  }
}

// The dispatcher in server/localServer.js hands every handler the resolved
// room as its first argument. The room id is taken from THAT and not from
// anything the client sent, so a console cannot read another room's
// conversation by asking nicely - the same reason the room is resolved
// server-side for every other channel.
const invokeHandlers = {
  "agent-configured": async () => ({ configured: isConfigured() }),
  "agent-ask": async (room, _roomId, text) => ask(room, text),
};

module.exports = {
  setConfigSource,
  resetConversations,
  testConnection,
  isConfigured,
  ensureConversation,
  sendMessage,
  ask,
  invokeHandlers,
};
