// analytics/inventoryAnalytics.js
//
// THIS FILE IS PURE, in the same sense analyticsService.js is pure: no `fs`,
// no `electron`, no `require` of storage/sessionStore.js or
// analytics/inventoryService.js. It is handed the two journal arrays those
// modules already know how to produce — the decorated items list and the
// raw inventory-events log — and turns them into a single report object.
// Nothing here reads a file and nothing here can throw out past its public
// entry point; `buildReport` always answers with a well-formed object, even
// when it is handed garbage, because a report tab that occasionally throws
// a stack trace at the operator is worse than one that quietly shows zeros.
//
// The one entry point is `buildReport({ items, events, now })`. It is
// synchronous, because everything it needs is already in memory by the time
// the caller has it — there is no reason to make a report generator `async`
// and force every caller (including tests) to deal with a promise for what
// is fundamentally a big pure function over two arrays.
//
// -----------------------------------------------------------------------
// WHY REPLAY THE EVENT LOG INSTEAD OF TRUSTING THE CURRENT ITEM RECORD
// -----------------------------------------------------------------------
//
// The stock/room/staleness sections below are simple aggregates over the
// CURRENT items list — there is nothing to replay, the current numbers are
// the current numbers. The replacement-time metric is different: "how long
// did this item spend below its minimum" is a question about the item's
// HISTORY, and the only history we have is the append-only events log. An
// item can be deleted, renamed, or moved between rooms and the events
// referencing its old itemId are still sitting in the log with the name and
// room denormalised onto them — see the events shape in the task brief. So
// the replay walks events per itemId in chronological order and tracks its
// own running (quantity, minimum) pair rather than ever consulting the
// items list for historical state. The items list is only consulted, at
// the very end of the replay, to decide whether a span that is still open
// belongs to an item that still exists (it does not need to — an open span
// is reported either way, since the shortage is real even if the item was
// since deleted while still short).
//
// -----------------------------------------------------------------------
// THE SUBTLE PART: A MINIMUM CHANGE CAN OPEN OR CLOSE A SPAN ON ITS OWN
// -----------------------------------------------------------------------
//
// belowMinimum is `minimum > 0 && quantity <= minimum` — see
// inventoryService.isBelowMinimum, which this file mirrors rather than
// imports (importing it would pull in inventoryService's own lazy
// `require("../storage/sessionStore.js")` machinery, and this file must
// stay requireable with nothing wired up). Because the rule depends on
// BOTH fields, a `minimum` event can flip `below` even though the
// quantity has not moved at all: raising the reorder point from 2 to 10
// while quantity sits at 8 turns a healthy stock level into a shortage
// with no restock and no consumption having happened. A replay that only
// looks at `quantity` events would miss this transition entirely and
// under-report how often the venue was actually short. So both event
// kinds feed the same running state and the same before/after
// `isBelow` check.
//
// -----------------------------------------------------------------------
// SEEDING THE REPLAY
// -----------------------------------------------------------------------
//
// The log has no explicit "here is where this item started" record other
// than "created" (whose from/to are both null — see the brief). The state
// before the FIRST quantity/minimum event for an item is recoverable from
// that very event's `from` field: a `quantity` event's `from` is the
// quantity immediately before it fired, and a `minimum` event's `from` is
// the minimum immediately before it fired. So the seed rule used below is:
// start both running values at 0, then let the first event(s) that carry
// a `from` for each field establish the true starting value for that
// field before the transition check runs for that event. This means the
// very first quantity/minimum event for an item never itself opens or
// closes a span purely as an artifact of the 0/0 default — it seeds one
// side of the pair and then evaluates the transition using the other
// side's already-known value (0 if genuinely never seen yet, which is
// indistinguishable from "no minimum configured" and is the safe reading:
// an item this file has no minimum history for is not reported as ever
// having been short before its first minimum was ever set).
//
// -----------------------------------------------------------------------
// OPEN SPANS ARE EXCLUDED FROM THE AVERAGE, ON PURPOSE
// -----------------------------------------------------------------------
//
// A span still below minimum at `now` has not finished being a shortage.
// Folding its (so-far) short duration into the average would make an
// item that has been out of stock for six months look like it is being
// replaced quickly, because the clock keeps running past the point where
// the report is generated. Open spans are counted (`openSpans`) so the
// report surfaces "these are still waiting," but they never contribute a
// number to `averageDays`/`medianDays` or to a per-item average.

/** Nothing here is injectable today, but every sibling file in analytics/
 * exposes a `configure()` — including this one keeps the module shape
 * uniform for a caller that walks analytics/*.js generically, and gives
 * this file somewhere to grow into if a future report needs an injectable
 * (a clock, a logger) without changing its public shape. */
function configure() {
  // Intentionally a no-op today. See the comment above.
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const CONSUMPTION_WINDOW_DAYS = 90;
const STALE_SOFT_DAYS = 90;
const STALE_HARD_DAYS = 180;
const STALEST_LIMIT = 5;
const PER_ITEM_LIMIT = 5;
const TOP_CONSUMED_LIMIT = 5;

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function finiteNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** Same rule as inventoryService.isBelowMinimum, reproduced rather than
 * imported — see the file header for why. */
function isBelow(quantity, minimum) {
  if (!(minimum > 0)) return false;
  return quantity <= minimum;
}

/**
 * Days between two Dates (or ISO strings/timestamps `Date` accepts),
 * fractional, positive when `b` is after `a`. `null` when either side does
 * not parse — callers are expected to guard on that rather than let a NaN
 * leak into a sum.
 *
 * @param {Date|string|number} a
 * @param {Date|string|number} b
 * @returns {number|null}
 */
function daysBetween(a, b) {
  const t1 = a instanceof Date ? a.getTime() : new Date(a).getTime();
  const t2 = b instanceof Date ? b.getTime() : new Date(b).getTime();
  if (!Number.isFinite(t1) || !Number.isFinite(t2)) return null;
  return (t2 - t1) / MS_PER_DAY;
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

/** Mean rounded to 1 decimal, or `null` for an empty set. Local to this
 * file (rather than shared with analyticsService's `mean`) because that
 * one rounds to a caller-chosen integer-friendly `decimals` and this
 * report always wants exactly one decimal place for a day count. */
function averageOf(numbers) {
  if (numbers.length === 0) return null;
  const total = numbers.reduce((sum, n) => sum + n, 0);
  return round1(total / numbers.length);
}

/** Usual middle-value median: the arithmetic mean of the two middle values
 * for an even-sized set, matching analyticsService's own convention, but
 * rounded to 1 decimal (a day count, not a whole-second game time) rather
 * than to the nearest integer. `null` for an empty set. */
function medianOf(numbers) {
  if (numbers.length === 0) return null;
  const sorted = [...numbers].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return round1(sorted[middle]);
  return round1((sorted[middle - 1] + sorted[middle]) / 2);
}

function parseDateOrNull(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

// ---------------------------------------------------------------------------
// stock
// ---------------------------------------------------------------------------

function buildStock(items) {
  let totalUnits = 0;
  let trackedCount = 0;
  let belowMinimumCount = 0;
  let flaggedCount = 0;
  let noMinimumCount = 0;

  for (const item of items) {
    const quantity = finiteNumber(item && item.quantity, 0);
    const minimum = finiteNumber(item && item.minimum, 0);
    totalUnits += quantity;
    if (minimum > 0) trackedCount += 1;
    else noMinimumCount += 1;
    // belowMinimum is trusted verbatim off the item — never recomputed —
    // per the task brief; a defensive `=== true` keeps a missing/garbage
    // field from silently counting as "below."
    if (item && item.belowMinimum === true) belowMinimumCount += 1;
    const status = item && item.status;
    if (status === "broken" || status === "missing") flaggedCount += 1;
  }

  return {
    itemCount: items.length,
    trackedCount,
    totalUnits,
    belowMinimumCount,
    flaggedCount,
    noMinimumCount,
  };
}

// ---------------------------------------------------------------------------
// rooms
// ---------------------------------------------------------------------------

function buildRooms(items) {
  const byRoom = new Map();

  for (const item of items) {
    const roomId = item && item.roomId !== undefined ? item.roomId : null;
    let bucket = byRoom.get(roomId);
    if (!bucket) {
      bucket = { roomId, itemCount: 0, belowMinimumCount: 0, totalUnits: 0 };
      byRoom.set(roomId, bucket);
    }
    bucket.itemCount += 1;
    bucket.totalUnits += finiteNumber(item && item.quantity, 0);
    if (item && item.belowMinimum === true) bucket.belowMinimumCount += 1;
  }

  return [...byRoom.values()].sort((a, b) => {
    if (b.itemCount !== a.itemCount) return b.itemCount - a.itemCount;
    // `null` (venue-wide) sorts after every real roomId once itemCount
    // ties, so a tied venue-wide bucket does not jump ahead of named
    // rooms just because `null` compares oddly against a string.
    if (a.roomId === b.roomId) return 0;
    if (a.roomId === null) return 1;
    if (b.roomId === null) return -1;
    return String(a.roomId).localeCompare(String(b.roomId));
  });
}

// ---------------------------------------------------------------------------
// staleness
// ---------------------------------------------------------------------------

function buildStaleness(items, now) {
  let neverUpdatedCount = 0;
  let stale90Count = 0;
  let stale180Count = 0;
  let oldestUpdatedAt = null;
  let oldestTime = Infinity;

  const withAge = [];

  for (const item of items) {
    const updated = parseDateOrNull(item && item.updatedAt);
    if (!updated) {
      neverUpdatedCount += 1;
      continue;
    }
    const daysSince = daysBetween(updated, now);
    if (daysSince === null) {
      neverUpdatedCount += 1;
      continue;
    }
    if (daysSince >= STALE_SOFT_DAYS) stale90Count += 1;
    if (daysSince >= STALE_HARD_DAYS) stale180Count += 1;
    if (updated.getTime() < oldestTime) {
      oldestTime = updated.getTime();
      oldestUpdatedAt = updated.toISOString();
    }
    withAge.push({
      itemId: item.itemId,
      name: item.name,
      roomId: item.roomId !== undefined ? item.roomId : null,
      updatedAt: updated.toISOString(),
      daysSince: round1(daysSince),
    });
  }

  withAge.sort((a, b) => b.daysSince - a.daysSince);

  return {
    neverUpdatedCount,
    stale90Count,
    stale180Count,
    oldestUpdatedAt,
    stalest: withAge.slice(0, STALEST_LIMIT),
  };
}

// ---------------------------------------------------------------------------
// replacement — the event replay
// ---------------------------------------------------------------------------

/**
 * Replays one item's quantity/minimum events in order and returns its
 * closed spans (each `{ days }`) plus whether a span is currently open and,
 * if so, since when. See the file header for the seeding and open-span
 * rules this implements.
 */
function replayItemSpans(itemEvents, now) {
  // Sort defensively by `at` — the journal is append-only and expected to
  // already be chronological, but a replay this load-bearing should not
  // silently produce nonsense spans if two events ever arrive out of
  // order (e.g. a clock skew on write, or a hand-edited journal).
  const sorted = [...itemEvents].sort(
    (a, b) => new Date(a.at).getTime() - new Date(b.at).getTime()
  );

  let quantity = 0;
  let minimum = 0;
  let seededQuantity = false;
  let seededMinimum = false;
  let below = false;
  let spanOpenedAt = null;
  const closedSpans = [];

  for (const event of sorted) {
    const kind = event && event.kind;
    if (kind !== "quantity" && kind !== "minimum") continue;

    // Seed from `from` the first time this field is seen for this item —
    // `from` is the true value the field held immediately before this
    // event, which is the closest thing the log has to a starting point
    // short of a "created" event (whose from/to are both null and so
    // carry no numeric seed at all).
    if (kind === "quantity" && !seededQuantity) {
      const seed = finiteNumber(event.from, 0);
      quantity = seed;
      seededQuantity = true;
    }
    if (kind === "minimum" && !seededMinimum) {
      const seed = finiteNumber(event.from, 0);
      minimum = seed;
      seededMinimum = true;
    }

    // Apply the transition itself.
    if (kind === "quantity") quantity = finiteNumber(event.to, quantity);
    if (kind === "minimum") minimum = finiteNumber(event.to, minimum);

    const nowBelow = isBelow(quantity, minimum);
    const at = event.at;

    if (!below && nowBelow) {
      spanOpenedAt = at;
    } else if (below && !nowBelow) {
      if (spanOpenedAt !== null) {
        const days = daysBetween(spanOpenedAt, at);
        if (days !== null && days >= 0) closedSpans.push({ days: round1(days) });
      }
      spanOpenedAt = null;
    }
    below = nowBelow;
  }

  let openSince = null;
  if (below && spanOpenedAt !== null) {
    openSince = spanOpenedAt;
  }

  return { closedSpans, openSince };
}

function buildReplacement(events, now) {
  const byItem = new Map();

  for (const event of events) {
    if (!event || (event.kind !== "quantity" && event.kind !== "minimum")) continue;
    const itemId = event.itemId;
    if (itemId === undefined || itemId === null || itemId === "") continue;
    let bucket = byItem.get(itemId);
    if (!bucket) {
      bucket = {
        itemId,
        name: event.itemName,
        roomId: event.roomId !== undefined ? event.roomId : null,
        events: [],
      };
      byItem.set(itemId, bucket);
    }
    bucket.events.push(event);
    // Keep the most recent denormalised name/room seen for this item, so
    // an item renamed partway through its history reports under its
    // latest known name rather than its very first one.
    if (event.itemName !== undefined) bucket.name = event.itemName;
    if (event.roomId !== undefined) bucket.roomId = event.roomId;
  }

  let openSpans = 0;
  const allClosedDays = [];
  const perItem = [];

  for (const bucket of byItem.values()) {
    const { closedSpans, openSince } = replayItemSpans(bucket.events, now);
    if (openSince !== null) openSpans += 1;
    if (closedSpans.length > 0) {
      const days = closedSpans.map((s) => s.days);
      allClosedDays.push(...days);
      perItem.push({
        itemId: bucket.itemId,
        name: bucket.name,
        roomId: bucket.roomId,
        spans: closedSpans.length,
        averageDays: averageOf(days),
      });
    }
  }

  perItem.sort((a, b) => {
    const diff = (b.averageDays || 0) - (a.averageDays || 0);
    if (diff !== 0) return diff;
    return String(a.itemId).localeCompare(String(b.itemId));
  });

  return {
    completedSpans: allClosedDays.length,
    averageDays: averageOf(allClosedDays),
    medianDays: medianOf(allClosedDays),
    openSpans,
    perItem: perItem.slice(0, PER_ITEM_LIMIT),
  };
}

// ---------------------------------------------------------------------------
// consumption
// ---------------------------------------------------------------------------

function buildConsumption(events, now) {
  const windowStart = new Date(now.getTime() - CONSUMPTION_WINDOW_DAYS * MS_PER_DAY);
  let totalDecrease = 0;
  let totalIncrease = 0;
  const byItem = new Map();

  for (const event of events) {
    if (!event || event.kind !== "quantity") continue;
    const at = parseDateOrNull(event.at);
    if (!at) continue;
    // Window boundary: inclusive of `windowStart`, and never later than
    // `now` — an event stamped in the future (clock skew, a bad hand
    // edit) should not count toward "the last 90 days."
    if (at.getTime() < windowStart.getTime() || at.getTime() > now.getTime()) continue;

    const from = finiteNumber(event.from, null);
    const to = finiteNumber(event.to, null);
    if (from === null || to === null) continue;

    const itemId = event.itemId;
    let bucket = byItem.get(itemId);
    if (!bucket) {
      bucket = {
        itemId,
        name: event.itemName,
        roomId: event.roomId !== undefined ? event.roomId : null,
        unitsUsed: 0,
        events: 0,
      };
      byItem.set(itemId, bucket);
    }

    if (to < from) {
      const decrease = from - to;
      totalDecrease += decrease;
      bucket.unitsUsed += decrease;
      bucket.events += 1;
    } else if (to > from) {
      totalIncrease += to - from;
    }
  }

  const topConsumed = [...byItem.values()]
    .filter((bucket) => bucket.unitsUsed > 0)
    .sort((a, b) => b.unitsUsed - a.unitsUsed)
    .slice(0, TOP_CONSUMED_LIMIT);

  return {
    windowDays: CONSUMPTION_WINDOW_DAYS,
    totalDecrease,
    totalIncrease,
    topConsumed,
  };
}

// ---------------------------------------------------------------------------
// the public entry point
// ---------------------------------------------------------------------------

/**
 * Builds the full inventory analytics report. Synchronous and pure: no I/O,
 * no throw. A malformed `items`/`events` (not arrays, missing fields) is
 * tolerated by treating missing input as empty rather than raising, because
 * a report screen has no good way to show a stack trace and every number
 * in the shape below has to exist and be finite regardless.
 *
 * @param {{items?: object[], events?: object[], now?: Date}} [input]
 * @returns {object} the report — see the module header / task brief for shape.
 */
function buildReport(input) {
  const payload = input && typeof input === "object" ? input : {};
  const items = asArray(payload.items);
  const events = asArray(payload.events);
  const now = payload.now instanceof Date && !Number.isNaN(payload.now.getTime())
    ? payload.now
    : new Date();

  return {
    generatedAt: now.toISOString(),
    stock: buildStock(items),
    rooms: buildRooms(items),
    staleness: buildStaleness(items, now),
    replacement: buildReplacement(events, now),
    consumption: buildConsumption(events, now),
  };
}

module.exports = {
  configure,
  buildReport,
  daysBetween,
};
