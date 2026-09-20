// test/inventoryAnalytics.test.js
//
// analytics/inventoryAnalytics.js is pure (no fs, no electron, no store), so
// every test here builds its items/events arrays as inline literals and
// passes a fixed `now` — there is nothing to seed on disk and nothing that
// should ever depend on the wall clock.

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const { buildReport, daysBetween } = require("../analytics/inventoryAnalytics.js");

const DAY_MS = 24 * 60 * 60 * 1000;

test("empty input: every count is 0, every average/median is null, nothing is NaN", () => {
  const now = new Date("2026-06-01T00:00:00.000Z");
  const report = buildReport({ items: [], events: [], now });

  assert.equal(report.generatedAt, now.toISOString());

  assert.deepEqual(report.stock, {
    itemCount: 0,
    trackedCount: 0,
    totalUnits: 0,
    belowMinimumCount: 0,
    flaggedCount: 0,
    noMinimumCount: 0,
  });

  assert.deepEqual(report.rooms, []);

  assert.deepEqual(report.staleness, {
    neverUpdatedCount: 0,
    stale90Count: 0,
    stale180Count: 0,
    oldestUpdatedAt: null,
    stalest: [],
  });

  assert.deepEqual(report.replacement, {
    completedSpans: 0,
    averageDays: null,
    medianDays: null,
    openSpans: 0,
    perItem: [],
  });

  assert.deepEqual(report.consumption, {
    windowDays: 90,
    totalDecrease: 0,
    totalIncrease: 0,
    topConsumed: [],
  });

  // Also called with no argument at all — buildReport must tolerate that,
  // not just an explicitly empty object.
  const bare = buildReport();
  assert.equal(typeof bare.generatedAt, "string");
  assert.equal(bare.stock.itemCount, 0);
});

test("stock counts: tracked vs not, below-minimum, flagged, total units", () => {
  const items = [
    { itemId: "I1", name: "A", roomId: "room1", quantity: 5, minimum: 2, status: "ok", belowMinimum: false },
    { itemId: "I2", name: "B", roomId: "room1", quantity: 1, minimum: 2, status: "low", belowMinimum: true },
    { itemId: "I3", name: "C", roomId: null, quantity: 0, minimum: 0, status: "broken", belowMinimum: false },
    { itemId: "I4", name: "D", roomId: "room2", quantity: 3, minimum: 0, status: "missing", belowMinimum: false },
  ];

  const report = buildReport({ items, events: [], now: new Date("2026-06-01T00:00:00.000Z") });

  assert.deepEqual(report.stock, {
    itemCount: 4,
    trackedCount: 2, // I1, I2 have minimum > 0
    totalUnits: 9, // 5 + 1 + 0 + 3
    belowMinimumCount: 1, // only I2's belowMinimum is true
    flaggedCount: 2, // I3 broken, I4 missing
    noMinimumCount: 2, // I3, I4 have minimum 0
  });
});

test("per-room grouping, including the null (venue-wide) bucket, sorted by itemCount desc then roomId", () => {
  const items = [
    { itemId: "I1", name: "A", roomId: "room1", quantity: 5, minimum: 2, status: "ok", belowMinimum: false },
    { itemId: "I2", name: "B", roomId: "room1", quantity: 1, minimum: 2, status: "ok", belowMinimum: true },
    { itemId: "I3", name: "C", roomId: null, quantity: 0, minimum: 0, status: "ok", belowMinimum: false },
    { itemId: "I4", name: "D", roomId: "room2", quantity: 3, minimum: 0, status: "ok", belowMinimum: false },
  ];

  const report = buildReport({ items, events: [], now: new Date("2026-06-01T00:00:00.000Z") });

  assert.deepEqual(report.rooms, [
    { roomId: "room1", itemCount: 2, belowMinimumCount: 1, totalUnits: 6 },
    { roomId: "room2", itemCount: 1, belowMinimumCount: 0, totalUnits: 3 },
    { roomId: null, itemCount: 1, belowMinimumCount: 0, totalUnits: 0 },
  ]);
});

test("staleness buckets (never / 90 / 180) and the stalest-first ordering", () => {
  const now = new Date("2026-06-01T00:00:00.000Z");
  const items = [
    { itemId: "S1", name: "Old", roomId: null, updatedAt: new Date(now.getTime() - 200 * DAY_MS).toISOString() },
    { itemId: "S2", name: "Mid", roomId: null, updatedAt: new Date(now.getTime() - 100 * DAY_MS).toISOString() },
    { itemId: "S3", name: "Fresh", roomId: null, updatedAt: new Date(now.getTime() - 10 * DAY_MS).toISOString() },
    { itemId: "S4", name: "NeverA", roomId: null, updatedAt: null },
    { itemId: "S5", name: "NeverB", roomId: null },
  ];

  const report = buildReport({ items, events: [], now });

  assert.equal(report.staleness.neverUpdatedCount, 2);
  assert.equal(report.staleness.stale90Count, 2); // S1 (200d), S2 (100d)
  assert.equal(report.staleness.stale180Count, 1); // S1 only
  assert.equal(report.staleness.oldestUpdatedAt, items[0].updatedAt);

  assert.equal(report.staleness.stalest.length, 3);
  assert.deepEqual(
    report.staleness.stalest.map((s) => s.itemId),
    ["S1", "S2", "S3"]
  );
  assert.equal(report.staleness.stalest[0].daysSince, 200);
});

test("replacement: a clean single span reports exactly that many days", () => {
  const events = [
    { eventId: "e1", itemId: "R1", itemName: "Spare A", roomId: "room1", at: "2025-12-01T00:00:00.000Z", kind: "quantity", from: 0, to: 5 },
    { eventId: "e2", itemId: "R1", itemName: "Spare A", roomId: "room1", at: "2025-12-01T00:00:00.001Z", kind: "minimum", from: 0, to: 2 },
    // Drop below minimum (5 -> 1, minimum 2): opens a span.
    { eventId: "e3", itemId: "R1", itemName: "Spare A", roomId: "room1", at: "2026-01-01T00:00:00.000Z", kind: "quantity", from: 5, to: 1 },
    // Restocked above minimum (1 -> 5): closes the span, 3.0 days later.
    { eventId: "e4", itemId: "R1", itemName: "Spare A", roomId: "room1", at: "2026-01-04T00:00:00.000Z", kind: "quantity", from: 1, to: 5 },
  ];

  const report = buildReport({ items: [], events, now: new Date("2026-02-01T00:00:00.000Z") });

  assert.equal(report.replacement.completedSpans, 1);
  assert.equal(report.replacement.averageDays, 3.0);
  assert.equal(report.replacement.medianDays, 3.0);
  assert.equal(report.replacement.openSpans, 0);
  assert.deepEqual(report.replacement.perItem, [
    { itemId: "R1", name: "Spare A", roomId: "room1", spans: 1, averageDays: 3.0 },
  ]);
});

test("replacement: two spans on the same item average and median correctly", () => {
  const events = [
    { eventId: "e1", itemId: "R2", itemName: "Spare B", roomId: "room1", at: "2026-02-01T00:00:00.000Z", kind: "quantity", from: 0, to: 10 },
    { eventId: "e2", itemId: "R2", itemName: "Spare B", roomId: "room1", at: "2026-02-01T00:00:00.001Z", kind: "minimum", from: 0, to: 3 },
    // Span 1: below for 2.0 days.
    { eventId: "e3", itemId: "R2", itemName: "Spare B", roomId: "room1", at: "2026-02-02T00:00:00.000Z", kind: "quantity", from: 10, to: 2 },
    { eventId: "e4", itemId: "R2", itemName: "Spare B", roomId: "room1", at: "2026-02-04T00:00:00.000Z", kind: "quantity", from: 2, to: 10 },
    // Span 2: below for 4.0 days.
    { eventId: "e5", itemId: "R2", itemName: "Spare B", roomId: "room1", at: "2026-02-05T00:00:00.000Z", kind: "quantity", from: 10, to: 1 },
    { eventId: "e6", itemId: "R2", itemName: "Spare B", roomId: "room1", at: "2026-02-09T00:00:00.000Z", kind: "quantity", from: 1, to: 8 },
  ];

  const report = buildReport({ items: [], events, now: new Date("2026-03-01T00:00:00.000Z") });

  assert.equal(report.replacement.completedSpans, 2);
  assert.equal(report.replacement.averageDays, 3.0); // (2.0 + 4.0) / 2
  assert.equal(report.replacement.medianDays, 3.0); // mean of the two values
  assert.equal(report.replacement.openSpans, 0);
});

test("replacement: an open span is excluded from the average but still counted", () => {
  const events = [
    { eventId: "e1", itemId: "R3", itemName: "Spare C", roomId: "room1", at: "2026-01-01T00:00:00.000Z", kind: "quantity", from: 0, to: 5 },
    { eventId: "e2", itemId: "R3", itemName: "Spare C", roomId: "room1", at: "2026-01-01T00:00:00.001Z", kind: "minimum", from: 0, to: 2 },
    // Drops below and never recovers before `now`.
    { eventId: "e3", itemId: "R3", itemName: "Spare C", roomId: "room1", at: "2026-03-01T00:00:00.000Z", kind: "quantity", from: 5, to: 1 },
  ];

  const report = buildReport({ items: [], events, now: new Date("2026-03-10T00:00:00.000Z") });

  assert.equal(report.replacement.completedSpans, 0);
  assert.equal(report.replacement.averageDays, null);
  assert.equal(report.replacement.medianDays, null);
  assert.equal(report.replacement.openSpans, 1);
  // An item with zero CLOSED spans has nothing to average, so it is not
  // listed in perItem (there is no averageDays to sort it by).
  assert.deepEqual(report.replacement.perItem, []);
});

test("replacement: raising the minimum alone (no quantity change) opens and can close a span", () => {
  const events = [
    // Quantity fixed at 8 for the item's whole life.
    { eventId: "e1", itemId: "R4", itemName: "Spare D", roomId: "room1", at: "2026-01-10T00:00:00.000Z", kind: "quantity", from: 0, to: 8 },
    { eventId: "e2", itemId: "R4", itemName: "Spare D", roomId: "room1", at: "2026-01-10T00:00:00.001Z", kind: "minimum", from: 0, to: 2 },
    // Minimum raised from 2 to 10 while quantity stays 8: 8 <= 10 is now
    // true, so this alone must open a span even though no quantity event
    // fired here. A naive quantity-events-only replay would see nothing
    // for this item after its seed and would miss this span entirely.
    { eventId: "e3", itemId: "R4", itemName: "Spare D", roomId: "room1", at: "2026-01-15T00:00:00.000Z", kind: "minimum", from: 2, to: 10 },
    // Minimum lowered back to 2: 8 <= 2 is false, closing the span 5.0 days later.
    { eventId: "e4", itemId: "R4", itemName: "Spare D", roomId: "room1", at: "2026-01-20T00:00:00.000Z", kind: "minimum", from: 10, to: 2 },
  ];

  const report = buildReport({ items: [], events, now: new Date("2026-02-01T00:00:00.000Z") });

  assert.equal(report.replacement.completedSpans, 1);
  assert.equal(report.replacement.averageDays, 5.0);
  assert.equal(report.replacement.openSpans, 0);
  assert.deepEqual(report.replacement.perItem, [
    { itemId: "R4", name: "Spare D", roomId: "room1", spans: 1, averageDays: 5.0 },
  ]);
});

test("replacement: perItem is sorted slowest-average-first across multiple items", () => {
  const events = [
    // R1: one 3.0-day span (same shape as the "clean single span" test).
    { eventId: "a1", itemId: "R1", itemName: "Spare A", roomId: "room1", at: "2025-12-01T00:00:00.000Z", kind: "quantity", from: 0, to: 5 },
    { eventId: "a2", itemId: "R1", itemName: "Spare A", roomId: "room1", at: "2025-12-01T00:00:00.001Z", kind: "minimum", from: 0, to: 2 },
    { eventId: "a3", itemId: "R1", itemName: "Spare A", roomId: "room1", at: "2026-01-01T00:00:00.000Z", kind: "quantity", from: 5, to: 1 },
    { eventId: "a4", itemId: "R1", itemName: "Spare A", roomId: "room1", at: "2026-01-04T00:00:00.000Z", kind: "quantity", from: 1, to: 5 },
    // R4: one 5.0-day span (same shape as the "minimum raise" test).
    { eventId: "b1", itemId: "R4", itemName: "Spare D", roomId: "room1", at: "2026-01-10T00:00:00.000Z", kind: "quantity", from: 0, to: 8 },
    { eventId: "b2", itemId: "R4", itemName: "Spare D", roomId: "room1", at: "2026-01-10T00:00:00.001Z", kind: "minimum", from: 0, to: 2 },
    { eventId: "b3", itemId: "R4", itemName: "Spare D", roomId: "room1", at: "2026-01-15T00:00:00.000Z", kind: "minimum", from: 2, to: 10 },
    { eventId: "b4", itemId: "R4", itemName: "Spare D", roomId: "room1", at: "2026-01-20T00:00:00.000Z", kind: "minimum", from: 10, to: 2 },
  ];

  const report = buildReport({ items: [], events, now: new Date("2026-02-01T00:00:00.000Z") });

  assert.equal(report.replacement.completedSpans, 2);
  assert.equal(report.replacement.averageDays, 4.0); // (3.0 + 5.0) / 2
  assert.equal(report.replacement.medianDays, 4.0);
  assert.deepEqual(
    report.replacement.perItem.map((p) => p.itemId),
    ["R4", "R1"] // 5.0 days average first, then 3.0
  );
});

test("consumption: decrease/increase totals, the 90-day window boundary, and a deleted item surviving via itemName", () => {
  const now = new Date("2026-06-01T00:00:00.000Z");
  const windowStart = new Date(now.getTime() - 90 * DAY_MS);

  const events = [
    // Inside the window (89 days back): a decrease of 6, on an item that
    // no longer exists in `items` at all — it must still show up here
    // because consumption reads the event's own denormalised itemName.
    {
      eventId: "c1",
      itemId: "GONE-1",
      itemName: "Deleted Prop",
      roomId: "room1",
      at: new Date(windowStart.getTime() + DAY_MS).toISOString(),
      kind: "quantity",
      from: 10,
      to: 4,
    },
    // Exactly on the window boundary: inclusive, a decrease of 2.
    {
      eventId: "c2",
      itemId: "I2",
      itemName: "Still Here",
      roomId: "room1",
      at: windowStart.toISOString(),
      kind: "quantity",
      from: 5,
      to: 3,
    },
    // Just outside the window: must be excluded entirely.
    {
      eventId: "c3",
      itemId: "I3",
      itemName: "Too Old",
      roomId: "room1",
      at: new Date(windowStart.getTime() - DAY_MS).toISOString(),
      kind: "quantity",
      from: 8,
      to: 2,
    },
    // Inside the window: an increase of 6, must add to totalIncrease only.
    {
      eventId: "c4",
      itemId: "I2",
      itemName: "Still Here",
      roomId: "room1",
      at: new Date(windowStart.getTime() + 2 * DAY_MS).toISOString(),
      kind: "quantity",
      from: 3,
      to: 9,
    },
  ];

  const report = buildReport({ items: [], events, now });

  assert.equal(report.consumption.windowDays, 90);
  assert.equal(report.consumption.totalDecrease, 8); // 6 (c1) + 2 (c2), c3 excluded
  assert.equal(report.consumption.totalIncrease, 6); // c4 only

  const byId = Object.fromEntries(report.consumption.topConsumed.map((r) => [r.itemId, r]));
  assert.equal(byId["GONE-1"].name, "Deleted Prop");
  assert.equal(byId["GONE-1"].unitsUsed, 6);
  assert.equal(byId["GONE-1"].events, 1);
  assert.equal(byId["I2"].unitsUsed, 2);
  assert.ok(!("I3" in byId)); // outside the window, never counted

  // most-used first
  assert.deepEqual(
    report.consumption.topConsumed.map((r) => r.itemId),
    ["GONE-1", "I2"]
  );
});

test("daysBetween: a positive, fractional gap in days; null on unparseable input", () => {
  assert.equal(daysBetween("2026-01-01T00:00:00.000Z", "2026-01-04T00:00:00.000Z"), 3);
  assert.equal(daysBetween("2026-01-04T12:00:00.000Z", "2026-01-01T00:00:00.000Z"), -3.5);
  assert.equal(daysBetween("not a date", "2026-01-01T00:00:00.000Z"), null);
});
