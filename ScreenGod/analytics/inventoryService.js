// analytics/inventoryService.js
//
// The main-process half of the inventory manager (tracking physical
// props/items around an escape-room venue).
//
// THIS IS NOT A SECOND INVENTORY STORE. storage/sessionStore.js already owns
// `inventory.json` (readInventory / appendInventoryItem / updateInventoryItem
// / deleteInventoryItem / nextInventoryId) and remains the only module that
// touches the file. What lives here is the small amount of policy that sits
// above it:
//
//   - a name is required, trimmed, and length-capped;
//   - a duplicate name (case-insensitively, WITHIN the same roomId) is
//     rejected, because two "Brass key" rows in the same room is a
//     data-entry mistake — the same name in two different rooms is
//     legitimate (lots of rooms have their own "Brass key") and must stay
//     allowed;
//   - quantity and status are validated and coerced into the shapes the
//     record actually stores;
//   - id allocation and the append are serialized against each other.
//
// That last point is the only subtle one, and it is the same problem
// staffService solves the same way. `nextInventoryId()` and
// `appendInventoryItem()` are two separate trips through sessionStore's write
// queue, so two clients adding an item at the same moment could both read
// "I003" and the second append would then throw on the duplicate id.
// sessionStore.runExclusive() cannot be used to bracket them - appendInventoryItem()
// goes through that same queue internally and would deadlock waiting on its
// own caller. So this module keeps its own one-deep promise chain over the
// compound operation, and retries once on the duplicate-id error in case a
// write arrived from outside it.
//
// Follows the lazy/injectable pattern the rest of analytics/ uses: nothing
// Electron-flavoured is required at load time, and `configure({ store })`
// lets the test suite point the whole thing at a temp folder.

const MAX_ITEM_NAME_LENGTH = 80;
const MAX_NOTES_LENGTH = 500;
// The venue's existing spreadsheet does not keep a single spare count for
// every row - entries like "9 paris, 10 tokyo, 10 dubai, 9 beijing" or
// "10 (9 wrong size, 3 perfect)" are a breakdown, not a number. `quantity`
// stays a strict integer so the low-stock rule and every analytics figure
// keep working, but that breakdown still needs somewhere to live instead of
// being thrown away on import - `detail` is that somewhere. It is free text,
// never parsed and never compared against anything; it exists purely for a
// human reading the row.
const MAX_DETAIL_LENGTH = 200;
// The venue organises props by the puzzle they belong to ("World Atlas",
// "Green switches") because that is how staff actually think about a room's
// contents, not just by a flat item list. It is optional because venue-wide
// stock (padlocks, batteries, ...) does not belong to any one puzzle.
const MAX_PUZZLE_LENGTH = 80;
// `link` points at the prop's design/artwork file (a Canva board, a Drive
// folder, whatever the venue's designer used) so whoever is restocking can
// open the print straight from the row instead of hunting for it. It is
// optional for the same reason `detail` and `puzzle` are - most rows
// predate it - and it is capped for the same reason every free-text field
// here is capped: a database record is not an unbounded text file. The
// value's CONTENT is additionally restricted below, in validateLink() -
// that restriction is a security boundary, not a length concern, and lives
// with the function that enforces it rather than up here.
const MAX_LINK_LENGTH = 500;
const INVENTORY_STATUSES = Object.freeze(["ok", "low", "broken", "missing"]);

let storeOverride = null;
let logger = console;

/**
 * @param {{store?: object|null, logger?: object|null}} [options]
 */
function configure(options = {}) {
  if ("store" in options) storeOverride = options.store || null;
  if ("logger" in options) logger = options.logger || console;
}

function getStore() {
  if (storeOverride) return storeOverride;
  // Lazy: sessionStore reaches path.js -> Electron `app` only when it must.
  return require("../storage/sessionStore.js");
}

// One in-process chain over "allocate an id then append", so two adds cannot
// both claim the same id. Kept alive across a rejection.
let addChain = Promise.resolve();

function serialize(task) {
  const result = addChain.then(() => task());
  addChain = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

/**
 * @returns {Promise<object[]>} every inventory item, sorted by name, each
 * decorated with a computed `belowMinimum` and a numeric `minimum`.
 *
 * Both of those are DERIVED, never stored: `belowMinimum` never exists in
 * the journal (isBelowMinimum recomputes it from quantity/minimum every
 * time), and `minimum` is normalised here purely for the caller's
 * convenience so a record written before this feature existed (no
 * `minimum` key at all) reads back as `minimum: 0` instead of `undefined`.
 * `detail`, `puzzle` and `link` get the same defensive treatment for the
 * same reason: they postdate plenty of existing rows, and a record written
 * straight through sessionStore (an import script, say) will not have any
 * of those keys at all. The UI should never have to special-case
 * `undefined` on top of the empty string it already handles.
 * Returning a shallow copy of each item (rather than the item itself) means
 * a caller that echoes a whole decorated item back into updateItem cannot
 * round-trip `belowMinimum` into the file — updateItem only ever reads the
 * specific fields it validates out of its input, so the extra key would
 * just be ignored, but returning copies here is the belt to that braces.
 */
async function listInventory() {
  // Every room's file plus the venue one. The page shows a tab per room, but it
  // gets the whole venue's stock in one reply and splits it client-side: the
  // alert bell and the analytics panel are both venue-wide, so a per-room fetch
  // would mean three or four round trips to answer one question.
  const items = await getStore().readAllInventory();
  return [...items]
    .sort((a, b) =>
      normalizeName(a.name).localeCompare(normalizeName(b.name), undefined, {
        sensitivity: "base",
      })
    )
    .map((item) => {
      const minimum = Number(item.minimum) || 0;
      const detail = item.detail === undefined || item.detail === null ? "" : item.detail;
      const puzzle = item.puzzle === undefined || item.puzzle === null ? "" : item.puzzle;
      const link = item.link === undefined || item.link === null ? "" : item.link;
      const decorated = { ...item, minimum, detail, puzzle, link };
      decorated.belowMinimum = isBelowMinimum(decorated);
      return decorated;
    });
}

function normalizeName(value) {
  return String(value === null || value === undefined ? "" : value)
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * `null` means venue-wide / not tied to a room. An empty string is the same
 * thing spelled differently, so it collapses to `null` too.
 */
function normalizeRoomId(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Validates and coerces a quantity. Returns `{ ok, value }` or `{ ok, error }`
 * so callers never have to parse a message to tell success from failure.
 */
function parseQuantity(value) {
  const quantity = typeof value === "string" ? Number(value.trim()) : Number(value);
  if (!Number.isFinite(quantity) || !Number.isInteger(quantity) || quantity < 0) {
    return { ok: false, error: "Quantity must be a whole number of 0 or more." };
  }
  return { ok: true, value: quantity };
}

/**
 * Same coercion as `parseQuantity` (whole numbers, 0 or more, strings
 * trimmed and numified) but with its own error message, because the two
 * fields fail for different reasons in an operator's head: a bad quantity is
 * a stock-count typo, a bad minimum is a policy typo, and the modal needs to
 * point at the right field.
 */
function parseMinimum(value) {
  const minimum = typeof value === "string" ? Number(value.trim()) : Number(value);
  if (!Number.isFinite(minimum) || !Number.isInteger(minimum) || minimum < 0) {
    return { ok: false, error: "A minimum must be a whole number of 0 or more." };
  }
  return { ok: true, value: minimum };
}

// THE single definition of "is this item running low." Both the rooms-page
// bell and the inventory page's own badges are expected to read this via the
// service (listInventory's `belowMinimum` or getAlerts()) rather than
// re-deriving it, so the rule only ever needs to be right in one place.
//
// Two decisions here that will look like bugs to a future reader and are not:
//
//   (a) minimum <= 0 opts an item OUT of the alert, it does not mean "warn
//       when it hits zero." Every item that existed before this feature has
//       no minimum set, and defaults to 0 (see parseMinimum / listInventory).
//       If 0 meant "alert at zero" then the day this feature ships, every
//       empty pre-existing slot starts flagging whether or not anyone ever
//       asked for that — and an alert list that is wrong on day one is an
//       alert list nobody trusts, and therefore nobody reads, from then on.
//       So "no minimum configured" and "alert disabled" are the same state,
//       and only a deliberately-set minimum of 1 or more turns the rule on.
//
//   (b) the comparison is quantity <= minimum, not quantity < minimum. A
//       minimum is a REORDER POINT, not a "you have run out" trip wire: if
//       the rule is "keep at least 3 spare batteries," then the moment you
//       are down to exactly 3 is precisely when you should be ordering more,
//       not the moment after the last one is gone. Using `<` would silently
//       delay every alert by one unit and defeat the point of setting a
//       reorder level at all.
function isBelowMinimum(item) {
  const minimum = Number(item && item.minimum) || 0;
  if (minimum <= 0) return false;
  return Number(item && item.quantity) <= minimum;
}

function normalizeNotes(value) {
  return String(value === null || value === undefined ? "" : value).trim();
}

// `detail` and `puzzle` get exactly the same treatment as notes - trim,
// default to "" - so they reuse normalizeNotes rather than each getting a
// same-body function with a different name. Neither field collapses
// internal whitespace the way normalizeName does: a detail breakdown like
// "9 paris, 10 tokyo" and a puzzle name are read as free text, not matched
// against anything, so there is nothing for extra spacing to break.
const normalizeDetail = normalizeNotes;
const normalizePuzzle = normalizeNotes;
// Same trim-and-default-to-"" treatment again - the CONTENT restriction on a
// link lives in validateLink() below, not here, so that "what does an empty
// value collapse to" and "what makes a non-empty value acceptable" stay two
// separate, separately-testable questions.
const normalizeLink = normalizeNotes;

// THIS IS AN XSS GUARD, NOT A FORMATTING PREFERENCE. Do not relax it later to
// "be helpful" about bare domains or protocol-relative URLs.
//
// `link` is operator-entered free text that the inventory page renders as a
// clickable anchor so restocking staff can jump to a prop's design/artwork
// file. An anchor's href is not inert: `javascript:...` executes in the
// page's own origin the moment someone clicks it, and a `data:text/html,...`
// href can do the same via a same-origin navigation. Either one stored here
// today runs in whatever session opens the inventory page next - there is no
// second chance to catch it once it is on disk. So a non-empty value MUST
// match `^https?://` and nothing else qualifies: not a protocol-relative
// `//host` (still resolves to a URL a browser will fetch), not a bare
// `www.example.com` (inviting either of the above by omission), and
// certainly not `javascript:`, `data:`, `vbscript:` or `file:`.
//
// The match runs on the TRIMMED, LOWERCASED value, because case is not a
// defense (`JavaScript:alert(1)` is exactly as dangerous as `javascript:`)
// and because leading whitespace plus embedded control characters are a
// known bypass for scheme sniffing in some consumers of a URL. So ASCII
// control characters (U+0000-U+001F and U+007F) are stripped from a COPY of
// the value first; if that strip changed anything, the value is REJECTED
// outright rather than saved in its sanitised form - a value that only
// becomes a valid link after silently deleting characters from it is a
// smuggling attempt, not a typo, and sanitising it would still let the
// bypass through under a different guise next time.
function isValidDesignLink(value) {
  const lowered = value.toLowerCase();
  // The class below is written with ESCAPES, never with the literal
  // control characters it matches. Pasting the raw bytes in works, and was
  // how this line first arrived, but it puts a NUL byte into the source: the
  // file stops being text, `grep` reports "binary file matches" or silently
  // finds nothing at all, and the next person to search this codebase for
  // `isValidDesignLink` does not find it. analytics/analyticsService.js in
  // this same folder already has that problem and is a nuisance to work on
  // because of it.
  const stripped = lowered.replace(/[\x00-\x1f\x7f]/g, "");
  if (stripped !== lowered) return false;
  return /^https?:\/\//.test(stripped);
}

/**
 * Validates a trimmed `link` value. Returns `{ ok: true }` or
 * `{ ok: false, error }`, matching the shape of parseQuantity/parseMinimum.
 * Length is checked before content, so a too-long value always reports the
 * length problem even if it also happens to fail the scheme check.
 */
function validateLink(value) {
  if (value === "") return { ok: true };
  if (value.length > MAX_LINK_LENGTH) {
    return {
      ok: false,
      error: `A design link can be at most ${MAX_LINK_LENGTH} characters.`,
    };
  }
  if (!isValidDesignLink(value)) {
    return {
      ok: false,
      error: "A design link must start with http:// or https://.",
    };
  }
  return { ok: true };
}

/**
 * Find an existing item with the same name (case-insensitively) in the same
 * room, excluding `excludeItemId` (used by updateItem so an item does not
 * clash with itself).
 *
 * Deliberately blind to `puzzle`: two props named "Brass key" in the same
 * room are still the same data-entry collision even if one is filed under
 * "World Atlas" and the other under no puzzle at all. Puzzle is how staff
 * organise the view, not part of what makes an item's identity unique - a
 * future reader should not "fix" this by adding puzzle into the comparison.
 */
function findNameClash(items, name, roomId, excludeItemId) {
  const normalized = name.toLowerCase();
  return items.find(
    (item) =>
      item.itemId !== excludeItemId &&
      normalizeRoomId(item.roomId) === roomId &&
      normalizeName(item.name).toLowerCase() === normalized
  );
}

// ---------------------------------------------------------------------------
// The change log
// ---------------------------------------------------------------------------
//
// Every quantity, minimum and status change is appended to the inventoryEvents
// journal, because the questions the venue actually wants answered - how long
// does a spare sit below its minimum before someone restocks it, which props
// do we burn through - are questions about CHANGE, and the inventory journal
// only ever holds the present. Overwriting `updatedAt` on each save throws
// away exactly the information those numbers are made of.
//
// THE LOG NEVER GATES THE WRITE. This mirrors how finalize-session attaches
// its workbook export after the journal write (ipc/sessionHandlers.js): the
// inventory record is the thing that matters and is already safely on disk by
// the time anything here runs, so a failure to log must never turn a saved
// change into an error the operator has to re-attempt. `recordEvents` cannot
// throw and cannot reject - the worst it can do is leave a gap in the history,
// which costs a slightly less accurate average. Losing the operator's edit
// because the log was busy would cost the actual data.
//
// Events are written one at a time and in field order rather than batched,
// because a single edit can change several fields at once and the analytics
// replay needs each transition separately to know which one pushed an item
// below its minimum.

/**
 * @param {object} item the record AFTER the change, for its name and room.
 * @param {Array<{kind: string, from: *, to: *}>} changes
 * @returns {Promise<void>} always resolves.
 */
async function recordEvents(item, changes) {
  if (!item || !item.itemId || !changes || changes.length === 0) return;

  const store = getStore();
  const at = new Date().toISOString();

  for (const change of changes) {
    try {
      const eventId = await store.nextInventoryEventId();
      await store.appendInventoryEvent({
        eventId,
        itemId: item.itemId,
        // Copied, not referenced - see the journal's own section comment. The
        // history of a prop has to stay readable after it is renamed, moved
        // to another room, or retired altogether.
        itemName: item.name,
        roomId: normalizeRoomId(item.roomId),
        at,
        kind: change.kind,
        from: change.from,
        to: change.to,
      });
    } catch (error) {
      logger.error?.("[inventory] Could not log a change:", error);
      return;
    }
  }
}

/**
 * Which fields a patch actually moved. Compared against the record as it was,
 * so re-saving a dialog without touching anything logs nothing - otherwise
 * every time someone opened an item to look at it, the history would gain a
 * change that never happened and "last restocked" would drift meaningless.
 *
 * Deliberately only ["quantity", "minimum", "status"]. `name`, `roomId`,
 * `notes`, `detail`, `puzzle` and `link` are descriptive - renaming an item,
 * moving it to another room, editing its free-text breakdown, or pointing it
 * at a different design file is not a stock movement, and the analytics
 * span-replay only knows how to make sense of quantity/minimum/status
 * transitions. Logging the descriptive fields would put non-stock edits into
 * the journal that replay would then have to learn to skip.
 */
function diffForLog(previous, next) {
  const changes = [];
  for (const kind of ["quantity", "minimum", "status"]) {
    const from = previous[kind];
    const to = next[kind];
    if (from !== to) changes.push({ kind, from: from === undefined ? null : from, to });
  }
  return changes;
}

/**
 * Which file an item currently lives in.
 *
 * The page sends only an itemId when it edits or removes something, and that
 * is deliberate - a client that had to name the file would be a client that
 * could name the WRONG file, and the id is the only thing it can be sure of.
 * So the lookup happens here, by scanning each room's journal in turn.
 *
 * `roomId: null` (venue-wide stock - padlocks and the like, which belong to no
 * one room) is a real bucket with its own file, not a missing value, so it is
 * included in the scan like any other.
 *
 * @returns {Promise<{roomId: string|null, item: object}|null>}
 */
async function locateItem(store, itemId) {
  for (const roomId of await store.listInventoryRoomIds()) {
    const items = await store.readInventory(roomId);
    const item = items.find((candidate) => candidate.itemId === itemId);
    if (item) return { roomId, item };
  }
  return null;
}

/**
 * Add an inventory item. Answers with a result object rather than throwing,
 * because the caller is a modal that has to show the reason on screen.
 *
 * @param {{name?: string, roomId?: string|null, quantity?: number|string,
 *           detail?: string, minimum?: number|string, status?: string,
 *           notes?: string, puzzle?: string, link?: string}} input
 * @returns {Promise<{ok: boolean, item?: object, error?: string}>}
 */
function addItem(input) {
  const payload = input && typeof input === "object" ? input : {};
  const name = normalizeName(payload.name);
  const roomId = normalizeRoomId(payload.roomId);
  const status = payload.status === undefined ? "ok" : String(payload.status).trim();
  const notes = normalizeNotes(payload.notes);
  const detail = normalizeDetail(payload.detail);
  const puzzle = normalizePuzzle(payload.puzzle);
  const link = normalizeLink(payload.link);

  if (!name) {
    return Promise.resolve({ ok: false, error: "An item name is required." });
  }
  if (name.length > MAX_ITEM_NAME_LENGTH) {
    return Promise.resolve({
      ok: false,
      error: `An item name can be at most ${MAX_ITEM_NAME_LENGTH} characters.`,
    });
  }
  if (notes.length > MAX_NOTES_LENGTH) {
    return Promise.resolve({
      ok: false,
      error: `Notes can be at most ${MAX_NOTES_LENGTH} characters.`,
    });
  }
  if (detail.length > MAX_DETAIL_LENGTH) {
    return Promise.resolve({
      ok: false,
      error: `An item detail can be at most ${MAX_DETAIL_LENGTH} characters.`,
    });
  }
  if (puzzle.length > MAX_PUZZLE_LENGTH) {
    return Promise.resolve({
      ok: false,
      error: `A puzzle name can be at most ${MAX_PUZZLE_LENGTH} characters.`,
    });
  }
  const linkResult = validateLink(link);
  if (!linkResult.ok) {
    return Promise.resolve({ ok: false, error: linkResult.error });
  }
  if (!INVENTORY_STATUSES.includes(status)) {
    return Promise.resolve({
      ok: false,
      error: `Status must be one of: ${INVENTORY_STATUSES.join(", ")}.`,
    });
  }
  const quantityResult = parseQuantity(
    payload.quantity === undefined ? 0 : payload.quantity
  );
  if (!quantityResult.ok) {
    return Promise.resolve({ ok: false, error: quantityResult.error });
  }
  const minimumResult = parseMinimum(
    payload.minimum === undefined ? 0 : payload.minimum
  );
  if (!minimumResult.ok) {
    return Promise.resolve({ ok: false, error: minimumResult.error });
  }

  return serialize(async () => {
    const store = getStore();

    // Only this room's file. A name is allowed to repeat across rooms - the
    // Jackpot safe key and the Gold Heist safe key are different keys - so
    // scanning the whole venue here would reject legitimate entries.
    const existing = await store.readInventory(roomId);
    const clash = findNameClash(existing, name, roomId, null);
    if (clash) {
      return {
        ok: false,
        error: `"${name}" already exists in this room.`,
      };
    }

    const record = {
      name,
      roomId,
      quantity: quantityResult.value,
      detail,
      minimum: minimumResult.value,
      status,
      notes,
      puzzle,
      link,
      updatedAt: new Date().toISOString(),
    };

    // One retry: another process (or a hand-edited file) could have claimed
    // the id between the read and the append.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const itemId = await store.nextInventoryId();
      try {
        const item = await store.appendInventoryItem(roomId, { itemId, ...record });
        // "created" carries null on both sides: there is no previous value to
        // compare against, and the analytics replay uses it purely as the
        // point where an item's timeline starts.
        await recordEvents(item, [{ kind: "created", from: null, to: null }]);
        return { ok: true, item };
      } catch (error) {
        if (attempt === 1 || !/already exists/i.test(String(error && error.message))) {
          logger.error?.("[inventory] Could not add item:", error);
          return { ok: false, error: "The inventory item could not be saved." };
        }
      }
    }

    return { ok: false, error: "The inventory item could not be saved." };
  }).catch((error) => {
    logger.error?.("[inventory] Could not add item:", error);
    return { ok: false, error: "The inventory item could not be saved." };
  });
}

/**
 * Update an inventory item. Only the fields actually present in `input` are
 * validated and applied — the rest of the record is left exactly as it was.
 *
 * @param {{itemId?: string, name?: string, roomId?: string|null,
 *           quantity?: number|string, detail?: string, minimum?: number|string,
 *           status?: string, notes?: string, puzzle?: string, link?: string}} input
 * @returns {Promise<{ok: boolean, item?: object, error?: string}>}
 */
async function updateItem(input) {
  const payload = input && typeof input === "object" ? input : {};
  const itemId = String(payload.itemId || "").trim();

  if (!itemId) {
    return { ok: false, error: "An inventory item is required." };
  }

  const patch = {};

  if ("name" in payload) {
    const name = normalizeName(payload.name);
    if (!name) {
      return { ok: false, error: "An item name is required." };
    }
    if (name.length > MAX_ITEM_NAME_LENGTH) {
      return {
        ok: false,
        error: `An item name can be at most ${MAX_ITEM_NAME_LENGTH} characters.`,
      };
    }
    patch.name = name;
  }

  if ("roomId" in payload) {
    patch.roomId = normalizeRoomId(payload.roomId);
  }

  if ("quantity" in payload) {
    const quantityResult = parseQuantity(payload.quantity);
    if (!quantityResult.ok) {
      return { ok: false, error: quantityResult.error };
    }
    patch.quantity = quantityResult.value;
  }

  if ("minimum" in payload) {
    const minimumResult = parseMinimum(payload.minimum);
    if (!minimumResult.ok) {
      return { ok: false, error: minimumResult.error };
    }
    patch.minimum = minimumResult.value;
  }

  if ("status" in payload) {
    const status = String(payload.status).trim();
    if (!INVENTORY_STATUSES.includes(status)) {
      return {
        ok: false,
        error: `Status must be one of: ${INVENTORY_STATUSES.join(", ")}.`,
      };
    }
    patch.status = status;
  }

  if ("notes" in payload) {
    const notes = normalizeNotes(payload.notes);
    if (notes.length > MAX_NOTES_LENGTH) {
      return {
        ok: false,
        error: `Notes can be at most ${MAX_NOTES_LENGTH} characters.`,
      };
    }
    patch.notes = notes;
  }

  if ("detail" in payload) {
    const detail = normalizeDetail(payload.detail);
    if (detail.length > MAX_DETAIL_LENGTH) {
      return {
        ok: false,
        error: `An item detail can be at most ${MAX_DETAIL_LENGTH} characters.`,
      };
    }
    patch.detail = detail;
  }

  if ("puzzle" in payload) {
    const puzzle = normalizePuzzle(payload.puzzle);
    if (puzzle.length > MAX_PUZZLE_LENGTH) {
      return {
        ok: false,
        error: `A puzzle name can be at most ${MAX_PUZZLE_LENGTH} characters.`,
      };
    }
    patch.puzzle = puzzle;
  }

  if ("link" in payload) {
    const link = normalizeLink(payload.link);
    const linkResult = validateLink(link);
    if (!linkResult.ok) {
      return { ok: false, error: linkResult.error };
    }
    patch.link = link;
  }

  try {
    const store = getStore();

    const found = await locateItem(store, itemId);
    if (!found) {
      return { ok: false, error: "That inventory item no longer exists." };
    }
    const { roomId: currentRoomId, item: current } = found;

    const nextName = "name" in patch ? patch.name : current.name;
    const nextRoomId = "roomId" in patch ? patch.roomId : normalizeRoomId(current.roomId);
    const isMove = nextRoomId !== currentRoomId;

    // The duplicate check runs against the file the item is HEADING FOR, which
    // on a move is not the one it is in. Checking the source instead would let
    // a prop move into a room that already has one of the same name.
    const neighbours = await store.readInventory(nextRoomId);
    const clash = findNameClash(neighbours, nextName, nextRoomId, itemId);
    if (clash) {
      return {
        ok: false,
        error: `"${nextName}" already exists in this room.`,
      };
    }

    // Captured BEFORE the write, because the store merges in place and
    // afterwards there is nothing left to compare against.
    const changes = diffForLog(current, { ...current, ...patch });
    patch.updatedAt = new Date().toISOString();

    if (!isMove) {
      const item = await store.updateInventoryItem(currentRoomId, itemId, patch);
      await recordEvents(item, changes);
      return { ok: true, item };
    }

    // A MOVE BETWEEN FILES.
    //
    // APPEND FIRST, DELETE SECOND, and never the other way round. Two files
    // cannot be written atomically, so there is a window where the machine can
    // stop between the two steps, and the two orderings fail very differently:
    // appending first can leave the prop listed in two rooms, which is visible
    // on screen and fixable in one click; deleting first can leave it in none,
    // which is a record the venue simply no longer has and no amount of staring
    // at the page will recover.
    //
    // THE ID IS CARRIED ACROSS UNCHANGED. Every figure on the analytics panel
    // is a replay of inventory-events.json keyed by itemId, so a prop handed a
    // fresh id on the way to another room would arrive with no history at all -
    // "we have replaced this six times" would silently become "never", with
    // nothing on screen admitting the number had been reset.
    const moved = { ...current, ...patch, itemId };
    await store.appendInventoryItem(nextRoomId, moved);

    try {
      await store.deleteInventoryItem(currentRoomId, itemId);
    } catch (error) {
      // The prop is now in both files. Say so plainly rather than reporting a
      // failure: the move DID happen, and the operator needs to know there is a
      // stale copy to remove rather than being told to try again.
      logger.error?.(
        `[inventory] ${itemId} was copied to its new room but the old copy could not be removed:`,
        error
      );
      return {
        ok: false,
        item: moved,
        error:
          "The item was moved, but the copy in its old room could not be removed. " +
          "Delete it there by hand.",
      };
    }

    await recordEvents(moved, changes);
    return { ok: true, item: moved };
  } catch (error) {
    logger.error?.("[inventory] Could not update item:", error);
    return { ok: false, error: "The inventory item could not be updated." };
  }
}

/**
 * Remove an inventory item outright. Unlike staff, inventory items are not
 * historic records anything else refers back to, so a real delete is safe —
 * see storage/sessionStore.js's Inventory section comment for why.
 *
 * @param {{itemId?: string}|string} input
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
async function removeItem(input) {
  const itemId = String(
    (typeof input === "string" ? input : input && input.itemId) || ""
  ).trim();

  if (!itemId) {
    return { ok: false, error: "An inventory item is required." };
  }

  try {
    const store = getStore();

    // Locate first, for two reasons. The obvious one: with a file per room the
    // delete needs to know which file. The less obvious one: once the record is
    // gone there is no name or room left to stamp onto the "removed" event, and
    // an unnamed entry in the history is one nobody can act on later.
    const found = await locateItem(store, itemId);
    if (!found) {
      return { ok: false, error: "That inventory item no longer exists." };
    }

    const removed = await store.deleteInventoryItem(found.roomId, itemId);
    if (!removed) {
      return { ok: false, error: "That inventory item no longer exists." };
    }
    await recordEvents(found.item, [{ kind: "removed", from: null, to: null }]);
    return { ok: true };
  } catch (error) {
    logger.error?.("[inventory] Could not remove item:", error);
    return { ok: false, error: "The inventory item could not be removed." };
  }
}

// ---------------------------------------------------------------------------
// The inventory review reminder
// ---------------------------------------------------------------------------
//
// A venue-wide (not per-room, not per-item) date recording when someone last
// walked the whole inventory list end to end, plus how many months may pass
// before that is due again. Stored separately from any item's own record
// (storage/sessionStore.js's inventory-_review.json) because it describes the
// LIST, not a prop on it.
const DEFAULT_REVIEW_REMINDER_MONTHS = 3;
const MIN_REVIEW_REMINDER_MONTHS = 1;
const MAX_REVIEW_REMINDER_MONTHS = 24;

function startOfLocalDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function formatDateOnly(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * `lastReviewedAt` is a DATE-ONLY string ("YYYY-MM-DD"), matching what an
 * `<input type="date">` on the page produces - storing a full timestamp
 * would drift a day across timezones the moment the venue's PC and a
 * browser reading it at gone 11pm disagree about what "today" is.
 *
 * A full ISO timestamp is still accepted, and truncated to its date-only
 * prefix, but ONLY when that prefix itself looks like a date - anything
 * else is a caller mistake, not something to guess at.
 *
 * @returns {{ok: true, value: string|null}|{ok: false, error: string}}
 */
function parseReviewDate(value) {
  if (value === null || value === undefined || value === "") {
    return { ok: true, value: null };
  }

  const raw = String(value);
  const prefix = raw.slice(0, 10);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(prefix);
  if (!match) {
    return { ok: false, error: "The review date must be a real date." };
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day);
  // A date that does not round-trip (2026-02-31 rolls over to March in JS's
  // Date arithmetic) is rejected rather than silently normalised.
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return { ok: false, error: "The review date must be a real date." };
  }

  if (date.getTime() > startOfLocalDay(new Date()).getTime()) {
    return { ok: false, error: "The review date cannot be in the future." };
  }

  return { ok: true, value: prefix };
}

/**
 * @returns {{ok: true, value: number}|{ok: false, error: string}}
 */
function parseReminderMonths(value) {
  if (value === undefined) {
    return { ok: true, value: DEFAULT_REVIEW_REMINDER_MONTHS };
  }
  const months = typeof value === "string" ? Number(value.trim()) : Number(value);
  if (
    !Number.isFinite(months) ||
    !Number.isInteger(months) ||
    months < MIN_REVIEW_REMINDER_MONTHS ||
    months > MAX_REVIEW_REMINDER_MONTHS
  ) {
    return {
      ok: false,
      error: `The reminder must be between ${MIN_REVIEW_REMINDER_MONTHS} and ${MAX_REVIEW_REMINDER_MONTHS} months.`,
    };
  }
  return { ok: true, value: months };
}

/**
 * A local-midnight Date `months` after a "YYYY-MM-DD" string, clamping the
 * day into whatever the target month actually has - 31 Jan + 1 month lands
 * on 28/29 Feb, not an overflowed 3 Mar.
 * @returns {Date}
 */
function addMonths(dateOnlyString, months) {
  const [year, month, day] = dateOnlyString.split("-").map(Number);
  const targetMonthIndex = month - 1 + months;
  const daysInTargetMonth = new Date(year, targetMonthIndex + 1, 0).getDate();
  return new Date(year, targetMonthIndex, Math.min(day, daysInTargetMonth));
}

/**
 * Pure - given the stored review settings (and, for tests, a fixed clock),
 * works out whether the venue's inventory review is due.
 *
 * NOT SET IS NOT DUE: a venue that has never recorded a review must not get
 * a red bell on day one just because it is new to this feature. The
 * inventory page's own "not set" nudge is the right prompt for that state,
 * not an alert.
 *
 * @param {{lastReviewedAt: string|null, reminderMonths: number}} review
 * @param {Date} [now]
 * @returns {{lastReviewedAt: string|null, reminderMonths: number,
 *            dueAt: string|null, due: boolean,
 *            daysSinceReview: number|null, daysOverdue: number|null}}
 */
function reviewStatus(review, now = new Date()) {
  const lastReviewedAt = (review && review.lastReviewedAt) || null;
  const reminderMonths =
    review && typeof review.reminderMonths === "number"
      ? review.reminderMonths
      : DEFAULT_REVIEW_REMINDER_MONTHS;

  if (lastReviewedAt === null) {
    return {
      lastReviewedAt: null,
      reminderMonths,
      dueAt: null,
      due: false,
      daysSinceReview: null,
      daysOverdue: null,
    };
  }

  const msPerDay = 24 * 60 * 60 * 1000;
  const todayStart = startOfLocalDay(now);
  const dueAtDate = addMonths(lastReviewedAt, reminderMonths);
  const due = todayStart.getTime() >= dueAtDate.getTime();

  const [ry, rm, rd] = lastReviewedAt.split("-").map(Number);
  const reviewedDate = new Date(ry, rm - 1, rd);
  const daysSinceReview = Math.round(
    (todayStart.getTime() - reviewedDate.getTime()) / msPerDay
  );
  const daysOverdue = due
    ? Math.round((todayStart.getTime() - dueAtDate.getTime()) / msPerDay)
    : 0;

  return {
    lastReviewedAt,
    reminderMonths,
    dueAt: formatDateOnly(dueAtDate),
    due,
    daysSinceReview,
    daysOverdue,
  };
}

/**
 * @param {{now?: Date}} [options]
 * @returns {Promise<object>}
 */
async function getReview({ now } = {}) {
  const store = getStore();
  try {
    const review = await store.readInventoryReview();
    return { ok: true, ...reviewStatus(review, now) };
  } catch (error) {
    logger.error?.("[inventory] Could not read the review date:", error);
    return {
      ok: false,
      error: "The inventory review date could not be read.",
      ...reviewStatus({ lastReviewedAt: null, reminderMonths: 3 }, now),
    };
  }
}

/**
 * PATCH semantics, not replace: a key absent from `payload` keeps its
 * current stored value, so the page can save just the date without having
 * to also resend the reminder interval (and vice versa). `lastReviewedAt:
 * null` IS a legitimate payload - it clears the date - which is why presence
 * is tested with `"lastReviewedAt" in payload` rather than truthiness.
 *
 * @param {{lastReviewedAt?: string|null, reminderMonths?: number|string}} [payload]
 * @returns {Promise<object>}
 */
async function saveReview(payload = {}) {
  const store = getStore();
  const body = payload && typeof payload === "object" ? payload : {};
  const current = await store.readInventoryReview();

  let lastReviewedAt = current.lastReviewedAt;
  if ("lastReviewedAt" in body) {
    const parsed = parseReviewDate(body.lastReviewedAt);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    lastReviewedAt = parsed.value;
  }

  let reminderMonths = current.reminderMonths;
  if ("reminderMonths" in body) {
    const parsed = parseReminderMonths(body.reminderMonths);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    reminderMonths = parsed.value;
  }

  const next = { lastReviewedAt, reminderMonths };
  await store.writeInventoryReview(next);
  return { ok: true, ...reviewStatus(next) };
}

/**
 * Alerts for the rooms-page bell (polled roughly every 15s, so this stays
 * cheap and returns bare data, not the full decorated records notes and
 * all).
 *
 * Deliberately TWO separate lists rather than one combined "needs
 * attention" feed: "we are running low on this" and "this one is broken or
 * missing" are different problems with different fixes (reorder stock vs.
 * repair/replace a specific unit), and merging them into one list buries
 * the second kind of problem inside a pile of the first. An item can
 * legitimately need both a reorder and a repair, so it can appear in both
 * lists at once — that is not a bug, that is the item actually having two
 * problems.
 *
 * @returns {Promise<object>}
 */
async function getAlerts() {
  try {
    const store = getStore();
    // The bell on rooms.html is the venue's ONE inventory notification
    // surface, already polled on a timer - so the review reminder rides on
    // this same call rather than standing up a second poll just for it.
    const [items, review] = await Promise.all([
      listInventory(),
      store.readInventoryReview().then((stored) => reviewStatus(stored)),
    ]);

    const belowMinimum = items
      .filter((item) => item.belowMinimum)
      .map((item) => ({
        itemId: item.itemId,
        name: item.name,
        roomId: item.roomId,
        quantity: item.quantity,
        minimum: item.minimum,
      }));

    const flagged = items
      .filter((item) => item.status === "broken" || item.status === "missing")
      .map((item) => ({
        itemId: item.itemId,
        name: item.name,
        roomId: item.roomId,
        status: item.status,
      }));
    // Both lists are already name-sorted because listInventory() sorts
    // before this function filters — filtering preserves order.

    return {
      ok: true,
      counts: {
        total: items.length,
        belowMinimum: belowMinimum.length,
        flagged: flagged.length,
        reviewDue: review.due ? 1 : 0,
      },
      belowMinimum,
      flagged,
      review,
    };
  } catch (error) {
    logger.error?.("[inventory] Could not read alerts:", error);
    return {
      ok: false,
      error: "The inventory alerts could not be read.",
      counts: { total: 0, belowMinimum: 0, flagged: 0, reviewDue: 0 },
      belowMinimum: [],
      flagged: [],
      review: reviewStatus({ lastReviewedAt: null, reminderMonths: 3 }),
    };
  }
}

/**
 * The analytics report for the inventory page's Analytics panel.
 *
 * This is the only place the two halves are brought together: the current
 * records and the change log. inventoryAnalytics.buildReport is kept PURE -
 * it takes arrays and a clock and does arithmetic - so that every metric in
 * it can be tested against hand-written fixtures without a temp folder or a
 * store. The reading lives here, where the store already does.
 *
 * Never rejects, matching everything else in this module: the panel always
 * has either a report or a sentence to put on screen.
 *
 * @param {{now?: Date}} [options]
 * @returns {Promise<{ok: boolean, report?: object, error?: string}>}
 */
async function getAnalytics(options = {}) {
  try {
    const store = getStore();
    const [items, events] = await Promise.all([
      listInventory(),
      store.readInventoryEvents(),
    ]);

    // Required lazily for the same reason the store is: this module must stay
    // loadable in a bare `node --test` with no Electron anywhere near it.
    const inventoryAnalytics = require("./inventoryAnalytics.js");
    return {
      ok: true,
      report: inventoryAnalytics.buildReport({
        items,
        events,
        now: options.now || new Date(),
      }),
    };
  } catch (error) {
    logger.error?.("[inventory] Could not build the analytics report:", error);
    return { ok: false, error: "The inventory analytics could not be read." };
  }
}

module.exports = {
  MAX_ITEM_NAME_LENGTH,
  MAX_NOTES_LENGTH,
  MAX_DETAIL_LENGTH,
  MAX_PUZZLE_LENGTH,
  MAX_LINK_LENGTH,
  INVENTORY_STATUSES,
  configure,
  listInventory,
  addItem,
  updateItem,
  removeItem,
  isBelowMinimum,
  getAlerts,
  getAnalytics,

  DEFAULT_REVIEW_REMINDER_MONTHS,
  MIN_REVIEW_REMINDER_MONTHS,
  MAX_REVIEW_REMINDER_MONTHS,
  reviewStatus,
  getReview,
  saveReview,
};
