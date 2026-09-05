// control_section/gameDetails.js
//
// Stage 3 (LEADERBOARD_PLAN.md): the ONE definition of what the Start Game
// dialog collects and what counts as valid.
//
// This file is deliberately dependency-free and loadable BOTH ways:
//
//   - as a plain <script> in index.html, where it defines `window.gameDetails`
//     for control_section/gameSetup.js (the dialog);
//   - as a CommonJS module, where analytics/gameSessionService.js requires it
//     to normalize whatever actually arrives over the wire, and the node:test
//     suite exercises the rules directly.
//
// That dual life is the point. The dialog validates so the GM sees a message
// before anything happens, and the service normalizes again because the
// `game-started` notification is fire-and-forget over two transports and a
// second control client (or a future caller) could send anything at all. One
// set of rules, one file, no chance of the two halves disagreeing.
//
// THE RULES, AND WHY NOTHING IS REQUIRED ANY MORE.
//
// Team Name was required in Stage 3 and stopped being so when a group with no
// name turned the busiest moment of a shift into a dead stop; a blank one
// becomes the slot stamp instead (see autoTeamName).
//
// Game Master was the last requirement, and it could only be one while this
// dialog stood IN FRONT of Start. It no longer does: pressing Start begins the
// game and the dialog opens beside it, so refusing to accept the form cannot
// un-start a room - it can only leave a running game with a dialog the GM
// cannot close. A missing Game Master is therefore a WARNING, not an error:
// `validate()` reports it in `warnings` so the dialog can say, in as many
// words, that the record will read "Unknown", and the GM can accept that with
// a second press or fix it with a first.
//
// What is left as a hard error is the one thing that can be genuinely
// MALFORMED rather than merely absent: a Team Size that is not a number in
// range. An empty Team Size must become `null` - not `0`, and above all not
// `NaN`, which would end up in a permanent JSON record as `null` anyway but
// only after silently passing through arithmetic as a poison value.

(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  } else {
    root.gameDetails = api;
  }
})(typeof self !== "undefined" ? self : globalThis, function () {
  "use strict";

  // Used when a value is missing entirely - i.e. a Start that carried no
  // details at all. Kept identical to the Stage 2 placeholders so an older or
  // detail-less client behaves exactly as it did before Stage 3 rather than
  // writing an empty string into a permanent record.
  const PLACEHOLDER_TEAM_NAME = "Unnamed Team";
  const PLACEHOLDER_STAFF_NAME = "Unknown";

  /**
   * The name a game gets when the GM leaves Team Name blank:
   *
   *     03/09/2026 11:15 - Gold Heist
   *
   * Team Name used to be required, which made a group that never gave one a
   * dead stop at the busiest moment of the shift - the GM either invented
   * something or held up the start. Groups genuinely often have no name.
   *
   * The value is a full slot stamp rather than a placeholder because it has to
   * stay IDENTIFIABLE for as long as the record exists. A GM reconciling the
   * leaderboard against the booking sheet needs to know which slot this was,
   * and "Unnamed Team" three times in an evening tells them nothing. The date
   * is included as well as the time because the leaderboard is All Time by
   * default, where a bare "11:15" repeats every week.
   *
   * `dd/mm/yyyy` matches the format clues.js already writes into history.txt,
   * so the two files read alike.
   *
   * @param {Date} [now]
   * @param {string} [roomName] appended after " - "; omitted entirely if blank,
   *   so a misconfigured room yields "03/09/2026 11:15" rather than a dangling
   *   separator.
   */
  function autoTeamName(now = new Date(), roomName = "") {
    const when = now instanceof Date && !Number.isNaN(now.getTime())
      ? now
      : new Date();

    const pad = (n) => String(n).padStart(2, "0");
    const stamp =
      `${pad(when.getDate())}/${pad(when.getMonth() + 1)}/${when.getFullYear()}` +
      ` ${pad(when.getHours())}:${pad(when.getMinutes())}`;

    const room = asTrimmedString(roomName);
    return room ? `${stamp} - ${room}` : stamp;
  }

  // A team of 40 is not a team; a typo of "400" should be caught while the GM
  // is still looking at the field, not discovered in the analytics later.
  const MAX_TEAM_SIZE = 99;

  function asTrimmedString(value) {
    if (value === null || value === undefined) return "";
    return String(value).trim();
  }

  /**
   * Is this Team Size input blank? Blank is legal and means "not recorded".
   * `0` is NOT blank - it is a number, and an invalid one.
   */
  function isBlank(value) {
    return value === null || value === undefined || String(value).trim() === "";
  }

  /**
   * Team Size as it must be stored: a positive whole number, or `null`.
   * Anything unparseable returns `null` here (the service must never write
   * `NaN`); `validate()` is what turns garbage into a visible error message.
   * @returns {number|null}
   */
  function parseTeamSize(value) {
    if (isBlank(value)) return null;
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return null;
    if (!Number.isInteger(numeric)) return null;
    if (numeric < 1 || numeric > MAX_TEAM_SIZE) return null;
    return numeric;
  }

  /**
   * The record-shaped subset of a session that the dialog owns. Safe to call on
   * anything, including `undefined` - the result is always the four keys with
   * usable values.
   *
   * @param {{teamName?: string, teamSize?: (string|number|null),
   *          staffId?: string|null, staffName?: string}} [raw]
   * @returns {{teamName: string, teamSize: number|null,
   *            staffId: string|null, staffName: string}}
   */
  function normalize(raw, options = {}) {
    const source = raw && typeof raw === "object" ? raw : {};

    const teamName = asTrimmedString(source.teamName);
    const staffId = asTrimmedString(source.staffId);
    const staffName = asTrimmedString(source.staffName);

    // A blank name becomes the slot time. `autoName: false` opts out and keeps
    // the old "Unnamed Team" placeholder — used by callers that are not a GM
    // starting a game and should not have a time stamped on them.
    const fallbackName =
      options.autoName === false
        ? PLACEHOLDER_TEAM_NAME
        : autoTeamName(options.now, options.roomName);

    return {
      teamName: teamName || fallbackName,
      teamSize: parseTeamSize(source.teamSize),
      staffId: staffId || null,
      staffName: staffName || PLACEHOLDER_STAFF_NAME,
    };
  }

  /**
   * The dialog's gate. Returns every problem at once rather than the first,
   * because the dialog shows them on one line and a GM should not have to fix
   * two mistakes in two round trips.
   *
   * TWO SEVERITIES, and the distinction is the whole point:
   *
   *   errors   - the form cannot be accepted as it stands. Only a malformed
   *              Team Size qualifies. `ok` is false.
   *   warnings - the form CAN be accepted, and the GM should know what will be
   *              recorded if it is. A missing Game Master is the only one:
   *              the game is already running by the time this dialog is on
   *              screen, so it cannot be made a condition of anything. `ok`
   *              stays true.
   *
   * @param {object} [raw]
   * @returns {{ok: boolean, errors: string[], fields: string[],
   *            warnings: string[], warningFields: string[],
   *            details: {teamName: string, teamSize: number|null,
   *                      staffId: string|null, staffName: string}}}
   */
  function validate(raw, options = {}) {
    const source = raw && typeof raw === "object" ? raw : {};
    const errors = [];
    const fields = [];
    const warnings = [];
    const warningFields = [];

    // Neither Team Name nor Game Master is REQUIRED. A blank name becomes the
    // slot stamp (see autoTeamName); a missing Game Master becomes
    // PLACEHOLDER_STAFF_NAME, and is reported here so the dialog can say so
    // rather than leaving the GM to find out from the leaderboard later.
    if (!asTrimmedString(source.staffId)) {
      warnings.push(
        `No Game Master is selected, so this game will be recorded as "${PLACEHOLDER_STAFF_NAME}".`
      );
      warningFields.push("staffId");
    }

    // Optional, but not "anything goes": a blank passes, a bad value fails.
    // The only genuine ERROR this form can hold.
    if (!isBlank(source.teamSize) && parseTeamSize(source.teamSize) === null) {
      errors.push(
        `Team size must be a whole number between 1 and ${MAX_TEAM_SIZE}, or left blank.`
      );
      fields.push("teamSize");
    }

    return {
      ok: errors.length === 0,
      errors,
      fields,
      warnings,
      warningFields,
      details: normalize(source, options),
    };
  }

  return {
    PLACEHOLDER_TEAM_NAME,
    PLACEHOLDER_STAFF_NAME,
    autoTeamName,
    MAX_TEAM_SIZE,
    parseTeamSize,
    normalize,
    validate,
  };
});
