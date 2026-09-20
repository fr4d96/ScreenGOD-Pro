// The inventory change log (analytics/inventoryService.js: recordEvents /
// diffForLog).
//
// WHY THIS FILE EXISTS
//   Every time-based number on the analytics panel - how long a spare sits
//   below its minimum, which props the venue burns through - is computed by
//   replaying this journal. The records themselves cannot produce those
//   answers, because `updatedAt` is overwritten on every save. So a missing
//   event is not a cosmetic gap: it is a transition the replay never sees,
//   and a span it therefore never closes.
//
//   These tests pin the three things that would quietly corrupt that replay:
//     - a save that changed nothing must log nothing (otherwise merely
//       opening an item to look at it invents a change, and "last restocked"
//       drifts into meaninglessness);
//     - one edit touching several fields must log each transition separately,
//       because the replay needs to know which field pushed the item below
//       its minimum;
//     - the log must survive the item being deleted, since "we replaced this
//       six times before retiring it" is exactly the history worth keeping.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const sessionStore = require("../storage/sessionStore.js");
const inventoryService = require("../analytics/inventoryService.js");

async function freshStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "screengod-invlog-"));
  sessionStore.configure({ dataFolderPath: dir });
  await sessionStore.init();
  inventoryService.configure({ store: sessionStore });
  return dir;
}

test.after(() => {
  sessionStore.configure({ dataFolderPath: null });
  inventoryService.configure({ store: null });
});

test("adding an item logs a single created event", async () => {
  await freshStore();
  const added = await inventoryService.addItem({ name: "UV torch", roomId: "pow", quantity: 4 });
  assert.equal(added.ok, true);

  const events = await sessionStore.readInventoryEvents();
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "created");
  assert.equal(events[0].itemId, added.item.itemId);
  assert.equal(events[0].itemName, "UV torch");
  assert.equal(events[0].roomId, "pow");
});

test("a save that changes nothing logs nothing", async () => {
  await freshStore();
  const added = await inventoryService.addItem({ name: "Rope", quantity: 5, minimum: 2 });

  // Exactly what the dialog sends back when someone opens an item, looks at
  // it and presses Save without touching a field.
  const saved = await inventoryService.updateItem({
    itemId: added.item.itemId,
    name: "Rope",
    roomId: null,
    quantity: 5,
    minimum: 2,
    status: "ok",
    notes: "",
  });
  assert.equal(saved.ok, true);

  const events = await sessionStore.readInventoryEvents();
  assert.equal(events.length, 1, "only the created event should exist");
  assert.equal(events[0].kind, "created");
});

test("one edit touching three fields logs three separate events", async () => {
  await freshStore();
  const added = await inventoryService.addItem({ name: "Padlock", quantity: 6, minimum: 2 });

  await inventoryService.updateItem({
    itemId: added.item.itemId,
    quantity: 1,
    minimum: 4,
    status: "broken",
  });

  const events = await sessionStore.readInventoryEvents();
  const kinds = events.map((e) => e.kind);
  assert.deepEqual(kinds, ["created", "quantity", "minimum", "status"]);

  const quantity = events.find((e) => e.kind === "quantity");
  assert.equal(quantity.from, 6);
  assert.equal(quantity.to, 1);

  const minimum = events.find((e) => e.kind === "minimum");
  assert.equal(minimum.from, 2);
  assert.equal(minimum.to, 4);

  const status = events.find((e) => e.kind === "status");
  assert.equal(status.from, "ok");
  assert.equal(status.to, "broken");
});

test("renaming or moving an item is not itself logged as a stock change", async () => {
  // name and roomId are not on the replay's list: they change what an item IS
  // called, not how much of it there is. Logging them would put transitions
  // into the journal that the span replay has to learn to skip.
  await freshStore();
  const added = await inventoryService.addItem({ name: "Torch", quantity: 3 });

  await inventoryService.updateItem({
    itemId: added.item.itemId,
    name: "UV torch",
    roomId: "jackpot",
  });

  const events = await sessionStore.readInventoryEvents();
  assert.deepEqual(events.map((e) => e.kind), ["created"]);
});

test("the history outlives the item it describes", async () => {
  await freshStore();
  const added = await inventoryService.addItem({ name: "Brass padlock", roomId: "jackpot", quantity: 5 });
  await inventoryService.updateItem({ itemId: added.item.itemId, quantity: 2 });

  const removed = await inventoryService.removeItem({ itemId: added.item.itemId });
  assert.equal(removed.ok, true);
  assert.deepEqual(await sessionStore.readInventory("jackpot"), []);

  const events = await sessionStore.readInventoryEvents();
  assert.deepEqual(events.map((e) => e.kind), ["created", "quantity", "removed"]);
  // Denormalised, so the history still names the prop after the record is gone.
  for (const event of events) {
    assert.equal(event.itemName, "Brass padlock");
    assert.equal(event.roomId, "jackpot");
  }
});

test("a failing change log never fails the inventory write", async () => {
  // The record is the thing that matters and is already on disk by the time
  // the log is touched. Losing an operator's edit because the journal was
  // unwritable would trade the real data for the statistics about it.
  await freshStore();
  const added = await inventoryService.addItem({ name: "Spare fuse", quantity: 4 });

  const broken = Object.create(sessionStore);
  broken.appendInventoryEvent = () => Promise.reject(new Error("disk on fire"));
  inventoryService.configure({ store: broken, logger: { error() {} } });

  const saved = await inventoryService.updateItem({ itemId: added.item.itemId, quantity: 1 });
  assert.equal(saved.ok, true, "the quantity change must still succeed");
  assert.equal(saved.item.quantity, 1);

  inventoryService.configure({ store: sessionStore, logger: console });
  const items = await inventoryService.listInventory();
  assert.equal(items[0].quantity, 1, "and must be on disk");
});
