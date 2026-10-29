// How ScreenGOD_Data.xlsx looks: light sheets under ScreenGOD's dark-and-gold
// header band, plus the Summary sheet's tiles (2026-10-29).
//
// LOOK ONLY. Nothing here changes a cell's VALUE, a header's text or which row
// it is on - a GM's VLOOKUP or saved chart points at those, and the tests in
// test/excelExporter.test.js and test/excelSummarySheets.test.js read them.
// Every data sheet keeps its header on row 1 for the same reason; only the new
// Summary sheet has a title.
//
// The colours are styles/theme.css's, as ARGB. Light body rows rather than the
// app's dark surfaces: a dark sheet prints as solid black pages, and Excel's
// own selection and filter colours are drawn for a light grid.

const COLOURS = {
  ink: "FF1A1713", // --surface-2: the header band
  gold: "FFD6A84C", // --accent
  goldStrong: "FFB8892F", // --accent-strong
  text: "FF2B241B",
  muted: "FF8A7D63",
  band: "FFFBF7EF", // every other body row
  line: "FFE8DCC2",
  white: "FFFFFFFF",
  escaped: { fill: "FFE3F1E9", font: "FF2F8A5C" }, // --success
  failed: { fill: "FFF6E1DE", font: "FFB8483A" }, // --danger
  aborted: { fill: "FFEDEBE6", font: "FF7A7468" },
  medals: ["FFF3D98B", "FFE2E2E2", "FFEBCBA6"], // gold, silver, bronze
};

// Segoe UI is what the venue's Windows PCs draw ScreenGOD's own text in;
// Playfair Display is the app's display face and is only on a PC that has it
// installed - Excel falls back to Georgia-like serifs otherwise.
const UI_FONT = "Segoe UI";
const DISPLAY_FONT = "Playfair Display";

const THIN_LINE = { style: "thin", color: { argb: COLOURS.line } };

function solid(argb) {
  return { type: "pattern", pattern: "solid", fgColor: { argb } };
}

function columnLetter(index) {
  let n = index;
  let letters = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

/**
 * Header band, banded body rows, filters, widths that fit the content, and
 * print settings - for a table sheet whose header is row 1.
 *
 * @param {object} sheet an ExcelJS worksheet, rows already added.
 * @param {{tab?: string, wrap?: string[], maxWidth?: number}} [options]
 *   tab: the sheet tab's colour; wrap: headers whose text wraps.
 */
function styleTable(sheet, options = {}) {
  const columnCount = sheet.columnCount;
  if (columnCount === 0) return;
  const wrap = new Set(options.wrap || []);
  const maxWidth = options.maxWidth || 60;

  const header = sheet.getRow(1);
  header.height = 24;
  header.eachCell((cell) => {
    cell.font = { name: UI_FONT, bold: true, size: 10, color: { argb: COLOURS.gold } };
    cell.fill = solid(COLOURS.ink);
    cell.alignment = { vertical: "middle", horizontal: "left" };
    cell.border = { bottom: { style: "medium", color: { argb: COLOURS.goldStrong } } };
  });

  sheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const banded = rowNumber % 2 === 1;
    for (let col = 1; col <= columnCount; col++) {
      const cell = row.getCell(col);
      cell.font = { name: UI_FONT, size: 10, color: { argb: COLOURS.text } };
      cell.fill = solid(banded ? COLOURS.band : COLOURS.white);
      cell.border = { bottom: THIN_LINE };
      const headerText = String(header.getCell(col).value || "");
      cell.alignment = {
        vertical: "top",
        horizontal: typeof cell.value === "number" ? "right" : "left",
        wrapText: wrap.has(headerText),
      };
    }
  });

  // Widths from the longest value in each column, so short columns stop
  // wasting the screen and long ones stop hiding behind their neighbour.
  sheet.columns.forEach((column, index) => {
    const headerText = String(header.getCell(index + 1).value || "");
    let longest = headerText.length + 4;
    column.eachCell({ includeEmpty: false }, (cell, rowNumber) => {
      if (rowNumber === 1) return;
      longest = Math.max(longest, String(cell.value ?? "").length + 2);
    });
    column.width = Math.max(8, Math.min(maxWidth, wrap.has(headerText) ? Math.min(longest, 48) : longest));
  });

  sheet.views = [{ state: "frozen", ySplit: 1, showGridLines: false }];
  sheet.autoFilter = { from: "A1", to: `${columnLetter(columnCount)}1` };
  if (options.tab) sheet.properties.tabColor = { argb: options.tab };
  printSetup(sheet, "1:1");
}

function printSetup(sheet, titleRows) {
  sheet.pageSetup = {
    ...sheet.pageSetup,
    orientation: "landscape",
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 0,
    printTitlesRow: titleRows || undefined,
    margins: { left: 0.4, right: 0.4, top: 0.5, bottom: 0.5, header: 0.3, footer: 0.3 },
  };
}

/** Escaped green, Failed red, Aborted grey - the Result column's cells. */
function colourResults(sheet, headerText) {
  const col = findColumn(sheet, headerText);
  if (!col) return;
  sheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const cell = row.getCell(col);
    const tone = COLOURS[String(cell.value || "").toLowerCase()];
    if (!tone || !tone.fill) return;
    cell.fill = solid(tone.fill);
    cell.font = { name: UI_FONT, size: 10, bold: true, color: { argb: tone.font } };
  });
}

/** Gold, silver and bronze behind ranks 1-3. */
function markMedals(sheet, headerText) {
  const col = findColumn(sheet, headerText);
  if (!col) return;
  sheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const cell = row.getCell(col);
    cell.alignment = { vertical: "top", horizontal: "center" };
    const medal = COLOURS.medals[Number(cell.value) - 1];
    if (!medal) return;
    cell.fill = solid(medal);
    cell.font = { name: UI_FONT, size: 10, bold: true, color: { argb: COLOURS.text } };
  });
}

/**
 * White-to-gold shading down a numeric column, deepest on its largest value,
 * so the busiest rows stand out like a bar chart would.
 *
 * Not a data bar: this exceljs writes every data bar with an x14 extension
 * reference (<x14:id/>) that points at nothing, which Excel can report as a
 * damaged file. A colour scale is plain 2007 markup with no extension.
 */
function addGoldScale(sheet, headerText) {
  const col = findColumn(sheet, headerText);
  if (!col || sheet.rowCount < 2) return;
  const letter = columnLetter(col);
  sheet.addConditionalFormatting({
    ref: `${letter}2:${letter}${sheet.rowCount}`,
    rules: [
      {
        type: "colorScale",
        cfvo: [{ type: "min" }, { type: "max" }],
        color: [{ argb: COLOURS.white }, { argb: COLOURS.gold }],
      },
    ],
  });
}

function findColumn(sheet, headerText) {
  let found = 0;
  sheet.getRow(1).eachCell((cell, col) => {
    if (!found && cell.value === headerText) found = col;
  });
  return found;
}

/**
 * The Summary sheet: a title, the leaderboard's stat tiles, and a by-room
 * table. Values come from the caller, already formatted the way the Analytics
 * sheet writes them, so the two sheets cannot disagree.
 *
 * @param {object} workbook
 * @param {{subtitle: string,
 *          tiles: Array<{label: string, value: (string|number), note?: string}>,
 *          roomHeaders: string[], roomRows: Array<Array<(string|number)>>}} content
 */
function addSummarySheet(workbook, content) {
  const sheet = workbook.addWorksheet("Summary", {
    properties: { tabColor: { argb: COLOURS.gold } },
    views: [{ showGridLines: false }],
  });
  // Which columns each tile in a row spans. Column A is wide for the by-room
  // table's room names, so the first tile takes it alone and the others take
  // three 15-wide columns each: 42 / 45 / 45, close enough to read as equal.
  const TILE_SPANS = [
    [1, 1],
    [2, 4],
    [5, 7],
  ];
  const tilesPerRow = TILE_SPANS.length;
  const totalColumns = Math.max(TILE_SPANS[tilesPerRow - 1][1], content.roomHeaders.length);
  for (let col = 1; col <= totalColumns; col++) sheet.getColumn(col).width = 15;
  sheet.getColumn(1).width = 42; // the longest room name, "POW - Murder in the Prince of Wales Hotel 2"

  // Title band.
  sheet.mergeCells(1, 1, 1, totalColumns);
  const title = sheet.getCell(1, 1);
  title.value = "ScreenGOD";
  title.font = { name: DISPLAY_FONT, size: 24, bold: true, color: { argb: COLOURS.gold } };
  title.fill = solid(COLOURS.ink);
  title.alignment = { vertical: "middle", indent: 1 };
  sheet.getRow(1).height = 44;

  sheet.mergeCells(2, 1, 2, totalColumns);
  const subtitle = sheet.getCell(2, 1);
  subtitle.value = content.subtitle;
  subtitle.font = { name: UI_FONT, size: 10, color: { argb: COLOURS.gold } };
  subtitle.fill = solid(COLOURS.ink);
  subtitle.alignment = { vertical: "top", indent: 1 };
  subtitle.border = { bottom: { style: "medium", color: { argb: COLOURS.goldStrong } } };
  sheet.getRow(2).height = 22;

  // Tiles: label, big number, note - three rows each, three tiles across.
  let row = 4;
  content.tiles.forEach((tile, index) => {
    const tileRow = row + Math.floor(index / tilesPerRow) * 4;
    const [firstCol, lastCol] = TILE_SPANS[index % tilesPerRow];
    const lines = [
      { value: tile.label.toUpperCase(), font: { size: 9, bold: true, color: { argb: COLOURS.muted } }, height: 18 },
      { value: tile.value, font: { name: DISPLAY_FONT, size: 22, bold: true, color: { argb: COLOURS.goldStrong } }, height: 34 },
      { value: tile.note || "", font: { size: 9, color: { argb: COLOURS.muted } }, height: 18 },
    ];
    lines.forEach((line, offset) => {
      const r = tileRow + offset;
      if (lastCol > firstCol) sheet.mergeCells(r, firstCol, r, lastCol);
      const cell = sheet.getCell(r, firstCol);
      cell.value = line.value;
      cell.font = { name: UI_FONT, ...line.font };
      cell.fill = solid(COLOURS.band);
      cell.alignment = { vertical: "middle", horizontal: "left", indent: 1 };
      cell.border = {
        left: { style: "medium", color: { argb: COLOURS.gold } },
        top: offset === 0 ? THIN_LINE : undefined,
        bottom: offset === 2 ? THIN_LINE : undefined,
      };
      sheet.getRow(r).height = Math.max(sheet.getRow(r).height || 0, line.height);
    });
  });
  row += Math.ceil(content.tiles.length / tilesPerRow) * 4 + 1;

  // By room.
  sheet.mergeCells(row, 1, row, totalColumns);
  const heading = sheet.getCell(row, 1);
  heading.value = "BY ROOM";
  heading.font = { name: UI_FONT, size: 10, bold: true, color: { argb: COLOURS.muted } };
  row += 1;

  const headerRow = sheet.getRow(row);
  content.roomHeaders.forEach((text, i) => {
    const cell = headerRow.getCell(i + 1);
    cell.value = text;
    cell.font = { name: UI_FONT, bold: true, size: 10, color: { argb: COLOURS.gold } };
    cell.fill = solid(COLOURS.ink);
    cell.alignment = { vertical: "middle", horizontal: i === 0 ? "left" : "right" };
  });
  headerRow.height = 22;

  content.roomRows.forEach((values, index) => {
    const bodyRow = sheet.getRow(row + 1 + index);
    values.forEach((value, i) => {
      const cell = bodyRow.getCell(i + 1);
      cell.value = value;
      cell.font = { name: UI_FONT, size: 10, color: { argb: COLOURS.text }, bold: i === 0 };
      cell.fill = solid(index % 2 === 0 ? COLOURS.white : COLOURS.band);
      cell.border = { bottom: THIN_LINE };
      cell.alignment = { horizontal: i === 0 ? "left" : "right" };
    });
  });

  printSetup(sheet, null);
  sheet.pageSetup.orientation = "portrait";
  return sheet;
}

module.exports = {
  COLOURS,
  styleTable,
  colourResults,
  markMedals,
  addGoldScale,
  addSummarySheet,
  columnLetter,
};
