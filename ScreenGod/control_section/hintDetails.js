// control_section/hintDetails.js
//
// Stage 4 (LEADERBOARD_PLAN.md): the ONE definition of a clue's identity as it
// is recorded on a hint event.
//
// Dual-loadable, exactly like control_section/gameDetails.js:
//
//   - as a plain <script> in index.html, where it defines `window.hintDetails`
//     for clues_section/clues.js (which builds the payload at send time, the
//     only moment the clue object and the clue grid are both in hand);
//   - as a CommonJS module, where analytics/gameSessionService.js requires it
//     to re-normalize whatever actually arrives over the wire, and the
//     node:test suite exercises the rules directly.
//
// ---------------------------------------------------------------------------
// WHY THIS IS NOT JUST "STORE THE CLUE ID"
// ---------------------------------------------------------------------------
//
// Clue ids in this app are `max+1` (clues.js:getNextUniqueClueID) and are
// REUSED the moment the newest clue is deleted. Clues also have no name field
// at all - a TextClue has `text`, an ImageClue has `path`, and only the
// CONTAINER has a name. So an id is not a stable identity and a name does not
// exist. The plan's decision is therefore a SNAPSHOT taken at send time:
//
//   clueLabel   - the grouping key, and the Excel "Clue Name" column
//                 (storage/excelExporter.js:105). Survives the clue being
//                 renamed, renumbered or deleted, because it is a copy.
//   containerId /
//   containerName - the coarse grouping ("Clock Puzzle"), captured the same way.
//   clueId      - recorded for forensics, deliberately NOT trusted for grouping.
//
// Three specific decisions live in this file:
//
//   1. LABEL SOURCE. A text clue's label is its own text; an image clue's label
//      is the image FILENAME (`padlock-code.png`), not the literal string
//      "image hint" that the DOM-scraped in-console panel logs
//      (control_section/history.js:144-171). A filename is what a GM will
//      recognise in a "Most Used Clues" table; "image hint" would collapse
//      every image in the building into one row.
//
//   2. TRUNCATION at MAX_LABEL_LENGTH characters. The label is a grouping key
//      that also has to fit a spreadsheet cell and the `→`-joined Hint Sequence
//      string (excelExporter.js:hintSequenceFor). 120 characters holds every
//      realistic clue sentence whole while capping a GM who pastes a paragraph.
//      `clueText` keeps the full untruncated text, so nothing is actually lost.
//
//   3. TRANSLATION. clues.js swaps in a translated clue object at send time
//      (clues.js:sendCurrentClue). `clueText` records the TRANSLATED text -
//      that is literally what reached the player screen, and this journal is a
//      record of what the players saw. `clueLabel` records the ORIGINAL text,
//      because it is the analytics grouping key: labelling by the translation
//      would split one clue into one row per language in "Most Used Clues",
//      which is the exact failure the identity decision exists to prevent.
//
// Markup is normalized out of both fields. Clue text may legitimately contain
// `<br>` (the player display renders HTML), and a raw tag in a grouping key
// would make two spellings of the same clue look like two clues.

(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  } else {
    root.hintDetails = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const MAX_LABEL_LENGTH = 120;
  const HINT_TYPE_PRESET = "PRESET";
  const HINT_TYPE_CUSTOM = "CUSTOM";

  function asTrimmedString(value) {
    if (value === null || value === undefined) return "";
    return String(value).trim();
  }

  /**
   * Flatten display markup to plain, single-spaced text. `<br>` becomes a
   * space rather than vanishing, so "line one<br>line two" does not become
   * "line oneline two".
   */
  function stripMarkup(value) {
    return asTrimmedString(value)
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  /** Truncate to MAX_LABEL_LENGTH, marking that it happened. */
  function truncateLabel(value) {
    const text = asTrimmedString(value);
    if (text.length <= MAX_LABEL_LENGTH) return text;
    return `${text.slice(0, MAX_LABEL_LENGTH - 1).trimEnd()}…`;
  }

  /**
   * The last path segment of an image clue's stored path, handling both
   * separators - clue files written on Windows carry backslashes.
   */
  function imageFileName(imagePath) {
    const text = asTrimmedString(imagePath).replace(/\\/g, "/");
    if (!text) return "";
    const parts = text.split("/").filter(Boolean);
    return parts.length ? parts[parts.length - 1] : text;
  }

  /** True when a clue object came from the grid rather than the custom box. */
  function isPresetClue(clue) {
    return Boolean(
      clue &&
        clue.uniqueID !== null &&
        clue.uniqueID !== undefined &&
        String(clue.uniqueID) !== ""
    );
  }

  /**
   * The grouping key for a clue, from the ORIGINAL (untranslated) clue object.
   * @param {object} clue a TextClue, an ImageClue, or a custom `{type,text}`.
   * @returns {string}
   */
  function buildLabel(clue) {
    if (!clue) return "";
    if (clue.type === "image") {
      return truncateLabel(imageFileName(clue.path)) || "(image)";
    }
    return truncateLabel(stripMarkup(clue.text));
  }

  /**
   * Everything the renderer knows about a send, in the journal's shape minus
   * the fields the main process owns (sessionId, sequenceNumber, roomId,
   * sentAt, elapsedSeconds, staff).
   *
   * @param {object} input
   * @param {object} input.clue the ORIGINAL clue object (grouping identity).
   * @param {object} [input.sentClue] what actually went to the display - the
   *   same object, or its translated substitute. Defaults to `clue`.
   * @param {string|null} [input.containerName] looked up by the caller, which
   *   is the only side that holds the clue collection.
   * @returns {object|null} null when there is nothing recordable.
   */
  function describeSend({ clue, sentClue, containerName } = {}) {
    if (!clue) return null;
    const shown = sentClue || clue;
    const preset = isPresetClue(clue);

    const clueText =
      clue.type === "image"
        ? asTrimmedString(shown.path || clue.path)
        : stripMarkup(shown.text);

    // A send with no content at all is not a hint. `sendCurrentClue()` already
    // refuses to record a null clue; this covers a clue object that exists but
    // is empty.
    const clueLabel = buildLabel(clue);
    if (!clueLabel && !clueText) return null;

    return {
      clueId: preset ? clue.uniqueID : null,
      containerId: preset && clue.container !== undefined ? clue.container : null,
      containerName: preset ? asTrimmedString(containerName) || null : null,
      clueLabel,
      clueText,
      hintType: preset ? HINT_TYPE_PRESET : HINT_TYPE_CUSTOM,
    };
  }

  /**
   * Re-normalize a payload that arrived over the wire. `hint-sent` is
   * fire-and-forget across two transports, so the main process trusts none of
   * it: a second control client (or a future caller) could send anything, and
   * this record is permanent.
   * @returns {object|null}
   */
  function normalize(payload) {
    if (!payload || typeof payload !== "object") return null;

    const hintType =
      payload.hintType === HINT_TYPE_CUSTOM ? HINT_TYPE_CUSTOM : HINT_TYPE_PRESET;
    const preset = hintType === HINT_TYPE_PRESET;

    const clueLabel = truncateLabel(stripMarkup(payload.clueLabel));
    const clueText = asTrimmedString(payload.clueText);
    if (!clueLabel && !clueText) return null;

    return {
      clueId: preset ? normalizeId(payload.clueId) : null,
      containerId: preset ? normalizeId(payload.containerId) : null,
      containerName: preset ? asTrimmedString(payload.containerName) || null : null,
      clueLabel: clueLabel || truncateLabel(clueText),
      clueText,
      hintType,
    };
  }

  /** Ids are numbers in this app but arrive as strings from DOM datasets. */
  function normalizeId(value) {
    if (value === null || value === undefined || value === "") return null;
    const asNumber = Number(value);
    if (Number.isFinite(asNumber)) return asNumber;
    return String(value);
  }

  return {
    MAX_LABEL_LENGTH,
    HINT_TYPE_PRESET,
    HINT_TYPE_CUSTOM,
    stripMarkup,
    truncateLabel,
    imageFileName,
    isPresetClue,
    buildLabel,
    describeSend,
    normalize,
  };
});
