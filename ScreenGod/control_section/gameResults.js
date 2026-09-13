// control_section/gameResults.js
//
// Stage 5 (LEADERBOARD_PLAN.md): the ONE definition of what finishing a game
// means — the three results, what each of them puts on the player screen, and
// what counts as a valid Finish Game form.
//
// Dual-loadable, exactly like control_section/gameDetails.js (Stage 3) and
// control_section/hintDetails.js (Stage 4):
//
//   - as a plain <script> in index.html, where it defines `window.gameResults`
//     for control_section/gameFinish.js (the dialog) and clues_section/clues.js
//     (which sends the player-screen message);
//   - as a CommonJS module, where analytics/gameSessionService.js requires it
//     to re-validate whatever actually arrives over the wire, and the node:test
//     suite exercises the rules directly.
//
// That dual life matters more here than anywhere else in this feature. The
// dialog validates so the GM sees a message before anything is written, and
// the service validates again because `finalize-session` is reachable over two
// transports from two control clients, and what it writes is a PERMANENT
// record of a game that has already been played and cannot be replayed.
//
// ---------------------------------------------------------------------------
// THE PLAYER-SCREEN MESSAGES
// ---------------------------------------------------------------------------
//
// Before Stage 5 there was exactly one, built inline in clues.js's stopGame():
//
//     `ESCAPED!<br><br> Time : ${formattedTime} `
//
// including the two spaces around the colon and the trailing space. That exact
// string is what the room has been showing guests for years, so it is
// reproduced here CHARACTER FOR CHARACTER and covered by a test. Stage 5 does
// not change what an escape looks like; it only moves the moment the message
// is sent from "Stop pressed" to "result chosen".
//
// FAILED and ABORTED are new, and are decided here rather than scattered
// through clues.js so that changing them later is a one-line edit in one file:
//
//   FAILED  → "GAME OVER!" with the same time line. A failed game is still a
//             finished game the team wants a time for; the shape matches
//             ESCAPED so the display never looks like a different app.
//   ABORTED → NO message at all (`null`), which clears the screen. An abort is
//             a technical stop — a fire alarm, a broken prop, the wrong game
//             started — and announcing "ABORTED!" to guests tells them nothing
//             useful and reads as a fault. `null` routes through the same
//             `sendCurrentClue({ system: true })` funnel as a hint clear, so
//             there is one send path, not two.
//
// `null` is therefore a MEANINGFUL value here and not an accident: callers must
// distinguish it from `undefined` (an unknown result, which sends nothing at
// all and leaves the display alone).

(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  } else {
    root.gameResults = api;
  }
})(typeof self !== "undefined" ? self : globalThis, function () {
  "use strict";

  const RESULT_ESCAPED = "ESCAPED";
  const RESULT_FAILED = "FAILED";
  const RESULT_ABORTED = "ABORTED";

  // The value a session carries while it is still open. Not a choosable
  // result; it is what `finalizeSession()` refuses to leave a record on, and
  // what the orphan scan looks for.
  const RESULT_IN_PROGRESS = "IN_PROGRESS";

  /** The three choosable results, in the order the dialog offers them. */
  const RESULTS = [
    {
      value: RESULT_ESCAPED,
      label: "Escaped",
      hint: "The team completed the room.",
    },
    {
      value: RESULT_FAILED,
      label: "Failed",
      hint: "The team ran out of time.",
    },
    {
      value: RESULT_ABORTED,
      label: "Aborted",
      hint: "The game was stopped early and did not count.",
    },
  ];

  const RESULT_VALUES = RESULTS.map((r) => r.value);

  // What the player screen shows the moment Stop is pressed, before the GM has
  // chosen anything. Most games that are stopped were escaped, so the players
  // see their time at once instead of waiting on the Finish dialog; choosing
  // Failed or Aborted there replaces it, and Resume Session takes it back.
  const DEFAULT_STOP_RESULT = RESULT_ESCAPED;

  // Long enough for "Fire alarm — building evacuated at 12 minutes", short
  // enough to stay a reason rather than becoming a second notes field.
  const MAX_ABORT_REASON_LENGTH = 200;
  const MAX_NOTES_LENGTH = 1000;

  // The reason the orphan prompt offers as its default. Named because
  // gameFinish.js pre-fills it and a test asserts it round-trips.
  const DEFAULT_ORPHAN_ABORT_REASON = "App closed during game";

  // Stage 2 already writes this one when a Start supersedes a running game.
  // Named here so the orphan prompt and the supersede path describe an
  // interrupted game in the same words rather than two near-identical strings
  // drifting apart.
  const SUPERSEDED_ABORT_REASON = "Superseded by a new game start";

  /**
   * What the players see, keyed by result. A function per result rather than a
   * template string so a future result can ignore the time entirely.
   *
   * `null` means "clear the display". `undefined` (an unrecognised result)
   * means "say nothing", which callers treat as leave-the-display-alone.
   */
  const PLAYER_MESSAGES = {
    // Character-for-character what stopGame() has always sent. Do not tidy the
    // spacing: it is what the display has shown for years.
    [RESULT_ESCAPED]: (formattedTime) =>
      `ESCAPED!<br><br> Time : ${formattedTime} `,
    [RESULT_FAILED]: (formattedTime) =>
      `GAME OVER!<br><br> Time : ${formattedTime} `,
    [RESULT_ABORTED]: () => null,
  };

  function asTrimmedString(value) {
    if (value === null || value === undefined) return "";
    return String(value).trim();
  }

  /** @returns {boolean} is this one of the three choosable results? */
  function isResult(value) {
    return RESULT_VALUES.indexOf(asTrimmedString(value).toUpperCase()) !== -1;
  }

  /**
   * The leaderboard-eligible checkbox's default state.
   *
   * Unticked for ABORTED, ticked otherwise — an aborted game did not really
   * happen, so it must not be able to win. FAILED defaults TICKED on purpose:
   * the flag records the GM's judgement that the game was played fairly, and
   * the leaderboard (Stage 6) excludes non-ESCAPED results by RESULT anyway,
   * so a ticked FAILED still cannot appear in a ranking. Two independent
   * gates, and the GM is not asked to understand the ranking rules to answer
   * the question in front of them.
   */
  function defaultEligibility(result) {
    return asTrimmedString(result).toUpperCase() !== RESULT_ABORTED;
  }

  /** Only an abort needs a reason. */
  function requiresAbortReason(result) {
    return asTrimmedString(result).toUpperCase() === RESULT_ABORTED;
  }

  /**
   * The message for a result, or `null` to clear the display, or `undefined`
   * when the result is not one this app knows how to announce.
   *
   * @param {string} result
   * @param {{formattedTime?: string}} [context] `formattedTime` is clues.js's
   *   `formatTimePlayed()` output — the GM clock's reading, frozen at Stop.
   * @returns {string|null|undefined}
   */
  function playerMessage(result, context) {
    const key = asTrimmedString(result).toUpperCase();
    const builder = PLAYER_MESSAGES[key];
    if (!builder) return undefined;
    const formattedTime = (context && context.formattedTime) || "0:00";
    return builder(formattedTime);
  }

  /**
   * The record-shaped subset of a session that the Finish dialog owns. Safe to
   * call on anything; the result is always the same five keys.
   *
   * Note `aborted` is derived, never taken from the input: it is a duplicate of
   * `result` in the record shape (plan "Storage model") and the two must not be
   * able to disagree.
   *
   * @param {{result?: string, notes?: string, abortReason?: string,
   *          leaderboardEligible?: boolean}} [raw]
   */
  function normalize(raw) {
    const source = raw && typeof raw === "object" ? raw : {};
    const result = asTrimmedString(source.result).toUpperCase();
    const abortReason = asTrimmedString(source.abortReason).slice(
      0,
      MAX_ABORT_REASON_LENGTH
    );

    return {
      result,
      notes: asTrimmedString(source.notes).slice(0, MAX_NOTES_LENGTH),
      // A reason only belongs on an abort. Carrying one on an ESCAPED record
      // would put an explanation next to a game that needs none.
      abortReason: result === RESULT_ABORTED ? abortReason || null : null,
      leaderboardEligible:
        typeof source.leaderboardEligible === "boolean"
          ? source.leaderboardEligible
          : defaultEligibility(result),
      aborted: result === RESULT_ABORTED,
    };
  }

  /**
   * The dialog's gate, and the service's second line of defence. Returns every
   * problem at once, the same convention gameDetails.validate() uses.
   *
   * @param {object} [raw]
   * @returns {{ok: boolean, errors: string[], fields: string[], details: object}}
   */
  function validate(raw) {
    const source = raw && typeof raw === "object" ? raw : {};
    const errors = [];
    const fields = [];

    const result = asTrimmedString(source.result).toUpperCase();

    if (!result) {
      errors.push("Choose a result.");
      fields.push("result");
    } else if (!isResult(result)) {
      errors.push(`"${source.result}" is not a valid result.`);
      fields.push("result");
    }

    // An abort with no reason is the one thing this form must not accept: the
    // reason is the entire value of recording the abort at all.
    if (result === RESULT_ABORTED && !asTrimmedString(source.abortReason)) {
      errors.push("An aborted game needs a reason.");
      fields.push("abortReason");
    }

    if (asTrimmedString(source.notes).length > MAX_NOTES_LENGTH) {
      errors.push(`Notes must be ${MAX_NOTES_LENGTH} characters or fewer.`);
      fields.push("notes");
    }

    if (
      asTrimmedString(source.abortReason).length > MAX_ABORT_REASON_LENGTH
    ) {
      errors.push(
        `The abort reason must be ${MAX_ABORT_REASON_LENGTH} characters or fewer.`
      );
      fields.push("abortReason");
    }

    return {
      ok: errors.length === 0,
      errors,
      fields,
      details: normalize(source),
    };
  }

  /** `MM:SS`, matching gameSession.formatDuration() and the timer's display. */
  function formatClock(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    const mm = String(Math.floor(total / 60)).padStart(2, "0");
    const ss = String(total % 60).padStart(2, "0");
    return `${mm}:${ss}`;
  }

  return {
    RESULT_ESCAPED,
    RESULT_FAILED,
    RESULT_ABORTED,
    RESULT_IN_PROGRESS,
    RESULTS,
    RESULT_VALUES,
    DEFAULT_STOP_RESULT,
    MAX_ABORT_REASON_LENGTH,
    MAX_NOTES_LENGTH,
    DEFAULT_ORPHAN_ABORT_REASON,
    SUPERSEDED_ABORT_REASON,
    PLAYER_MESSAGES,

    isResult,
    defaultEligibility,
    requiresAbortReason,
    playerMessage,
    normalize,
    validate,
    formatClock,
  };
});
