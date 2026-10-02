// ipc/issueHandlers.js
//
// The main-process half of the troubleshooting tracker: what has gone wrong
// physically in a room (a camera that won't focus, a lock that sticks, a
// speaker that has gone quiet) and whether anyone has dealt with it yet.
//
// Modelled closely on ipc/inventoryHandlers.js beside it — same shape, same
// reasoning: one flat list for the whole venue, with `roomId` as a FIELD on
// each record rather than the collection being split per room (see
// storage/sessionStore.js's "Troubleshooting issues" section for why this
// journal does not split). And, like inventoryHandlers, there is no
// `register(ipcMain)` here: every renderer — including the Electron windows,
// which load `localServer.origin` rather than a file — reaches the main
// process over the WebSocket invoke envelope in server/localServer.js, so a
// second Electron-only binding would just be a second thing to keep in sync.
//
// ONE DEVIATION FROM inventoryHandlers: inventory's validation and id
// allocation live one layer up, in analytics/inventoryService.js. This
// feature's validation is small enough — a required title, a couple of
// length caps — that it lives right here instead of adding a whole new
// analytics/ module for three checks.

const sessionStore = require("../storage/sessionStore.js");

const MAX_TITLE_LENGTH = 120;
const MAX_DESCRIPTION_LENGTH = 2000;
const MAX_NAME_LENGTH = 80;

function trimmed(value, maxLength) {
  const text = typeof value === "string" ? value.trim() : "";
  return text.length > maxLength ? text.slice(0, maxLength) : text;
}

function requiredText(value, label, maxLength) {
  const text = trimmed(value, maxLength);
  if (!text) throw new Error(`${label} is required`);
  return text;
}

function requiredId(payload) {
  const id = payload && payload.id;
  if (typeof id !== "string" || !id) throw new Error("id is required");
  return id;
}

// Open first, newest-reported first within each group. rooms.html's all-rooms
// tab and the room console's own panel both want this same ordering (a GM
// wants to see what still needs doing before what is already dealt with), so
// it lives here once rather than being reinvented — differently — by each.
function sortIssues(issues) {
  return [...issues].sort((a, b) => {
    const aOpen = a.status !== "resolved";
    const bOpen = b.status !== "resolved";
    if (aOpen !== bOpen) return aOpen ? -1 : 1;
    return new Date(b.reportedAt || 0) - new Date(a.reportedAt || 0);
  });
}

// One in-process chain over "allocate an id then append", the same shape
// analytics/inventoryService.js's `serialize` uses for the same reason: two
// reports filed in the same instant must not both claim ISS004.
let addChain = Promise.resolve();
function serialize(task) {
  const result = addChain.then(() => task());
  addChain = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

const invokeHandlers = {
  // Cross-room by design (see the sessionStore section this mirrors): pass a
  // roomId to filter to one room's issues — what the console's own panel
  // wants — or call with none for the venue-wide list rooms.html's tabs are
  // built from.
  "get-issues": async (roomId) =>
    sortIssues(
      roomId ? await sessionStore.readIssuesForRoom(roomId) : await sessionStore.readIssues()
    ),

  "create-issue": async (payload) =>
    serialize(async () => {
      const title = requiredText(payload && payload.title, "Title", MAX_TITLE_LENGTH);
      const description = trimmed(payload && payload.description, MAX_DESCRIPTION_LENGTH);
      const roomId = (payload && payload.roomId) || null;
      const reportedBy = trimmed(payload && payload.reportedBy, MAX_NAME_LENGTH) || null;

      const id = await sessionStore.nextIssueId();
      const issue = {
        id,
        roomId,
        title,
        description,
        reportedBy,
        reportedAt: new Date().toISOString(),
        status: "open",
        resolvedAt: null,
        resolvedBy: null,
        resolution: null,
      };
      return sessionStore.appendIssue(issue);
    }),

  // A resolution is required — "what did you actually do about it" is the
  // whole point of a fix log a future GM can read; a bare status flip with
  // no note is the thing this field exists to stop.
  "resolve-issue": async (payload) =>
    sessionStore.updateIssue(requiredId(payload), {
      status: "resolved",
      resolvedAt: new Date().toISOString(),
      resolvedBy: trimmed(payload && payload.resolvedBy, MAX_NAME_LENGTH) || null,
      resolution: requiredText(payload && payload.resolution, "Resolution", MAX_DESCRIPTION_LENGTH),
    }),

  // The reverse of resolve-issue — a GM who resolved something too early (or
  // by mistake) can put it back on the open list rather than having to file
  // a new report and lose the original description and reporter. Clearing
  // `resolution` along with the rest means a reopened issue does not still
  // carry a stale "what was fixed" note from the resolve it is undoing.
  "unresolve-issue": async (payload) =>
    sessionStore.updateIssue(requiredId(payload), {
      status: "open",
      resolvedAt: null,
      resolvedBy: null,
      resolution: null,
    }),

  // Deleting exists only for a report that should never have been filed - a
  // duplicate, or one raised against the wrong room - where even a resolved
  // record would be noise in the fix log. Resolving is the normal path and
  // keeps the record; this throws it away, so it is admin-only (see
  // ADMIN_ONLY_CHANNELS in server/localServer.js) rather than checked here.
  "delete-issue": async (payload) => sessionStore.deleteIssue(requiredId(payload)),
};

module.exports = {
  invokeHandlers,
};
