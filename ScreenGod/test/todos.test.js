// Tests for the Game Master to-do journal (storage/sessionStore.js "Game
// Master to-do list") and its handlers (ipc/todoHandlers.js).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const sessionStore = require("../storage/sessionStore.js");
const { invokeHandlers: h } = require("../ipc/todoHandlers.js");

async function freshStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "screengod-todos-"));
  sessionStore.configure({ dataFolderPath: dir });
  await sessionStore.init();
  return dir;
}

test("init() creates todos.json and reads start empty", async () => {
  const dir = await freshStore();
  assert.ok(fs.existsSync(path.join(dir, "todos.json")));
  assert.deepEqual(await sessionStore.readTodos(), []);
});

test("create-todo stores the record shape and trims; rejects bad input", async () => {
  await freshStore();
  const t = await h["create-todo"]({ roomId: "jackpot", text: "  Replace torch batteries " });
  assert.equal(t.id, "TODO001");
  assert.equal(t.roomId, "jackpot");
  assert.equal(t.text, "Replace torch batteries");
  assert.equal(t.done, false);
  assert.equal(t.doneAt, null);
  assert.ok(t.createdAt);
  assert.equal("kind" in t, false); // no kind needed, none stored

  const v = await h["create-todo"]({ text: "Lock the vault" });
  assert.equal(v.id, "TODO002");
  assert.equal(v.roomId, null);

  await assert.rejects(() => h["create-todo"]({ text: "   " }), /Text is required/);
});

test("concurrent creates get distinct ids", async () => {
  await freshStore();
  const made = await Promise.all(
    [1, 2, 3].map((n) => h["create-todo"]({ roomId: "a", text: `t${n}` }))
  );
  assert.equal(new Set(made.map((m) => m.id)).size, 3);
});

test("get-todos returns the room's items plus venue-wide, never another room's", async () => {
  await freshStore();
  await h["create-todo"]({ roomId: "a", text: "A" });
  await h["create-todo"]({ roomId: "b", text: "B" });
  await h["create-todo"]({ roomId: null, text: "V" });
  const forA = (await h["get-todos"]("a")).map((t) => t.text).sort();
  assert.deepEqual(forA, ["A", "V"]);
  const forB = (await h["get-todos"]("b")).map((t) => t.text).sort();
  assert.deepEqual(forB, ["B", "V"]);
});

test("set-todo-done ticks and unticks, and a tick survives a reread", async () => {
  await freshStore();
  const t = await h["create-todo"]({ roomId: "a", text: "X" });
  const ticked = await h["set-todo-done"]({ id: t.id, done: true });
  assert.equal(ticked.done, true);
  assert.ok(ticked.doneAt);
  assert.equal((await sessionStore.readTodos())[0].done, true);
  const un = await h["set-todo-done"]({ id: t.id, done: false });
  assert.equal(un.done, false);
  assert.equal(un.doneAt, null);
  await assert.rejects(() => h["set-todo-done"]({ id: "TODO999", done: true }), /Unknown to-do/);
});

test("get-todos lists open items before done ones", async () => {
  await freshStore();
  const a = await h["create-todo"]({ roomId: "a", text: "first" });
  await h["create-todo"]({ roomId: "a", text: "second" });
  await h["set-todo-done"]({ id: a.id, done: true });
  const list = await h["get-todos"]("a");
  assert.deepEqual(list.map((t) => t.text), ["second", "first"]);
});

test("delete-todo soft-deletes: keeps the record, stamps deletedAt, still returned by the getters", async () => {
  await freshStore();
  const a = await h["create-todo"]({ roomId: "a", text: "A" });
  await h["create-todo"]({ roomId: "a", text: "B" });
  assert.equal(a.deletedAt, undefined);
  const gone = await h["delete-todo"]({ id: a.id });
  assert.ok(gone.deletedAt && !Number.isNaN(Date.parse(gone.deletedAt)));
  const stored = await sessionStore.readTodos();
  assert.deepEqual(stored.map((t) => t.text), ["A", "B"]);
  assert.equal(stored[0].deletedAt, gone.deletedAt);
  assert.equal(stored[1].deletedAt, undefined);
  // Both getters still return it (the renderer filters); deleted sorts last.
  assert.deepEqual((await h["get-todos"]("a")).map((t) => t.text), ["B", "A"]);
  assert.deepEqual((await h["get-all-todos"]()).map((t) => t.text), ["B", "A"]);
  // A second delete keeps the first stamp; unknown / missing ids still fail.
  assert.equal((await h["delete-todo"]({ id: a.id })).deletedAt, gone.deletedAt);
  await assert.rejects(() => h["delete-todo"]({ id: "TODO999" }), /Unknown to-do/);
  await assert.rejects(() => h["delete-todo"]({}), /id is required/);
});

test("a deleted item that was ticked keeps its doneAt", async () => {
  await freshStore();
  const t = await h["create-todo"]({ roomId: "a", text: "X" });
  const ticked = await h["set-todo-done"]({ id: t.id, done: true });
  const gone = await h["delete-todo"]({ id: t.id });
  assert.equal(gone.doneAt, ticked.doneAt);
  assert.ok(gone.deletedAt);
});

test("the hard-delete storage path is gone", () => {
  assert.equal(sessionStore.deleteTodo, undefined);
});

test("get-all-todos returns every room's items and venue-wide, open first", async () => {
  await freshStore();
  const a = await h["create-todo"]({ roomId: "a", text: "A" });
  await h["create-todo"]({ roomId: "b", text: "B" });
  await h["create-todo"]({ roomId: null, text: "V" });
  await h["set-todo-done"]({ id: a.id, done: true });
  const all = await h["get-all-todos"]();
  assert.deepEqual(all.map((t) => t.text), ["B", "V", "A"]);
});

test("the reset-checklist channel is gone", () => {
  assert.equal(h["reset-todo-checklist"], undefined);
});

test("appendTodo rejects a missing or duplicate id", async () => {
  await freshStore();
  await assert.rejects(() => sessionStore.appendTodo({ text: "x" }));
  await sessionStore.appendTodo({ id: "TODO001", roomId: null });
  await assert.rejects(() => sessionStore.appendTodo({ id: "TODO001" }), /already exists/);
});

test("create-todo takes an optional deadline: stored as a plain YYYY-MM-DD date, empty is null, bad dates are rejected", async () => {
  await freshStore();
  const none = await h["create-todo"]({ roomId: "a", text: "no deadline" });
  assert.equal(none.dueAt, null);
  assert.equal((await h["create-todo"]({ roomId: "a", text: "blank", dueAt: "" })).dueAt, null);
  const due = await h["create-todo"]({ roomId: "a", text: "with", dueAt: "2026-10-16" });
  assert.equal(due.dueAt, "2026-10-16");
  await assert.rejects(() => h["create-todo"]({ roomId: "a", text: "bad", dueAt: "not a date" }), /valid date/);
  await assert.rejects(() => h["create-todo"]({ roomId: "a", text: "bad", dueAt: "2026-02-30" }), /valid date/);
  await assert.rejects(() => h["create-todo"]({ roomId: "a", text: "bad", dueAt: "2026-13-01" }), /valid date/);
  // An old full timestamp becomes its server-local calendar date.
  const iso = "2026-10-10T05:00:00.000Z";
  const t = new Date(iso);
  const local = t.getFullYear() + "-" + String(t.getMonth() + 1).padStart(2, "0") + "-" + String(t.getDate()).padStart(2, "0");
  assert.equal((await h["create-todo"]({ roomId: "a", text: "old", dueAt: iso })).dueAt, local);
});

test("set-todo-due sets, changes and clears a deadline, and rejects a bad one", async () => {
  await freshStore();
  const t = await h["create-todo"]({ roomId: "a", text: "X" });
  const set = await h["set-todo-due"]({ id: t.id, dueAt: "2026-10-10" });
  assert.equal(set.dueAt, "2026-10-10");
  assert.equal((await h["get-all-todos"]())[0].dueAt, "2026-10-10");
  assert.equal((await h["set-todo-due"]({ id: t.id, dueAt: null })).dueAt, null);
  await assert.rejects(() => h["set-todo-due"]({ id: t.id, dueAt: "nope" }), /valid date/);
  await assert.rejects(() => h["set-todo-due"]({ id: t.id, dueAt: "2026-02-30" }), /valid date/);
  await assert.rejects(() => h["set-todo-due"]({ id: "TODO999", dueAt: null }), /Unknown to-do/);
  await assert.rejects(() => h["set-todo-due"]({}), /id is required/);
});

test("open items sort soonest deadline first, then undated by creation", async () => {
  await freshStore();
  await h["create-todo"]({ roomId: "a", text: "plain1" });
  await h["create-todo"]({ roomId: "a", text: "late", dueAt: "2026-12-01" });
  await h["create-todo"]({ roomId: "a", text: "plain2" });
  await h["create-todo"]({ roomId: "a", text: "soon", dueAt: "2026-11-01" });
  assert.deepEqual((await h["get-all-todos"]()).map((t) => t.text), ["soon", "late", "plain1", "plain2"]);
});
