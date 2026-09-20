// Imports the venue's "EQ Spares - Inventory List.xlsx" into the inventory
// journal.
//
//   node scripts/import-spares.js "<path to the .xlsx>"           # dry run
//   node scripts/import-spares.js "<path to the .xlsx>" --apply   # writes
//
// STOP ScreenGod BEFORE RUNNING WITH --apply. sessionStore serialises writes
// within one process, not across two, so the running app and this script would
// race for the same journal file.
//
// WHY THIS IS A SCRIPT AND NOT A BUTTON
//   The spreadsheet is one specific document with one specific layout, and the
//   mapping below is full of judgement calls about THAT document - which tabs
//   are live rooms, which column holds the most recent stock check, what to do
//   with a count written as prose. Burying all of that behind an "Import"
//   button would present a pile of guesses as a feature. As a script it is
//   reviewable, re-runnable, and its assumptions are readable in one place.
//
// WHAT IT DELIBERATELY DOES NOT DO
//   It sets no minimums. The whole point of a reorder level is that a human
//   decides it per item, and a spreadsheet that never had the concept cannot
//   supply one. Every imported item arrives with minimum 0 - not watched for
//   low stock - until someone sets it.
//
//   It invents no history. The dated check columns (see DATE_COLUMNS below)
//   are a real record of past walk-rounds, but they only ever recorded
//   condition, never counts, so they cannot produce the quantity transitions
//   the analytics replay is built from. Writing fabricated events to fill the
//   change log would make every average on the analytics panel a lie. The log
//   starts empty and fills from real edits.

const fs = require("fs");
const path = require("path");
const ExcelJS = require("exceljs");

const sessionStore = require("../storage/sessionStore.js");
const inventoryService = require("../analytics/inventoryService.js");

// Which tabs are live rooms, and which room each one is.
//
// The seasonal tabs (Halloween JP, Christmas GH, EGGventory) are deliberately
// absent: they are alternate dressings of Jackpot and Gold Heist rather than
// rooms of their own, they have no equivalent in the room registry, and all
// three were last updated 08/01/2025. Importing year-old counts for sets that
// are not currently built would put stale numbers next to live ones with
// nothing on screen to tell them apart.
//
// `notPartCol` is the "NOT PART OF GAME" column - venue snags noted beside the
// prop list rather than about any prop, so the dated check columns are
// everything from column 6 up to (not including) it.
const ROOM_SHEETS = [
  { sheet: "Gold heist", roomId: "default", notPartCol: 9 },
  { sheet: "Prince of Wales", roomId: "pow-murder-in-the-prince-of-wales-hotel-2", notPartCol: 8 },
  { sheet: "Jackpot", roomId: "jackpot", notPartCol: 8 },
];

// The locks tab is a flat list with no puzzles and no room: a 5 digit padlock is
// venue stock that moves between rooms, so it belongs to none of them.
//
// `roomId: null` is exactly that case, and it is its own file and its own tab
// (see storage/sessionStore.js: inventoryFileName). Filing these under a room
// would have been the one outright false statement in this import - a padlock
// recorded as Gold Heist's is a padlock the Jackpot GM does not know they have.
const LOCKS_SHEET = "Locks";
const LOCKS_ROOM_ID = null;

const FIRST_DATA_ROW = 6;
const HEADER_ROW = 5;

const MAX_NAME = 80;
const MAX_PUZZLE = 80;
const MAX_DETAIL = 200;
const MAX_NOTES = 500;
const MAX_LINK = 500;

// ---------------------------------------------------------------------------
// Cell reading
// ---------------------------------------------------------------------------

// ExcelJS hands back a plain value, a rich-text run list, a formula result or a
// hyperlink object depending on how the cell was authored. The venue's sheet
// uses all four, so every read goes through here.
function flat(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "object") {
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value.richText)) return value.richText.map((part) => part.text).join("");
    // RECURSE, do not String() it. Most prop names in this workbook are
    // hyperlinks to the Canva design, and at least one of them (Gold heist row
    // 27) is a hyperlink whose own `text` is a rich-text run list rather than a
    // plain string - part of the name is a link and part is not. String()-ing
    // that nested object yields the literal "[object Object]" as the prop name,
    // which imports silently and looks like a real item.
    if (value.text !== undefined) return flat(value.text);
    if (value.result !== undefined) return flat(value.result);
    return "";
  }
  return String(value);
}

function cell(sheet, row, column) {
  return flat(sheet.getRow(row).getCell(column).value).replace(/\s+/g, " ").trim();
}

// The prop's design link, which in this workbook is not in a column of its own -
// it is the HYPERLINK ON THE PROP NAME. 58 of the 129 props carry one, 45 to a
// Canva design and 13 to a Google Drive folder, and the sheet's header row calls
// them out with "USE THIS LINK FOR CORRECT PRINTER PAPER". That makes them the
// reprint source for exactly the props this app will be telling someone they are
// low on, so dropping them on import would be throwing away the answer to the
// question the low-stock alert raises.
//
// Only http(s) is accepted. The service rejects anything else anyway (an
// operator-entered `javascript:` URL rendered into an href would execute in the
// control console's own origin), and a link this script cannot vouch for is
// better dropped here than rejected row by row at write time.
function cellLink(sheet, row, column) {
  const value = sheet.getRow(row).getCell(column).value;
  const href = value && typeof value === "object" ? value.hyperlink : null;
  if (!href) return "";
  const trimmed = String(href).trim();
  return /^https?:\/\//i.test(trimmed) ? clamp(trimmed, MAX_LINK) : "";
}

function clamp(text, limit) {
  return text.length > limit ? text.slice(0, limit - 1).trimEnd() + "…" : text;
}

// ---------------------------------------------------------------------------
// Counts
// ---------------------------------------------------------------------------

// 232 of the 268 prop rows hold a plain number. The other 36 are prose, because
// a single row often covers several variants: "9 paris, 10 tokyo, 10 dubai, 9
// beijing", "1 pair (2 keys)", "10 (9 wrong size, 3 perfect)", "5 blues, 2
// whites".
//
// Those get the SMALLEST number in the text, not the first and not the sum.
// The question a spares count has to answer is "can we still run the game
// tonight", and the answer is set by the scarcest variant: 9 Paris sheets and
// 10 of everything else means nine more games, not thirty-eight. The first
// number would be arbitrary (it is just whichever variant got typed first) and
// the sum would read as plenty while the room is one sheet from unrunnable.
//
// The original text is kept verbatim in `detail` either way, so nothing the
// venue wrote is lost and a human can correct any row where the conservative
// reading is wrong. Every such row is listed at the end of the run for exactly
// that review.
function parseCount(text) {
  const numbers = (text.match(/\d+/g) || []).map(Number).filter(Number.isFinite);
  if (numbers.length === 0) return { quantity: 0, exact: false };
  const isPlain = /^\d+$/.test(text.trim());
  return { quantity: Math.min(...numbers), exact: isPlain };
}

// ---------------------------------------------------------------------------
// Condition, from the most recent dated stock check
// ---------------------------------------------------------------------------

// Columns 6 onwards are one walk-round each, headed "Date: 13/03/2026". Reading
// RIGHT TO LEFT and taking the first column with anything in it gives the most
// recent time that prop was actually looked at - which is both its current
// condition and, more usefully, the honest answer to "when was this checked".
//
// A blank cell in the newest column does not mean "fine", it means "not
// inspected on that round", so it falls through to the previous one rather than
// being read as a pass.
function readCheck(sheet, row, notPartCol) {
  for (let column = notPartCol - 1; column >= 6; column -= 1) {
    const text = cell(sheet, row, column);
    if (!text) continue;
    return { text, when: parseHeaderDate(cell(sheet, HEADER_ROW, column)) };
  }
  return { text: "", when: null };
}

// "Date: 13/03/2026", and on one column "Date: May 2026". A month with no day
// becomes the first of that month - the precision the venue recorded is the
// precision it gets, and inventing a day would be inventing a fact.
const MONTHS = ["january","february","march","april","may","june","july","august","september","october","november","december"];

function parseHeaderDate(header) {
  const text = String(header || "").replace(/^Date:\s*/i, "").trim();

  const dmy = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(text);
  if (dmy) {
    const year = dmy[3].length === 2 ? 2000 + Number(dmy[3]) : Number(dmy[3]);
    return new Date(Date.UTC(year, Number(dmy[2]) - 1, Number(dmy[1])));
  }

  const monthYear = /^([A-Za-z]+)\s+(\d{4})$/.exec(text);
  if (monthYear) {
    const month = MONTHS.indexOf(monthYear[1].toLowerCase());
    if (month !== -1) return new Date(Date.UTC(Number(monthYear[2]), month, 1));
  }

  return null;
}

// The venue marks a pass with a tick and a problem with a 🚨 plus a sentence.
// "missing" and "not in room" are pulled out as their own status because they
// call for a different response than a repair - you cannot mend something that
// is not there.
const TICKS = /[✔✅✓]/;

// A tick in this workbook is TWO code points: the tick itself plus U+FE0F, the
// variation selector that asks for the emoji rendering. Stripping only the tick
// leaves the selector behind - an invisible character that is not an empty
// string, so every ticked prop imported carrying a "note" made of one
// unprintable byte. On screen the Notes column looked blank while the data said
// otherwise, on 100+ rows. Zero-width joiners ride along with emoji the same
// way, so they go too.
const INVISIBLE = /[\uFE0E\uFE0F\u200B-\u200D\uFEFF]/g;

function readStatus(checkText) {
  if (!checkText) return { status: "ok", notes: "" };

  const hasFlag = checkText.includes("\u{1F6A8}");
  const cleaned = checkText
    .replace(/[\u{1F6A8}]/gu, "")
    .replace(TICKS, "")
    .replace(INVISIBLE, "")
    .replace(/\s+/g, " ")
    .trim();

  // ABSENCE IS CHECKED BEFORE THE FLAG, not inside it. The venue does not
  // always reach for the siren: Gold Heist's Bank Teller sign is noted as
  // "*not in room any more, but still have spares" with no 🚨 at all, and an
  // earlier version of this function read that as a pass because it only
  // looked for absence once it had already seen a flag. A prop that is not in
  // the room is the single most useful thing this import can tell anyone, so
  // it is not allowed to depend on whether someone typed an emoji.
  //
  // "missing" ALONE is not enough to call a prop absent, and getting this wrong
  // in either direction matters: "missing" sends someone hunting for a prop
  // that is sitting in the room, "broken" sends them to repair one that is not
  // there. The venue's own notes show why the naive word test fails -
  // "missing a brace & inside paint is peeling" and "missing screws on left
  // side" both describe a prop that is present and damaged.
  //
  // So absence is only claimed when the note says the thing itself is not
  // there. Anything else with a flag on it is damage.
  const absent = /\b(not in (the )?room|no longer (in|there|have)|lost|cannot find|can't find)\b/i.test(cleaned);
  if (absent) return { status: "missing", notes: cleaned };
  if (hasFlag) return { status: "broken", notes: cleaned };

  // No flag and nothing saying the prop is gone. A bare tick is a pass and
  // needs no note; any other remark the venue bothered to write is kept, but
  // it does not by itself mean something is wrong.
  // `cleaned` is already "" for a bare tick now that the selector is stripped,
  // so there is nothing left to special-case here.
  return { status: "ok", notes: cleaned };
}

// ---------------------------------------------------------------------------
// Row -> item
// ---------------------------------------------------------------------------

function readRoomSheet(sheet, roomId, notPartCol, fallbackDate) {
  const items = [];

  for (let row = FIRST_DATA_ROW; row <= sheet.rowCount; row += 1) {
    const name = cell(sheet, row, 3);
    if (!name) continue;

    const countText = cell(sheet, row, 5);
    const { quantity, exact } = parseCount(countText);
    const check = readCheck(sheet, row, notPartCol);
    const { status, notes } = readStatus(check.text);

    items.push({
      name: clamp(name, MAX_NAME),
      puzzle: clamp(cell(sheet, row, 2), MAX_PUZZLE),
      roomId,
      quantity,
      // Only carried when it says something the number does not. A detail of
      // "7" beside a quantity of 7 is noise in every row it appears in.
      detail: exact ? "" : clamp(countText, MAX_DETAIL),
      minimum: 0,
      status,
      notes: clamp(notes, MAX_NOTES),
      link: cellLink(sheet, row, 3),
      updatedAt: (check.when || fallbackDate || new Date()).toISOString(),
      sourceRow: `${sheet.name}!${row}`,
      exactCount: exact,
      rawCount: countText,
    });
  }

  return items;
}

// The locks tab has its own shape: name, spares, and a per-ROW "Updated ..."
// rather than the per-column dates the room tabs use. It is the only tab where
// each line carries its own check date.
function readLocksSheet(sheet) {
  const items = [];

  for (let row = 2; row <= sheet.rowCount; row += 1) {
    const name = cell(sheet, row, 1);
    if (!name) continue;

    const countText = cell(sheet, row, 2);
    const { quantity, exact } = parseCount(countText);
    const when = parseHeaderDate(cell(sheet, row, 3).replace(/^Updated\s*/i, "Date: "));

    items.push({
      name: clamp(name, MAX_NAME),
      puzzle: "",
      roomId: LOCKS_ROOM_ID,
      quantity,
      // A blank count is not zero, it is unrecorded, and the two must not look
      // alike on a page whose job is telling you what you are short of.
      detail: countText === "" ? "count not recorded" : exact ? "" : clamp(countText, MAX_DETAIL),
      minimum: 0,
      status: "ok",
      notes: "",
      // Padlocks are bought, not printed, so this tab has no design links.
      link: "",
      updatedAt: (when || new Date()).toISOString(),
      sourceRow: `${sheet.name}!${row}`,
      exactCount: exact && countText !== "",
      rawCount: countText,
    });
  }

  return items;
}

// ---------------------------------------------------------------------------

async function main() {
  const [, , workbookPath, ...flags] = process.argv;
  const apply = flags.includes("--apply");

  if (!workbookPath) {
    console.error('Usage: node scripts/import-spares.js "<path to .xlsx>" [--apply]');
    process.exit(1);
  }
  if (!fs.existsSync(workbookPath)) {
    console.error(`No such file: ${workbookPath}`);
    process.exit(1);
  }

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(workbookPath);

  const collected = [];

  for (const { sheet: sheetName, roomId, notPartCol } of ROOM_SHEETS) {
    const sheet = workbook.getWorksheet(sheetName);
    if (!sheet) {
      console.error(`  ! sheet "${sheetName}" is not in this workbook - skipped`);
      continue;
    }
    // Row 1 carries a sheet-wide "Updated dd/mm/yyyy" banner, used only when a
    // row has never been ticked in any dated column.
    const fallback = parseHeaderDate(cell(sheet, 1, 1).replace(/^Updated\s*/i, "Date: "));
    collected.push(...readRoomSheet(sheet, roomId, notPartCol, fallback));
  }

  const locks = workbook.getWorksheet(LOCKS_SHEET);
  if (locks) collected.push(...readLocksSheet(locks));

  // ---- report ----
  const byRoom = new Map();
  for (const item of collected) {
    const key = item.roomId || "(venue-wide)";
    byRoom.set(key, (byRoom.get(key) || 0) + 1);
  }

  console.log(`\nRead ${collected.length} items from ${path.basename(workbookPath)}\n`);
  for (const [room, count] of byRoom) console.log(`  ${String(count).padStart(4)}  ${room}`);

  const linked = collected.filter((item) => item.link).length;
  console.log(`\n  ${linked} carry a design link`);

  const flagged = collected.filter((item) => item.status !== "ok");
  const inexact = collected.filter((item) => !item.exactCount);

  console.log(`\n  ${flagged.length} arriving as broken or missing`);
  for (const item of flagged) {
    console.log(`     [${item.status}] ${item.name} - ${item.notes.slice(0, 70)}`);
  }

  console.log(`\n  ${inexact.length} counts were not a plain number. Quantity is the SMALLEST`);
  console.log("  number found; the original is kept in Detail. REVIEW THESE:");
  for (const item of inexact) {
    console.log(`     ${String(item.quantity).padStart(3)}  <- "${item.rawCount}"  (${item.sourceRow})`);
  }

  if (!apply) {
    console.log("\nDry run. Nothing was written. Re-run with --apply to import.\n");
    return;
  }

  // ---- write ----
  //
  // Rooms are folders under data/rooms (see server/roomRegistry.js, which
  // builds the room list by reading that directory). Checked against disk
  // rather than the registry because the registry reaches Electron's `app`
  // through path.js and this script runs in bare node.
  //
  // A prop filed into a room id that does not exist is not a loud failure: it
  // imports fine and then shows up on the page as "Unknown room (...)", 129
  // times, with no clue which sheet went astray. Catching it here is the
  // difference between a one-line error and a silent re-do. This venue renamed
  // and deleted rooms as recently as today, so the mapping at the top of this
  // file is exactly the sort of thing that goes stale.
  const roomsFolder = path.join(__dirname, "..", "data", "rooms");
  const knownRooms = fs.existsSync(roomsFolder)
    ? fs.readdirSync(roomsFolder).filter((entry) =>
        fs.statSync(path.join(roomsFolder, entry)).isDirectory()
      )
    : [];

  const unknown = [...new Set(collected.map((item) => item.roomId).filter(Boolean))].filter(
    (roomId) => !knownRooms.includes(roomId)
  );
  if (unknown.length) {
    console.error(
      `\nRefusing to import: these rooms are not in data/rooms\n` +
        unknown.map((roomId) => `   ${roomId}`).join("\n") +
        `\n\nRooms that do exist:\n` +
        knownRooms.map((roomId) => `   ${roomId}`).join("\n") +
        `\n\nFix ROOM_SHEETS at the top of this script and run again.\n`
    );
    process.exit(1);
  }

  sessionStore.configure({ dataFolderPath: path.join(__dirname, "..", "data") });
  await sessionStore.init();
  inventoryService.configure({ store: sessionStore });

  // Across every room file plus the venue one - the guard below has to mean
  // "the venue has no inventory at all", not "this one room happens to be
  // empty", or a second run would duplicate three rooms into the fourth.
  const existing = await sessionStore.readAllInventory();
  if (existing.length > 0) {
    console.error(
      `\nRefusing to import: the inventory already holds ${existing.length} item(s).\n` +
        "This script only ever seeds an EMPTY inventory, so a second run cannot\n" +
        "quietly duplicate every prop in the venue. Clear it first if that is what\n" +
        "you want.\n"
    );
    process.exit(1);
  }

  let added = 0;
  const failures = [];

  for (const item of collected) {
    const result = await inventoryService.addItem(item);
    if (result.ok) {
      added += 1;
      // addItem stamps updatedAt with "now". The sheet knows when each prop was
      // actually last checked, and that date is the whole value of the Last
      // updated column - so it is written back over the import timestamp.
      await sessionStore.updateInventoryItem(item.roomId, result.item.itemId, {
        updatedAt: item.updatedAt,
      });
    } else {
      failures.push(`${item.sourceRow}: ${item.name} - ${result.error}`);
    }
  }

  console.log(`\nImported ${added} items.`);
  if (failures.length) {
    console.log(`${failures.length} row(s) were rejected:`);
    for (const failure of failures) console.log(`   ${failure}`);
  }
  console.log("");
}

main().catch((error) => {
  console.error("Import failed:", error);
  process.exit(1);
});
