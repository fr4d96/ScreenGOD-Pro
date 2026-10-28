const relayConfigStore = require("../relay/relayConfigStore.js");

const { KEEP_EXISTING_PASSWORD } = relayConfigStore;

// Phase R5 (RELAY_PLAN.md): the renderer-facing relay API.
//
// Follows ipc/cameraHandlers.js and ipc/clueHandlers.js: plain functions that
// TAKE THE SERVICE as a parameter rather than closing over a getter, so
// server/localServer.js calls exactly the same logic for web clients instead of
// duplicating it.
//
// WHY THIS IS HELD TO A HIGHER STANDARD THAN THE CAMERA EQUIVALENT
//
// A camera endpoint leaks video. A relay endpoint MOVES THINGS in a room with
// people locked in it. The same ACCESS_TOKEN gates both, but the consequence of
// getting this one wrong is physical, so:
//
//   * ORIGIN IS NEVER TAKEN FROM THE CLIENT. Every command records whether it
//     came from the server PC or from somewhere else on the network, and that
//     is computed from the socket's real remote address in localServer.js. Note
//     that the existing `local=1` query parameter is NOT usable for this - it
//     is a client-supplied flag, fine for deciding where venue audio plays,
//     useless as a security signal.
//   * THE SAFETY GATE IS NOT RE-IMPLEMENTED HERE. It lives in the config store
//     and the service consults it on every command. This layer must never grow
//     its own copy, because two gates disagree eventually and the one that is
//     wrong is the one nobody tested.
//   * NOTHING THAT COULD RECONSTRUCT A BOARD PASSWORD TRAVELS OUTWARD. The
//     store has no accessor for one, the service never returns one, and every
//     string that leaves here goes through safeMessage() first.
//
// ON "ACTOR"
//
// There is no per-user identity in ScreenGod - authentication is a single
// shared passphrase (server/auth.js), so the server genuinely cannot say WHO
// pressed a button. Rather than invent one, audit entries record what is
// actually known: the origin, the client's address and its role. `actor` stays
// null until real identities exist. An audit line that guessed at a name would
// be worse than one that admits it does not know.

const LOG_PREFIX = "[Relay]";

const MAX_MESSAGE_LENGTH = 300;

function safeMessage(value, fallback = null) {
  if (value === null || value === undefined) return fallback;
  const text = typeof value === "string" ? value : String(value.message || value);
  const scrubbed = text.replace(/\/\/[^/\s@]*:[^/\s@]*@/g, "//<redacted>@");
  return scrubbed.length > MAX_MESSAGE_LENGTH ? `${scrubbed.slice(0, MAX_MESSAGE_LENGTH)}...` : scrubbed;
}

function safeMessages(values, fallback) {
  if (!Array.isArray(values) || values.length === 0) return [fallback];
  return values.map((value) => safeMessage(value, fallback)).filter(Boolean);
}

function noService() {
  return { ok: false, error: "The relay service is not running." };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

function getRelayStatus(relayService, room) {
  if (!relayService) return { configured: false, enabled: false, channels: [], error: "The relay service is not running." };
  try {
    return relayService.getStatus(room);
  } catch (error) {
    console.error(`${LOG_PREFIX} Could not read relay status:`, error.message);
    return { configured: false, enabled: false, channels: [], error: safeMessage(error, "Could not read relay status.") };
  }
}

// Ask the board what its relays are actually doing, over the HTTP bridge.
//
// The ONLY read in this file that reaches hardware. Everything else here either
// reports what ScreenGod remembers sending or writes configuration.
//
// Never rejects: the panel calls this on a button press and needs a message it
// can show, not an exception. A board that is off, unplugged or rejecting the
// password all come back as { ok: false, error }.
//
// Safe to expose: the reply carries channel states, the raw mask and the input
// modes - no password, no Authorization header, no host credentials. The
// transport is written so a credential cannot reach an error string.
async function readRelayBoardState(relayService, room) {
  if (!relayService) return noService();
  try {
    return await relayService.readBoardState(room);
  } catch (error) {
    console.error(`${LOG_PREFIX} Could not read the board state:`, error.message);
    return { ok: false, error: safeMessage(error, "Could not read the board state.") };
  }
}

// The tail of the room's relay log, newest first, for the GM panel.
//
// Safe to expose: an audit entry carries the frame, the channel, the origin and
// the client address - never a password, which is only ever part of the
// handshake the transport writes. Asserted by a test.
function getRelayAudit(relayService, room, limit) {
  if (!relayService) return [];
  const count = Number.isFinite(Number(limit)) ? Math.min(Math.max(Number(limit), 1), 200) : 50;
  try {
    return relayService.readAudit(room, count);
  } catch (error) {
    console.error(`${LOG_PREFIX} Could not read the relay audit log:`, error.message);
    return [];
  }
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

// A saved board invalidates the room's cached driver: it holds the host, port
// and password captured when it was built.
//
// `boardNumber` is 1 (default) or 2, the optional second board; anything else
// is board 1, the same reading the store applies to a channel's `board`.
async function saveRelayBoard(relayService, room, board, boardNumber = 1) {
  if (!relayService) return noService();
  try {
    const store = relayService.storeFor(room);
    const result = store.setBoard(board || {}, boardNumber);
    await relayService.invalidate(room.id);
    if (!result.ok) return { ok: false, errors: safeMessages(result.errors, "Could not save the relay board.") };
    return { ok: true, board: result.board };
  } catch (error) {
    console.error(`${LOG_PREFIX} Could not save the relay board:`, error.message);
    return { ok: false, errors: [safeMessage(error, "Could not save the relay board.")] };
  }
}

// Add or update, decided by whether the id already exists - the same shape the
// camera settings form uses, so a UI does not need two calls.
async function saveRelayChannel(relayService, room, channel) {
  if (!relayService) return noService();
  try {
    const store = relayService.storeFor(room);
    const id = channel && channel.id ? String(channel.id).toLowerCase() : "";
    const existing = id ? store.getChannel(id) : null;
    const result = existing ? store.updateChannel(id, channel) : store.addChannel(channel || {});
    await relayService.invalidate(room.id);
    if (!result.ok) return { ok: false, errors: safeMessages(result.errors, "Could not save the channel.") };
    return { ok: true, channel: result.channel };
  } catch (error) {
    console.error(`${LOG_PREFIX} Could not save a relay channel:`, error.message);
    return { ok: false, errors: [safeMessage(error, "Could not save the channel.")] };
  }
}

async function deleteRelayChannel(relayService, room, id) {
  if (!relayService) return noService();
  try {
    const store = relayService.storeFor(room);
    const result = store.deleteChannel(String(id || ""));
    await relayService.invalidate(room.id);
    if (!result.ok) return { ok: false, errors: safeMessages(result.errors, "Could not delete the channel.") };
    return { ok: true };
  } catch (error) {
    console.error(`${LOG_PREFIX} Could not delete a relay channel:`, error.message);
    return { ok: false, errors: [safeMessage(error, "Could not delete the channel.")] };
  }
}

// Take the second board away. Only board 2 can be removed - board 1 is the
// room's board and is replaced, not deleted. The store refuses while any channel
// still uses board 2, and says which.
async function removeRelayBoard(relayService, room, boardNumber = 2) {
  if (!relayService) return noService();
  if (Number(boardNumber) !== 2) return { ok: false, errors: ["Only the second board can be removed."] };
  try {
    const store = relayService.storeFor(room);
    const result = store.removeBoard2();
    await relayService.invalidate(room.id);
    if (!result.ok) return { ok: false, errors: safeMessages(result.errors, "Could not remove the second board.") };
    return { ok: true };
  } catch (error) {
    console.error(`${LOG_PREFIX} Could not remove the second relay board:`, error.message);
    return { ok: false, errors: [safeMessage(error, "Could not remove the second board.")] };
  }
}

async function testRelayConnection(relayService, room, boardNumber = 1) {
  if (!relayService) return noService();
  try {
    return await relayService.testConnection(room, boardNumber);
  } catch (error) {
    return { ok: false, error: safeMessage(error, "Could not reach the relay board.") };
  }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

// What the relay screen does as it opens. Two things, both asked for by Fred:
//
//   1. Re-authenticate. Drops the room's cached driver so the next command
//      rebuilds it and re-reads the stored password. Nothing is deleted - this
//      is for a board that was power-cycled, or a password changed elsewhere.
//   2. Read the board. Asks what its relays are ACTUALLY doing and caches it,
//      so opening the screen shows the truth rather than a wall of question
//      marks.
//
// Until 2026-09-17 step 2 ASSERTED instead: it drove every held channel still
// reading "unknown" to its resting state, which meant opening a screen fired
// relays. Fred's ask, and the right one - opening a panel is a look, not an
// action, and a GM opening it mid-game could re-lock what a team had earned.
// Reading gives the same answer without touching anything.
//
// The { ok, applied, errors } shape is kept for the panel that renders it.
// `applied` is now always empty: nothing is applied any more.
async function prepareRelayScreen(relayService, room, context = {}) {
  if (!relayService) return noService();
  try {
    await relayService.invalidate(room.id);
    const read = await relayService.readBoardState(room);
    return {
      ok: read.ok === true,
      applied: [],
      observed: read.ok === true ? read : null,
      errors: read.ok === true ? [] : [safeMessage(read.error, "Could not read the board state.")],
    };
  } catch (error) {
    return { ok: false, applied: [], errors: [safeMessage(error, "Could not prepare the relay screen.")] };
  }
}

// `context` is built by the transport from what the SERVER knows about the
// connection. Never from arguments a client sent - see the note at the top.
async function setRelayChannel(relayService, room, channelId, state, context = {}) {
  if (!relayService) return noService();
  const wanted = state === "on" ? "on" : state === "off" ? "off" : null;
  if (!wanted) return { ok: false, error: 'Relay state must be "on" or "off".' };
  try {
    const result = await relayService.setOutput(room, String(channelId || ""), wanted, sanitiseContext(context));
    return result.ok ? result : { ok: false, error: safeMessage(result.error, "The relay command failed.") };
  } catch (error) {
    return { ok: false, error: safeMessage(error, "The relay command failed.") };
  }
}

// Whatever the transport hands us, only these fields reach the audit log, and
// `origin` is coerced to one of two known values rather than trusted as text.
function sanitiseContext(context) {
  const origin = context.origin === "on-site" ? "on-site" : "remote";
  return {
    actor: context.actor || null,
    origin,
    client: context.client ? String(context.client).slice(0, 64) : null,
    role: context.role ? String(context.role).slice(0, 32) : null,
    reason: context.reason ? String(context.reason).slice(0, 200) : null,
  };
}

module.exports = {
  getRelayStatus,
  readRelayBoardState,
  prepareRelayScreen,
  getRelayAudit,
  saveRelayBoard,
  removeRelayBoard,
  saveRelayChannel,
  deleteRelayChannel,
  testRelayConnection,
  setRelayChannel,
  sanitiseContext,
  safeMessage,
  KEEP_EXISTING_PASSWORD,
};
