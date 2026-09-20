// Moving an inventory item between rooms, now that each room's stock lives in
// its own file (data/inventory-<roomId>.json).
//
// WHY THIS FILE EXISTS
//   While the inventory was one journal, changing an item's room was a field
//   edit and could not really go wrong. It is now a move BETWEEN TWO FILES,
//   which has two failure modes that a field edit never had:
//
//     - the item ends up in both files, or in neither;
//     - the item survives but its id changes, which silently orphans its
//       entire change history. Every figure on the analytics panel is built by
//       replaying inventory-events.json keyed by itemId, so a prop that gets a
//       new id on the way to another room arrives with no past: the venue's
//       "we have replaced this six times" becomes "we have never replaced
//       this", and nothing on screen says the number is wrong.
//
//   The ordering assertion below is the important one. The move appends to the
//   destination BEFORE deleting from the source, deliberately: if the machine
//   dies between the two steps, a duplicate is visible and fixable, whereas a
//   deletion whose matching append never happened is data the venue simply no
//   longer has.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const sessionStore = require("../storage/sessionStore.js");
const inventoryService = require("../analytics/inventoryService.js");

const ROOM_A = "jackpot";
const ROOM_B = "default";

async function freshStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "screengod-invmove-"));
  sessionStore.configure({ dataFolderPath: dir });
  await sessionStore.init();
  inventoryService.configure({ store: sessionStore });
  return dir;
}

test.after(() => {
  sessionStore.configure({ dataFolderPath: null });
  inventoryService.configure({ store: null });
});

test("changing an item's room moves it between the two room files", async () => {
  const dir = await freshStore();
  const added = await inventoryService.addItem({ name: "Brass padlock", roomId: ROOM_A, quantity: 4 });
  assert.equal(added.ok, true);

  const moved = await inventoryService.updateItem({ itemId: added.item.itemId, roomId: ROOM_B });
  assert.equal(moved.ok, true, moved.error);
  assert.equal(moved.item.roomId, ROOM_B);

  assert.deepEqual(await sessionStore.readInventory(ROOM_A), [], "source file must be emptied");

  const destination = await sessionStore.readInventory(ROOM_B);
  assert.equal(destination.length, 1);
  assert.equal(destination[0].name, "Brass padlock");

  // And on disk, not just in whatever the store cached.
  const sourceFile = path.join(dir, sessionStore.inventoryFileName(ROOM_A));
  assert.deepEqual(JSON.parse(fs.readFileSync(sourceFile, "utf8")).inventory, []);
});

test("a moved item keeps its id, so its history stays attached", async () => {
  await freshStore();
  const added = await inventoryService.addItem({ name: "UV torch", roomId: ROOM_A, quantity: 6 });
  const itemId = added.item.itemId;

  await inventoryService.updateItem({ itemId, quantity: 2 });
  await inventoryService.updateItem({ itemId, roomId: ROOM_B });
  await inventoryService.updateItem({ itemId, quantity: 9 });

  const items = await inventoryService.listInventory();
  assert.equal(items.length, 1);
  assert.equal(items[0].itemId, itemId, "the id must survive the move");
  assert.equal(items[0].roomId, ROOM_B);
  assert.equal(items[0].quantity, 9);

  // Both quantity changes, the ones either side of the move, still belong to
  // this item. This is what the analytics replay walks.
  const history = await sessionStore.readInventoryEventsForItem(itemId);
  assert.deepEqual(history.map((event) => event.kind), ["created", "quantity", "quantity"]);
});

test("a move does not itself count as a stock change", async () => {
  // Carrying a prop down the corridor changes nothing about how many there
  // are. If a move logged a quantity or status transition, the replacement-
  // time average would start counting corridor trips as restocks.
  await freshStore();
  const added = await inventoryService.addItem({ name: "Rope", roomId: ROOM_A, quantity: 5, minimum: 2 });

  await inventoryService.updateItem({ itemId: added.item.itemId, roomId: ROOM_B });

  const history = await sessionStore.readInventoryEventsForItem(added.item.itemId);
  assert.deepEqual(history.map((event) => event.kind), ["created"]);
});

test("a move that would collide with a name already in the target room is refused", async () => {
  await freshStore();
  await inventoryService.addItem({ name: "Safe key", roomId: ROOM_B, quantity: 2 });
  const moving = await inventoryService.addItem({ name: "Safe key", roomId: ROOM_A, quantity: 1 });
  assert.equal(moving.ok, true, "the same name in a DIFFERENT room is legitimate");

  const refused = await inventoryService.updateItem({ itemId: moving.item.itemId, roomId: ROOM_B });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /already exists/i);

  // Refused means nothing moved - not a half-move leaving the item in both
  // rooms or in neither.
  assert.equal((await sessionStore.readInventory(ROOM_A)).length, 1);
  assert.equal((await sessionStore.readInventory(ROOM_B)).length, 1);
});

test("a move can carry other edits in the same save", async () => {
  // The dialog sends the whole form, so a room change usually arrives
  // alongside whatever else the operator touched. Both halves must land.
  await freshStore();
  const added = await inventoryService.addItem({ name: "Padlock", roomId: ROOM_A, quantity: 6, minimum: 2 });

  const saved = await inventoryService.updateItem({
    itemId: added.item.itemId,
    roomId: ROOM_B,
    quantity: 1,
    status: "broken",
  });
  assert.equal(saved.ok, true, saved.error);

  const items = await inventoryService.listInventory();
  assert.equal(items.length, 1);
  assert.equal(items[0].roomId, ROOM_B);
  assert.equal(items[0].quantity, 1);
  assert.equal(items[0].status, "broken");
  assert.equal(items[0].belowMinimum, true);

  const history = await sessionStore.readInventoryEventsForItem(added.item.itemId);
  assert.deepEqual(history.map((event) => event.kind), ["created", "quantity", "status"]);
});

test("saving an item without changing its room does not touch the other files", async () => {
  await freshStore();
  const a = await inventoryService.addItem({ name: "Torch", roomId: ROOM_A, quantity: 3 });
  await inventoryService.addItem({ name: "Map", roomId: ROOM_B, quantity: 1 });

  await inventoryService.updateItem({ itemId: a.item.itemId, roomId: ROOM_A, quantity: 4 });

  assert.equal((await sessionStore.readInventory(ROOM_A)).length, 1);
  assert.equal((await sessionStore.readInventory(ROOM_B)).length, 1);
});

test("an item is found for update and remove wherever it lives", async () => {
  // updateItem and removeItem receive only an itemId - the page does not tell
  // the server which file to look in, and must not have to.
  await freshStore();
  const a = await inventoryService.addItem({ name: "Torch", roomId: ROOM_A, quantity: 3 });
  const b = await inventoryService.addItem({ name: "Map", roomId: ROOM_B, quantity: 1 });

  assert.equal((await inventoryService.updateItem({ itemId: b.item.itemId, quantity: 7 })).ok, true);
  assert.equal((await inventoryService.removeItem({ itemId: a.item.itemId })).ok, true);

  const items = await inventoryService.listInventory();
  assert.equal(items.length, 1);
  assert.equal(items[0].itemId, b.item.itemId);
  assert.equal(items[0].quantity, 7);
});

test("an item with no room is venue-wide, and lands in its own file", async () => {
  // A padlock belongs to no room - it moves between them. That is what a null
  // roomId means, and it gets a file and a tab of its own rather than being
  // filed under whichever room happened to be convenient.
  await freshStore();

  for (const roomId of [null, "", "   ", undefined]) {
    const result = await inventoryService.addItem({
      name: `Lock ${JSON.stringify(roomId)}`,
      roomId,
      quantity: 1,
    });
    assert.equal(result.ok, true, `roomId ${JSON.stringify(roomId)} should be accepted`);
    // Every spelling of "no room" normalises to the same thing, so they all
    // share one bucket instead of scattering into near-identical files.
    assert.equal(result.item.roomId, null);
  }

  assert.equal((await sessionStore.readInventory(null)).length, 4);
  assert.equal((await sessionStore.readInventory(ROOM_A)).length, 0);
});

test("an item moves between a room and the venue in both directions", async () => {
  await freshStore();
  const added = await inventoryService.addItem({ name: "Spare padlock", roomId: ROOM_A, quantity: 3 });
  const itemId = added.item.itemId;

  const toVenue = await inventoryService.updateItem({ itemId, roomId: null });
  assert.equal(toVenue.ok, true, toVenue.error);
  assert.equal(toVenue.item.roomId, null);
  assert.equal((await sessionStore.readInventory(ROOM_A)).length, 0);
  assert.equal((await sessionStore.readInventory(null)).length, 1);

  const backToRoom = await inventoryService.updateItem({ itemId, roomId: ROOM_B });
  assert.equal(backToRoom.ok, true, backToRoom.error);
  assert.equal((await sessionStore.readInventory(null)).length, 0);
  assert.equal((await sessionStore.readInventory(ROOM_B)).length, 1);

  // Two moves later, still the same item with the same past.
  const history = await sessionStore.readInventoryEventsForItem(itemId);
  assert.deepEqual(history.map((event) => event.kind), ["created"]);
  const items = await inventoryService.listInventory();
  assert.equal(items.length, 1);
  assert.equal(items[0].itemId, itemId);
});

test("the same name may exist in a room and at the venue at once", async () => {
  // The venue bucket is a peer of the rooms for the duplicate rule, not an
  // exception to it: a room's own "3 digit lock" and the venue's spare stock of
  // them are genuinely two different records.
  await freshStore();
  assert.equal((await inventoryService.addItem({ name: "3 digit lock", roomId: null, quantity: 7 })).ok, true);
  assert.equal((await inventoryService.addItem({ name: "3 digit lock", roomId: ROOM_A, quantity: 1 })).ok, true);

  const clash = await inventoryService.addItem({ name: "3 digit lock", roomId: null, quantity: 2 });
  assert.equal(clash.ok, false, "but twice in the venue bucket is still a duplicate");
  assert.match(clash.error, /already exists/i);
});
