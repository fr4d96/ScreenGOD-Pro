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

// Open before done; deleted items last, newest-deleted first; open items oldest first (a list reads in the order it was
// written), done items newest-ticked first.
function sortTodos(todos) {
  return [...todos].sort((a, b) => {
    if (!!a.deletedAt !== !!b.deletedAt) return a.deletedAt ? 1 : -1;
    if (a.deletedAt) return new Date(b.deletedAt || 0) - new Date(a.deletedAt || 0);
    if (a.done !== b.done) return a.done ? 1 : -1;
    if (a.done) return new Date(b.doneAt || 0) - new Date(a.doneAt || 0);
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

      const todo = {
        id: await sessionStore.nextTodoId(),
        roomId,
        text,
        done: false,
        doneAt: null,
        createdAt: new Date().toISOString(),
      };
      return sessionStore.appendTodo(todo);
    }),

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
