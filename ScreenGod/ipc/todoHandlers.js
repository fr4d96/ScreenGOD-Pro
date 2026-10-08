// ipc/todoHandlers.js
//
// The main-process half of the Game Master to-do list: a plain list of items
// that can be ticked and deleted (a soft delete: see delete-todo), either for one room or venue-wide.
//
// Modelled on ipc/issueHandlers.js beside it: one flat journal (todos.json),
// `roomId` a FIELD on each record (null = venue-wide), no `register(ipcMain)`
// because every renderer reaches these over the WebSocket invoke envelope in
// server/localServer.js. Unlike delete-issue, NO channel here is admin-only:
// the whole point is that any GM at a console can add, tick and delete.

const sessionStore = require("../storage/sessionStore.js");

const MAX_TEXT_LENGTH = 200;

function requiredId(payload) {
  const id = payload && payload.id;
  if (typeof id !== "string" || !id) throw new Error("id is required");
  return id;
}

// A deadline is a calendar DATE, "YYYY-MM-DD" - no time and no zone, so it can
// never shift a day through UTC. Empty/null clears it; a string that is not a
// real calendar date (2026-02-30) is rejected rather than silently dropped, so
// a typo does not look like "no deadline". A full ISO timestamp (the earlier
// date-time format) is converted to its server-local calendar date.
function pad2(n) {
  return String(n).padStart(2, "0");
}
function normaliseDue(value) {
  if (value === undefined || value === null || value === "") return null;
  const bad = () => new Error("Deadline is not a valid date");
  if (typeof value !== "string") throw bad();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (m) {
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const check = new Date(y, mo - 1, d);
    if (check.getFullYear() !== y || check.getMonth() !== mo - 1 || check.getDate() !== d) throw bad();
    return value;
  }
  if (/^\d{4}-\d{2}-\d{2}T/.test(value)) {
    const t = new Date(value);
    if (!Number.isNaN(t.getTime())) return t.getFullYear() + "-" + pad2(t.getMonth() + 1) + "-" + pad2(t.getDate());
  }
  throw bad();
}

// Sort key for a stored dueAt: records written before the date-only change may
// still hold an ISO timestamp, so reduce either shape to "YYYY-MM-DD".
function dueKey(dueAt) {
  if (!dueAt) return "";
  try {
    return normaliseDue(dueAt) || "";
  } catch (e) {
    return "";
  }
}

// Open before done; deleted items last, newest-deleted first; open items with a
// deadline first (soonest first), then those without, oldest first (a list
// reads in the order it was written); done items newest-ticked first.
function sortTodos(todos) {
  return [...todos].sort((a, b) => {
    if (!!a.deletedAt !== !!b.deletedAt) return a.deletedAt ? 1 : -1;
    if (a.deletedAt) return new Date(b.deletedAt || 0) - new Date(a.deletedAt || 0);
    if (a.done !== b.done) return a.done ? 1 : -1;
    if (a.done) return new Date(b.doneAt || 0) - new Date(a.doneAt || 0);
    const da = dueKey(a.dueAt);
    const db = dueKey(b.dueAt);
    if (!!da !== !!db) return da ? -1 : 1;
    if (da && da !== db) return da < db ? -1 : 1;
    return new Date(a.createdAt || 0) - new Date(b.createdAt || 0);
  });
}

// Same "allocate an id then append" chain issueHandlers uses, so two items
// added in the same instant cannot both claim TODO004.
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
  // Every item in the venue, deleted ones included (the panels filter, and
  // show the deleted ones in their own group). Not admin-gated, like the rest.
  "get-all-todos": async () => sortTodos(await sessionStore.readTodos()),

  // A room id returns that room's items plus the venue-wide ones; no id
  // returns just the venue-wide list.
  "get-todos": async (roomId) =>
    sortTodos(
      roomId ? await sessionStore.readTodosForRoom(roomId) : (await sessionStore.readTodos()).filter((t) => t.roomId === null)
    ),

  "create-todo": async (payload) =>
    serialize(async () => {
      const text = (typeof (payload && payload.text) === "string" ? payload.text.trim() : "").slice(0, MAX_TEXT_LENGTH);
      if (!text) throw new Error("Text is required");
      const roomId = (payload && payload.roomId) || null;
      const dueAt = normaliseDue(payload && payload.dueAt);

      const todo = {
        id: await sessionStore.nextTodoId(),
        roomId,
        text,
        done: false,
        doneAt: null,
        dueAt,
        createdAt: new Date().toISOString(),
      };
      return sessionStore.appendTodo(todo);
    }),

  // Set, change or clear (null/empty) an item's deadline.
  "set-todo-due": async (payload) => {
    const id = requiredId(payload);
    return sessionStore.updateTodo(id, { dueAt: normaliseDue(payload.dueAt) });
  },

  // One handler for tick and untick; the panel sends the wanted state.
  "set-todo-done": async (payload) => {
    const done = !!(payload && payload.done);
    return sessionStore.updateTodo(requiredId(payload), {
      done,
      doneAt: done ? new Date().toISOString() : null,
    });
  },

  // A soft delete: the record stays, stamped with when it was deleted, so the
  // panels can list it under "Deleted". No undelete. Deleting twice keeps the
  // first stamp.
  "delete-todo": async (payload) => {
    const id = requiredId(payload);
    const existing = (await sessionStore.readTodos()).find((t) => t.id === id);
    if (existing && existing.deletedAt) return existing;
    return sessionStore.updateTodo(id, { deletedAt: new Date().toISOString() });
  },
};

module.exports = {
  invokeHandlers,
};
