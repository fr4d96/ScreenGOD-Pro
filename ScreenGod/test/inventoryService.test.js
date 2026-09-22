// Unit tests for analytics/inventoryService.js. Uses the REAL sessionStore
// against a temp data folder (same pattern as test/sessionStore.test.js) so
// the storage layer's inventory functions are exercised too, not mocked out.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const sessionStore = require("../storage/sessionStore.js");
const inventoryService = require("../analytics/inventoryService.js");

async function freshStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "screengod-inventory-"));
  sessionStore.configure({ dataFolderPath: dir });
  await sessionStore.init();
  inventoryService.configure({ store: sessionStore });
  return dir;
}

test.after(() => {
  sessionStore.configure({ dataFolderPath: null });
  inventoryService.configure({ store: null });
});

test("addItem then listInventory round-trip", async () => {
  await freshStore();

  const result = await inventoryService.addItem({ name: "Brass Key", roomId: "jackpot" });
  assert.equal(result.ok, true);
  assert.equal(result.item.name, "Brass Key");
  assert.equal(result.item.roomId, "jackpot");
  assert.equal(result.item.quantity, 0);
  assert.equal(result.item.status, "ok");
  assert.equal(result.item.notes, "");
  assert.ok(typeof result.item.updatedAt === "string" && result.item.updatedAt.length > 0);

  const list = await inventoryService.listInventory();
  assert.equal(list.length, 1);
  assert.equal(list[0].itemId, result.item.itemId);
});

test("sequential ids are allocated I001, I002, ...", async () => {
  await freshStore();

  const first = await inventoryService.addItem({ name: "Padlock" });
  const second = await inventoryService.addItem({ name: "Skeleton Key" });

  assert.equal(first.item.itemId, "I001");
  assert.equal(second.item.itemId, "I002");
});

test("a blank name is rejected", async () => {
  await freshStore();

  const result = await inventoryService.addItem({ name: "   " });
  assert.equal(result.ok, false);
  assert.match(result.error, /name is required/i);
});

test("an over-length name is rejected", async () => {
  await freshStore();

  const longName = "x".repeat(inventoryService.MAX_ITEM_NAME_LENGTH + 1);
  const result = await inventoryService.addItem({ name: longName });
  assert.equal(result.ok, false);
  assert.match(result.error, new RegExp(`${inventoryService.MAX_ITEM_NAME_LENGTH} characters`));
});

test("a duplicate name in the same room is rejected", async () => {
  await freshStore();

  await inventoryService.addItem({ name: "Brass Key", roomId: "jackpot" });
  const result = await inventoryService.addItem({ name: "brass key", roomId: "jackpot" });

  assert.equal(result.ok, false);
  assert.match(result.error, /already exists/i);

  const list = await inventoryService.listInventory();
  assert.equal(list.length, 1);
});

test("the same name in a different room is allowed", async () => {
  await freshStore();

  const first = await inventoryService.addItem({ name: "Brass Key", roomId: "jackpot" });
  const second = await inventoryService.addItem({ name: "Brass Key", roomId: "vault" });

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.notEqual(first.item.itemId, second.item.itemId);
});

test("quantity as a string is coerced to a number", async () => {
  await freshStore();

  const result = await inventoryService.addItem({ name: "Rope", quantity: "3" });
  assert.equal(result.ok, true);
  assert.equal(result.item.quantity, 3);
  assert.equal(typeof result.item.quantity, "number");
});

test("a negative quantity is rejected", async () => {
  await freshStore();

  const result = await inventoryService.addItem({ name: "Rope", quantity: -1 });
  assert.equal(result.ok, false);
  assert.match(result.error, /whole number/i);
});

test("a non-integer quantity is rejected", async () => {
  await freshStore();

  const result = await inventoryService.addItem({ name: "Rope", quantity: 1.5 });
  assert.equal(result.ok, false);
  assert.match(result.error, /whole number/i);
});

test("an invalid status is rejected", async () => {
  await freshStore();

  const result = await inventoryService.addItem({ name: "Rope", status: "shiny" });
  assert.equal(result.ok, false);
  assert.match(result.error, /status must be one of/i);
});

test("updateItem patches only the given fields and bumps updatedAt", async () => {
  await freshStore();

  const added = await inventoryService.addItem({
    name: "Rope",
    roomId: "jackpot",
    quantity: 2,
    status: "ok",
    notes: "spare in the cupboard",
  });
  const originalUpdatedAt = added.item.updatedAt;

  // Ensure the clock actually advances so updatedAt is provably different.
  await new Promise((resolve) => setTimeout(resolve, 5));

  const result = await inventoryService.updateItem({
    itemId: added.item.itemId,
    quantity: 1,
  });

  assert.equal(result.ok, true);
  assert.equal(result.item.quantity, 1);
  // Untouched fields survive the patch.
  assert.equal(result.item.name, "Rope");
  assert.equal(result.item.roomId, "jackpot");
  assert.equal(result.item.status, "ok");
  assert.equal(result.item.notes, "spare in the cupboard");
  assert.notEqual(result.item.updatedAt, originalUpdatedAt);
});

test("updateItem on an unknown id returns ok:false", async () => {
  await freshStore();

  const result = await inventoryService.updateItem({ itemId: "I999", quantity: 1 });
  assert.equal(result.ok, false);
  assert.match(result.error, /no longer exists/i);
});

test("removeItem deletes the item", async () => {
  await freshStore();

  const added = await inventoryService.addItem({ name: "Rope" });
  const result = await inventoryService.removeItem({ itemId: added.item.itemId });

  assert.equal(result.ok, true);
  const list = await inventoryService.listInventory();
  assert.equal(list.length, 0);
});

test("removeItem on an unknown id returns ok:false", async () => {
  await freshStore();

  const result = await inventoryService.removeItem("I999");
  assert.equal(result.ok, false);
  assert.match(result.error, /no longer exists/i);
});

test("two concurrent addItem calls get distinct ids", async () => {
  await freshStore();

  const [first, second] = await Promise.all([
    inventoryService.addItem({ name: "Rope" }),
    inventoryService.addItem({ name: "Padlock" }),
  ]);

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.notEqual(first.item.itemId, second.item.itemId);

  const list = await inventoryService.listInventory();
  assert.equal(list.length, 2);
});

// --- minimum stock level -----------------------------------------------

test("minimum defaults to 0 on add when not supplied", async () => {
  await freshStore();

  const result = await inventoryService.addItem({ name: "Rope" });
  assert.equal(result.ok, true);
  assert.equal(result.item.minimum, 0);
});

test('minimum "5" (string) coerces to the number 5', async () => {
  await freshStore();

  const result = await inventoryService.addItem({ name: "Rope", minimum: "5" });
  assert.equal(result.ok, true);
  assert.equal(result.item.minimum, 5);
  assert.equal(typeof result.item.minimum, "number");
});

test("a negative minimum is rejected with the minimum-specific message", async () => {
  await freshStore();

  const result = await inventoryService.addItem({ name: "Rope", minimum: -1 });
  assert.equal(result.ok, false);
  assert.match(result.error, /minimum must be a whole number/i);
});

test("a non-integer minimum is rejected with the minimum-specific message", async () => {
  await freshStore();

  const result = await inventoryService.addItem({ name: "Rope", minimum: 2.5 });
  assert.equal(result.ok, false);
  assert.match(result.error, /minimum must be a whole number/i);
});

test("isBelowMinimum: minimum 0 opts out even at quantity 0", () => {
  assert.equal(inventoryService.isBelowMinimum({ minimum: 0, quantity: 0 }), false);
});

test("isBelowMinimum: quantity AT the minimum already alerts", () => {
  assert.equal(inventoryService.isBelowMinimum({ minimum: 3, quantity: 3 }), true);
});

test("isBelowMinimum: quantity above the minimum does not alert", () => {
  assert.equal(inventoryService.isBelowMinimum({ minimum: 3, quantity: 4 }), false);
});

test("isBelowMinimum: quantity 0 against a real minimum alerts", () => {
  assert.equal(inventoryService.isBelowMinimum({ minimum: 3, quantity: 0 }), true);
});

test("a pre-feature item with no minimum key reads back as minimum 0, not below minimum", async () => {
  await freshStore();

  // Simulate a record written before this feature existed, straight through
  // sessionStore so it genuinely has no `minimum` key at all.
  await sessionStore.appendInventoryItem(null, {
    itemId: "I001",
    name: "Old Rope",
    roomId: null,
    quantity: 0,
    status: "ok",
    notes: "",
    updatedAt: new Date().toISOString(),
  });

  const list = await inventoryService.listInventory();
  assert.equal(list.length, 1);
  assert.equal(list[0].minimum, 0);
  assert.equal(list[0].belowMinimum, false);
});

test("listInventory decorates belowMinimum without persisting it to disk", async () => {
  const dir = await freshStore();

  const added = await inventoryService.addItem({ name: "Rope", quantity: 1, minimum: 3 });
  assert.equal(added.ok, true);

  const list = await inventoryService.listInventory();
  assert.equal(list[0].belowMinimum, true);

  const venueFile = path.join(dir, sessionStore.inventoryFileName(null));
  const onDiskAfterAdd = JSON.parse(fs.readFileSync(venueFile, "utf8"));
  assert.ok(!("belowMinimum" in onDiskAfterAdd.inventory[0]));

  await inventoryService.updateItem({ itemId: added.item.itemId, quantity: 5 });

  const onDiskAfterUpdate = JSON.parse(fs.readFileSync(venueFile, "utf8"));
  assert.ok(!("belowMinimum" in onDiskAfterUpdate.inventory[0]));
});

test("updateItem can raise and lower a minimum, and belowMinimum follows", async () => {
  await freshStore();

  const added = await inventoryService.addItem({ name: "Rope", quantity: 3, minimum: 0 });
  let list = await inventoryService.listInventory();
  assert.equal(list[0].belowMinimum, false);

  await inventoryService.updateItem({ itemId: added.item.itemId, minimum: 3 });
  list = await inventoryService.listInventory();
  assert.equal(list[0].minimum, 3);
  assert.equal(list[0].belowMinimum, true);

  await inventoryService.updateItem({ itemId: added.item.itemId, minimum: 0 });
  list = await inventoryService.listInventory();
  assert.equal(list[0].minimum, 0);
  assert.equal(list[0].belowMinimum, false);
});

// --- detail & puzzle -------------------------------------------------------

test("detail and puzzle default to empty string on add when not supplied", async () => {
  await freshStore();

  const result = await inventoryService.addItem({ name: "Rope" });
  assert.equal(result.ok, true);
  assert.equal(result.item.detail, "");
  assert.equal(result.item.puzzle, "");
});

test("detail and puzzle round-trip through addItem and listInventory", async () => {
  await freshStore();

  const added = await inventoryService.addItem({
    name: "Combination Padlock",
    detail: "9 paris, 10 tokyo, 10 dubai, 9 beijing",
    puzzle: "World Atlas",
  });
  assert.equal(added.ok, true);
  assert.equal(added.item.detail, "9 paris, 10 tokyo, 10 dubai, 9 beijing");
  assert.equal(added.item.puzzle, "World Atlas");

  const list = await inventoryService.listInventory();
  assert.equal(list[0].detail, "9 paris, 10 tokyo, 10 dubai, 9 beijing");
  assert.equal(list[0].puzzle, "World Atlas");
});

test("detail and puzzle are trimmed on add", async () => {
  await freshStore();

  const result = await inventoryService.addItem({
    name: "Rope",
    detail: "  1 pair (2 keys)  ",
    puzzle: "  Green switches  ",
  });
  assert.equal(result.ok, true);
  assert.equal(result.item.detail, "1 pair (2 keys)");
  assert.equal(result.item.puzzle, "Green switches");
});

test("an over-length detail is rejected with the exact message", async () => {
  await freshStore();

  const longDetail = "x".repeat(inventoryService.MAX_DETAIL_LENGTH + 1);
  const result = await inventoryService.addItem({ name: "Rope", detail: longDetail });
  assert.equal(result.ok, false);
  assert.equal(result.error, "An item detail can be at most 200 characters.");
});

test("an over-length puzzle is rejected with the exact message", async () => {
  await freshStore();

  const longPuzzle = "x".repeat(inventoryService.MAX_PUZZLE_LENGTH + 1);
  const result = await inventoryService.addItem({ name: "Rope", puzzle: longPuzzle });
  assert.equal(result.ok, false);
  assert.equal(result.error, "A puzzle name can be at most 80 characters.");
});

test("updateItem sets detail and puzzle independently without disturbing other fields", async () => {
  await freshStore();

  const added = await inventoryService.addItem({
    name: "Rope",
    roomId: "jackpot",
    quantity: 2,
    status: "ok",
    notes: "spare in the cupboard",
  });

  const withDetail = await inventoryService.updateItem({
    itemId: added.item.itemId,
    detail: "10 (9 wrong size, 3 perfect)",
  });
  assert.equal(withDetail.ok, true);
  assert.equal(withDetail.item.detail, "10 (9 wrong size, 3 perfect)");
  assert.equal(withDetail.item.puzzle, "");
  assert.equal(withDetail.item.quantity, 2);
  assert.equal(withDetail.item.notes, "spare in the cupboard");

  const withPuzzle = await inventoryService.updateItem({
    itemId: added.item.itemId,
    puzzle: "Green switches",
  });
  assert.equal(withPuzzle.ok, true);
  assert.equal(withPuzzle.item.puzzle, "Green switches");
  // Untouched by the second patch.
  assert.equal(withPuzzle.item.detail, "10 (9 wrong size, 3 perfect)");
  assert.equal(withPuzzle.item.quantity, 2);
  assert.equal(withPuzzle.item.notes, "spare in the cupboard");
});

test("updateItem clears detail and puzzle independently when set to empty string", async () => {
  await freshStore();

  const added = await inventoryService.addItem({
    name: "Rope",
    detail: "9 paris, 10 tokyo",
    puzzle: "World Atlas",
  });

  const clearedDetail = await inventoryService.updateItem({
    itemId: added.item.itemId,
    detail: "",
  });
  assert.equal(clearedDetail.ok, true);
  assert.equal(clearedDetail.item.detail, "");
  // puzzle is untouched because it was not present in this patch.
  assert.equal(clearedDetail.item.puzzle, "World Atlas");

  const clearedPuzzle = await inventoryService.updateItem({
    itemId: added.item.itemId,
    puzzle: "",
  });
  assert.equal(clearedPuzzle.ok, true);
  assert.equal(clearedPuzzle.item.puzzle, "");
  assert.equal(clearedPuzzle.item.detail, "");
});

test("updateItem rejects an over-length detail or puzzle with the exact messages", async () => {
  await freshStore();

  const added = await inventoryService.addItem({ name: "Rope" });

  const badDetail = await inventoryService.updateItem({
    itemId: added.item.itemId,
    detail: "x".repeat(inventoryService.MAX_DETAIL_LENGTH + 1),
  });
  assert.equal(badDetail.ok, false);
  assert.equal(badDetail.error, "An item detail can be at most 200 characters.");

  const badPuzzle = await inventoryService.updateItem({
    itemId: added.item.itemId,
    puzzle: "x".repeat(inventoryService.MAX_PUZZLE_LENGTH + 1),
  });
  assert.equal(badPuzzle.ok, false);
  assert.equal(badPuzzle.error, "A puzzle name can be at most 80 characters.");
});

test("a record written straight through sessionStore with no detail/puzzle keys reads back as empty strings", async () => {
  await freshStore();

  // Simulate a record written before this feature existed (or by an import
  // script that never knew about these keys), straight through sessionStore
  // so it genuinely has neither `detail` nor `puzzle` on it.
  await sessionStore.appendInventoryItem(null, {
    itemId: "I001",
    name: "Old Rope",
    roomId: null,
    quantity: 0,
    minimum: 0,
    status: "ok",
    notes: "",
    updatedAt: new Date().toISOString(),
  });

  const list = await inventoryService.listInventory();
  assert.equal(list.length, 1);
  assert.equal(list[0].detail, "");
  assert.equal(list[0].puzzle, "");
});

test("two items with the same name in the same room but different puzzles are still rejected as duplicates", async () => {
  await freshStore();

  await inventoryService.addItem({
    name: "Brass Key",
    roomId: "jackpot",
    puzzle: "World Atlas",
  });
  const result = await inventoryService.addItem({
    name: "Brass Key",
    roomId: "jackpot",
    puzzle: "Green switches",
  });

  assert.equal(result.ok, false);
  assert.match(result.error, /already exists/i);

  const list = await inventoryService.listInventory();
  assert.equal(list.length, 1);
});

// --- link ------------------------------------------------------------------

test("link defaults to empty string on add when not supplied", async () => {
  await freshStore();

  const result = await inventoryService.addItem({ name: "Rope" });
  assert.equal(result.ok, true);
  assert.equal(result.item.link, "");
});

test("link round-trips through addItem and listInventory", async () => {
  await freshStore();

  const added = await inventoryService.addItem({
    name: "Combination Padlock",
    link: "https://www.canva.com/design/ABC/edit",
  });
  assert.equal(added.ok, true);
  assert.equal(added.item.link, "https://www.canva.com/design/ABC/edit");

  const list = await inventoryService.listInventory();
  assert.equal(list[0].link, "https://www.canva.com/design/ABC/edit");
});

test("link is trimmed on add", async () => {
  await freshStore();

  const result = await inventoryService.addItem({
    name: "Rope",
    link: "  https://x.test/a  ",
  });
  assert.equal(result.ok, true);
  assert.equal(result.item.link, "https://x.test/a");
});

test("an over-length link is rejected with the exact message", async () => {
  await freshStore();

  const longLink = "https://x.test/" + "a".repeat(inventoryService.MAX_LINK_LENGTH);
  const result = await inventoryService.addItem({ name: "Rope", link: longLink });
  assert.equal(result.ok, false);
  assert.equal(result.error, "A design link can be at most 500 characters.");
});

test("updateItem sets link without disturbing other fields", async () => {
  await freshStore();

  const added = await inventoryService.addItem({
    name: "Rope",
    roomId: "jackpot",
    quantity: 2,
    status: "ok",
    notes: "spare in the cupboard",
  });

  const withLink = await inventoryService.updateItem({
    itemId: added.item.itemId,
    link: "https://www.canva.com/design/ABC/edit",
  });
  assert.equal(withLink.ok, true);
  assert.equal(withLink.item.link, "https://www.canva.com/design/ABC/edit");
  assert.equal(withLink.item.quantity, 2);
  assert.equal(withLink.item.notes, "spare in the cupboard");
});

test("updateItem clears link when set to empty string", async () => {
  await freshStore();

  const added = await inventoryService.addItem({
    name: "Rope",
    link: "https://www.canva.com/design/ABC/edit",
  });

  const cleared = await inventoryService.updateItem({
    itemId: added.item.itemId,
    link: "",
  });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.item.link, "");
});

test("updateItem rejects an over-length link with the exact message", async () => {
  await freshStore();

  const added = await inventoryService.addItem({ name: "Rope" });

  const badLink = await inventoryService.updateItem({
    itemId: added.item.itemId,
    link: "https://x.test/" + "a".repeat(inventoryService.MAX_LINK_LENGTH),
  });
  assert.equal(badLink.ok, false);
  assert.equal(badLink.error, "A design link can be at most 500 characters.");
});

test("a record written straight through sessionStore with no link key reads back as an empty string", async () => {
  await freshStore();

  // Simulate a record written before this feature existed (or by an import
  // script that never knew about the key), straight through sessionStore so
  // it genuinely has no `link` key at all.
  await sessionStore.appendInventoryItem(null, {
    itemId: "I001",
    name: "Old Rope",
    roomId: null,
    quantity: 0,
    minimum: 0,
    status: "ok",
    notes: "",
    updatedAt: new Date().toISOString(),
  });

  const list = await inventoryService.listInventory();
  assert.equal(list.length, 1);
  assert.equal(list[0].link, "");
});

// A design link is rendered as a clickable anchor on the inventory page, so
// an unvalidated value is a stored-XSS vector: `javascript:`/`data:` URLs
// execute in the page's own origin the next time anyone opens the inventory.
// Each of these must be rejected outright, with the exact same message,
// whatever disguise it wears.
const REJECTED_LINK_ERROR = "A design link must start with http:// or https://.";

test('link "javascript:alert(1)" is rejected', async () => {
  await freshStore();

  const result = await inventoryService.addItem({ name: "Rope", link: "javascript:alert(1)" });
  assert.equal(result.ok, false);
  assert.equal(result.error, REJECTED_LINK_ERROR);
});

test('link "  javascript:alert(1)" (leading spaces) is rejected', async () => {
  await freshStore();

  const result = await inventoryService.addItem({
    name: "Rope",
    link: "  javascript:alert(1)",
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, REJECTED_LINK_ERROR);
});

test('link "JavaScript:alert(1)" (mixed case) is rejected', async () => {
  await freshStore();

  const result = await inventoryService.addItem({ name: "Rope", link: "JavaScript:alert(1)" });
  assert.equal(result.ok, false);
  assert.equal(result.error, REJECTED_LINK_ERROR);
});

test('link "data:text/html,<script>" is rejected', async () => {
  await freshStore();

  const result = await inventoryService.addItem({
    name: "Rope",
    link: "data:text/html,<script>",
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, REJECTED_LINK_ERROR);
});

test('link "//evil.example.com" (protocol-relative) is rejected', async () => {
  await freshStore();

  const result = await inventoryService.addItem({ name: "Rope", link: "//evil.example.com" });
  assert.equal(result.ok, false);
  assert.equal(result.error, REJECTED_LINK_ERROR);
});

test('link "www.example.com" (bare domain, no scheme) is rejected', async () => {
  await freshStore();

  const result = await inventoryService.addItem({ name: "Rope", link: "www.example.com" });
  assert.equal(result.ok, false);
  assert.equal(result.error, REJECTED_LINK_ERROR);
});

test('link "http://x.test/a" is accepted', async () => {
  await freshStore();

  const result = await inventoryService.addItem({ name: "Rope", link: "http://x.test/a" });
  assert.equal(result.ok, true);
  assert.equal(result.item.link, "http://x.test/a");
});

test('link "https://www.canva.com/design/ABC/edit" is accepted', async () => {
  await freshStore();

  const result = await inventoryService.addItem({
    name: "Rope",
    link: "https://www.canva.com/design/ABC/edit",
  });
  assert.equal(result.ok, true);
  assert.equal(result.item.link, "https://www.canva.com/design/ABC/edit");
});

test('link "" (empty string) is accepted', async () => {
  await freshStore();

  const result = await inventoryService.addItem({ name: "Rope", link: "" });
  assert.equal(result.ok, true);
  assert.equal(result.item.link, "");
});

// --- getAlerts -----------------------------------------------------------

test("getAlerts on an empty inventory returns zero counts and empty arrays", async () => {
  await freshStore();

  const alerts = await inventoryService.getAlerts();
  assert.equal(alerts.ok, true);
  assert.deepEqual(alerts.counts, { total: 0, belowMinimum: 0, flagged: 0, reviewDue: 0 });
  assert.deepEqual(alerts.belowMinimum, []);
  assert.deepEqual(alerts.flagged, []);
});

test("getAlerts: counts, both lists, sorting, and an item in both lists", async () => {
  await freshStore();

  // Below minimum only.
  await inventoryService.addItem({
    name: "Zebra Rope",
    roomId: "jackpot",
    quantity: 1,
    minimum: 3,
  });
  // Flagged only (broken, plenty of stock).
  await inventoryService.addItem({
    name: "Anchor Padlock",
    roomId: "jackpot",
    quantity: 10,
    minimum: 0,
    status: "broken",
  });
  // Neither.
  await inventoryService.addItem({
    name: "Middle Key",
    roomId: "jackpot",
    quantity: 10,
    minimum: 2,
  });
  // Both low AND missing.
  await inventoryService.addItem({
    name: "Broken Beacon",
    roomId: "jackpot",
    quantity: 0,
    minimum: 1,
    status: "missing",
  });

  const alerts = await inventoryService.getAlerts();
  assert.equal(alerts.ok, true);
  assert.deepEqual(alerts.counts, { total: 4, belowMinimum: 2, flagged: 2, reviewDue: 0 });

  // belowMinimum sorted by name, case-insensitive: "Broken Beacon" < "Zebra Rope".
  assert.deepEqual(
    alerts.belowMinimum.map((i) => i.name),
    ["Broken Beacon", "Zebra Rope"]
  );
  assert.deepEqual(alerts.belowMinimum[0], {
    itemId: alerts.belowMinimum[0].itemId,
    name: "Broken Beacon",
    roomId: "jackpot",
    quantity: 0,
    minimum: 1,
  });

  // flagged sorted by name, case-insensitive: "Anchor Padlock" < "Broken Beacon".
  assert.deepEqual(
    alerts.flagged.map((i) => i.name),
    ["Anchor Padlock", "Broken Beacon"]
  );
  assert.deepEqual(alerts.flagged[1], {
    itemId: alerts.flagged[1].itemId,
    name: "Broken Beacon",
    roomId: "jackpot",
    status: "missing",
  });

  // "Broken Beacon" legitimately appears in both lists.
  const inBoth = alerts.belowMinimum.some((i) => i.name === "Broken Beacon") &&
    alerts.flagged.some((i) => i.name === "Broken Beacon");
  assert.equal(inBoth, true);
});

// ---------------------------------------------------------------------------
// The inventory review reminder
// ---------------------------------------------------------------------------

test("reviewStatus: no review recorded is not due", () => {
  const status = inventoryService.reviewStatus({ lastReviewedAt: null, reminderMonths: 3 });
  assert.equal(status.due, false);
  assert.equal(status.dueAt, null);
  assert.equal(status.daysSinceReview, null);
  assert.equal(status.daysOverdue, null);
});

test("reviewStatus: not yet due the day before the deadline", () => {
  const review = { lastReviewedAt: "2026-01-15", reminderMonths: 3 };
  const status = inventoryService.reviewStatus(review, new Date(2026, 3, 14));
  assert.equal(status.due, false);
  assert.equal(status.dueAt, "2026-04-15");
  assert.equal(status.daysOverdue, 0);
});

test("reviewStatus: due on the deadline itself", () => {
  const review = { lastReviewedAt: "2026-01-15", reminderMonths: 3 };
  const status = inventoryService.reviewStatus(review, new Date(2026, 3, 15));
  assert.equal(status.due, true);
  assert.equal(status.dueAt, "2026-04-15");
  assert.equal(status.daysOverdue, 0);
});

test("reviewStatus: overdue counts whole days past the deadline", () => {
  const review = { lastReviewedAt: "2026-01-15", reminderMonths: 3 };
  const status = inventoryService.reviewStatus(review, new Date(2026, 3, 20));
  assert.equal(status.due, true);
  assert.equal(status.dueAt, "2026-04-15");
  assert.equal(status.daysOverdue, 5);
});

test("reviewStatus: a month added to the 31st clamps into the shorter month", () => {
  const review = { lastReviewedAt: "2026-01-31", reminderMonths: 1 };
  const status = inventoryService.reviewStatus(review, new Date(2026, 1, 1));
  assert.equal(status.dueAt, "2026-02-28");
});

test("getReview on a fresh store: no date, default reminder, not due", async () => {
  await freshStore();

  const review = await inventoryService.getReview();
  assert.equal(review.ok, true);
  assert.equal(review.lastReviewedAt, null);
  assert.equal(review.reminderMonths, 3);
  assert.equal(review.due, false);
});

test("saveReview patches the date without disturbing the reminder", async () => {
  await freshStore();

  const saved = await inventoryService.saveReview({ lastReviewedAt: "2026-01-15" });
  assert.equal(saved.ok, true);
  assert.equal(saved.lastReviewedAt, "2026-01-15");
  assert.equal(saved.reminderMonths, 3);

  const afterDateOnly = await inventoryService.getReview();
  assert.equal(afterDateOnly.lastReviewedAt, "2026-01-15");
  assert.equal(afterDateOnly.reminderMonths, 3);

  const savedReminder = await inventoryService.saveReview({ reminderMonths: 6 });
  assert.equal(savedReminder.ok, true);
  assert.equal(savedReminder.lastReviewedAt, "2026-01-15");
  assert.equal(savedReminder.reminderMonths, 6);

  const cleared = await inventoryService.saveReview({ lastReviewedAt: null });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.lastReviewedAt, null);
  assert.equal(cleared.reminderMonths, 6);
});

test("saveReview rejects a future date and leaves the stored review untouched", async () => {
  await freshStore();
  await inventoryService.saveReview({ lastReviewedAt: "2026-01-15", reminderMonths: 3 });

  const future = new Date();
  future.setFullYear(future.getFullYear() + 1);
  const futureString = future.toISOString().slice(0, 10);

  const result = await inventoryService.saveReview({ lastReviewedAt: futureString });
  assert.equal(result.ok, false);

  const after = await inventoryService.getReview();
  assert.equal(after.lastReviewedAt, "2026-01-15");
  assert.equal(after.reminderMonths, 3);
});

test("saveReview rejects a date that does not round-trip", async () => {
  await freshStore();
  await inventoryService.saveReview({ lastReviewedAt: "2026-01-15", reminderMonths: 3 });

  const result = await inventoryService.saveReview({ lastReviewedAt: "2026-02-31" });
  assert.equal(result.ok, false);

  const after = await inventoryService.getReview();
  assert.equal(after.lastReviewedAt, "2026-01-15");
});

test("saveReview rejects a non-date string", async () => {
  await freshStore();
  await inventoryService.saveReview({ lastReviewedAt: "2026-01-15", reminderMonths: 3 });

  const result = await inventoryService.saveReview({ lastReviewedAt: "yesterday" });
  assert.equal(result.ok, false);

  const after = await inventoryService.getReview();
  assert.equal(after.lastReviewedAt, "2026-01-15");
});

test("saveReview rejects a reminder outside 1-24 months", async () => {
  await freshStore();
  await inventoryService.saveReview({ lastReviewedAt: "2026-01-15", reminderMonths: 3 });

  for (const badValue of [0, 25, 2.5]) {
    const result = await inventoryService.saveReview({ reminderMonths: badValue });
    assert.equal(result.ok, false, `${badValue} should have been rejected`);
  }

  const after = await inventoryService.getReview();
  assert.equal(after.reminderMonths, 3);
});

test("saveReview accepts a full ISO timestamp and stores just its date", async () => {
  await freshStore();

  const result = await inventoryService.saveReview({
    lastReviewedAt: "2026-01-15T08:30:00.000Z",
  });
  assert.equal(result.ok, true);
  assert.equal(result.lastReviewedAt, "2026-01-15");

  const after = await inventoryService.getReview();
  assert.equal(after.lastReviewedAt, "2026-01-15");
});

test("getAlerts carries the review reminder alongside the existing counts", async () => {
  await freshStore();

  const fresh = await inventoryService.getAlerts();
  assert.equal(fresh.ok, true);
  assert.equal(fresh.counts.reviewDue, 0);
  assert.equal(fresh.review.due, false);

  await inventoryService.saveReview({ lastReviewedAt: "2020-01-01" });

  const overdue = await inventoryService.getAlerts();
  assert.equal(overdue.counts.reviewDue, 1);
  assert.equal(overdue.review.due, true);
  assert.equal(overdue.review.dueAt, "2020-04-01");
});

test("the review file does not masquerade as a room's inventory", async () => {
  await freshStore();

  await inventoryService.saveReview({ lastReviewedAt: "2026-01-15" });

  const roomIds = await sessionStore.listInventoryRoomIds();
  assert.equal(roomIds.includes("_review"), false);
  assert.equal(roomIds.includes("review"), false);
});
