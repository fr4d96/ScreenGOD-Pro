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
// The rules (plan Stage 3): Team Name and Game Master are REQUIRED, Team Size
// is OPTIONAL. An empty Team Size must become `null` - not `0`, and above all
// not `NaN`, which would end up in a permanent JSON record as `null` anyway but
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
  function normalize(raw) {
    const source = raw && typeof raw === "object" ? raw : {};

    const teamName = asTrimmedString(source.teamName);
    const staffId = asTrimmedString(source.staffId);
    const staffName = asTrimmedString(source.staffName);

    return {
      teamName: teamName || PLACEHOLDER_TEAM_NAME,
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
   * @param {object} [raw]
   * @returns {{ok: boolean, errors: string[], fields: string[],
   *            details: {teamName: string, teamSize: number|null,
   *                      staffId: string|null, staffName: string}}}
   */
  function validate(raw) {
    const source = raw && typeof raw === "object" ? raw : {};
    const errors = [];
    const fields = [];

    if (!asTrimmedString(source.teamName)) {
      errors.push("Team name is required.");
      fields.push("teamName");
    }

    if (!asTrimmedString(source.staffId)) {
      errors.push("Select a Game Master.");
      fields.push("staffId");
    }

    // Optional, but not "anything goes": a blank passes, a bad value fails.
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
      details: normalize(source),
    };
  }

  return {
    PLACEHOLDER_TEAM_NAME,
    PLACEHOLDER_STAFF_NAME,
    MAX_TEAM_SIZE,
    parseTeamSize,
    normalize,
    validate,
  };
});
