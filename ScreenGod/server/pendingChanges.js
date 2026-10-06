// Changes an operator has proposed and an admin has not yet approved.
//
// WHY THIS EXISTS
//   Until now anyone holding the operator passphrase could rewrite a room's
//   clue file, or delete its media, from anywhere, at any time, with the change
//   taking effect immediately and silently. That is the right amount of freedom
//   for RUNNING a game and the wrong amount for changing what a game IS.
//
//   Rather than simply refusing those actions without the admin password -
//   which would stop a Game Master fixing a typo they just found mid-shift -
//   the action is recorded as a PROPOSAL. The operator's work is saved and
//   nothing is lost; it just does not become the room's reality until an admin
//   approves it.
//
// ON DISK, NOT IN MEMORY
//   A proposal outlives a server restart on purpose: an operator who spent
//   twenty minutes rewriting a clue board should not lose it because the venue
//   PC rebooted before anyone approved it. That is the opposite trade-off from
//   admin elevation, which is deliberately memory-only - one is work, the other
//   is a key.
//
//   Proposals live in the room's own folder, so they travel with a room the way
//   everything else about it does.

const fs = require("fs");
const path = require("path");

const PENDING_DIR = "pending";

// A proposal is only ever created by code in this repo, but its `kind` decides
// what approving it DOES, so it is checked against a list rather than trusted.
const KINDS = new Set(["clues", "delete-media", "delete-camera", "delete-document"]);

function pendingFolder(room) {
  return path.join(room.folderPath, PENDING_DIR);
}

function newId() {
  return `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

// `requestedBy` is a description of the connection, not an identity: there is
// one shared operator passphrase, so the honest answer is an address, not a
// name. Recorded anyway - "which machine proposed this" is the question an
// admin actually asks.
// `fileName` is for kind "clues": the clue file the board belongs to, so an
// approval writes to that file even if the room has been given another one in
// the meantime (it used to write to whichever was assigned at approval time).
function propose(room, { kind, summary, payload, requestedBy, fileName }) {
  if (!KINDS.has(kind)) throw new Error(`Unknown pending change kind: ${kind}`);

  const folder = pendingFolder(room);
  fs.mkdirSync(folder, { recursive: true });

  const entry = {
    id: newId(),
    kind,
    roomId: room.id,
    summary: String(summary || kind),
    requestedBy: String(requestedBy || "unknown"),
    requestedAt: Date.now(),
    payload: payload === undefined ? null : payload,
  };
  if (fileName) entry.fileName = String(fileName);

  fs.writeFileSync(path.join(folder, `${entry.id}.json`), JSON.stringify(entry, null, 2));
  return entry;
}

function readEntry(room, id) {
  // The id goes into a path, so it is checked rather than trusted even though
  // it is only ever handed back from list(). Same rule as every other
  // client-supplied path segment in this app.
  if (!/^p-[a-z0-9]+-[a-z0-9]+$/.test(String(id))) return null;

  const file = path.join(pendingFolder(room), `${id}.json`);
  if (!fs.existsSync(file)) return null;

  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    console.error(`[room:${room.id}] Unreadable pending change ${id}:`, err.message);
    return null;
  }
}

// Oldest first: an admin working through a queue should see them in the order
// they were asked for.
function list(room) {
  const folder = pendingFolder(room);
  if (!fs.existsSync(folder)) return [];

  return fs
    .readdirSync(folder)
    .filter((name) => name.endsWith(".json"))
    .map((name) => readEntry(room, path.basename(name, ".json")))
    .filter(Boolean)
    .sort((a, b) => a.requestedAt - b.requestedAt);
}

function count(room) {
  const folder = pendingFolder(room);
  if (!fs.existsSync(folder)) return 0;
  return fs.readdirSync(folder).filter((name) => name.endsWith(".json")).length;
}

// Returns a SUMMARY of each entry - never the payload. A clue proposal's
// payload is a whole clue board; sending every one of them to build a list of
// "3 changes waiting" would be wasteful, and the list is polled.
function listSummaries(room) {
  return list(room).map(({ payload, ...rest }) => ({
    ...rest,
    // Enough for an admin to judge the size of what they are approving.
    detail: describe(payload, rest.kind),
  }));
}

function describe(payload, kind) {
  if (kind !== "clues") return null;
  if (!Array.isArray(payload)) return null;

  const sections = payload.length;
  const clues = payload.reduce(
    (total, section) => total + (Array.isArray(section.clues) ? section.clues.length : 0),
    0
  );
  return { sections, clues };
}

function remove(room, id) {
  if (!readEntry(room, id)) return false;
  fs.rmSync(path.join(pendingFolder(room), `${id}.json`), { force: true });
  return true;
}

module.exports = { propose, list, listSummaries, readEntry, remove, count, KINDS };
