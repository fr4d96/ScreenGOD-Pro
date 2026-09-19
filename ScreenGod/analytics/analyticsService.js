// analytics/analyticsService.js
//
// Stage 6 (LEADERBOARD_PLAN.md) — every number the Leaderboard and Analytics
// tabs show, and every number the workbook's Leaderboard sheet shows.
//
// THIS FILE IS PURE. No `fs`, no `electron`, no `require` of anything that
// reaches either. It takes the two journal arrays (sessions, hint events) plus
// a filter object and returns plain data. That is deliberate and load-bearing:
//
//   - it is the SAME code behind the modal and behind storage/excelExporter.js,
//     so the workbook and the UI cannot disagree about who won;
//   - it is reachable from `node --test` without an Electron runtime, which is
//     the only way to test the filtering rules below at the density they need.
//
// ---------------------------------------------------------------------------
// THE TWO INDEPENDENT GATES  (the single most important rule in this file)
// ---------------------------------------------------------------------------
//
// A session appears on the leaderboard only when BOTH hold:
//
//     result === "ESCAPED"        AND        leaderboardEligible === true
//
// They are not the same question and must never be collapsed into one.
//
//   `result` is WHAT HAPPENED.
//   `leaderboardEligible` is WHETHER THE GAME WAS PLAYED FAIRLY — the GM's
//   judgement, not a ranking instruction.
//
// Stage 5 deliberately saves a FAILED game with `leaderboardEligible: true`
// (see gameResults.defaultEligibility and commit bbba241): the team played a
// clean game, they just did not get out. Ticking that box must not put them in
// a ranking of escapes. Conversely Stage 5 FORCES `leaderboardEligible: false`
// on an orphan-recovered session, whose `completionSeconds` is 0 because the
// clock was never stopped — an escape that must not rank as a 0-second win.
//
// Note the eligibility test is `=== true`, not `!== false`. Stage 1's inline
// `buildLeaderboardRows` (which this file replaces) used the loose form, which
// would have admitted a record with the field missing entirely — e.g. a
// hand-edited journal, or a record written before Stage 5 existed. A permanent
// ranking should require the flag to be actually present and actually true.
//
// ---------------------------------------------------------------------------
// THE OTHER FILTERING RULES
// ---------------------------------------------------------------------------
//
// IN_PROGRESS is excluded from EVERYTHING. It is a game being played right now,
// or one waiting on a "Decide Later" verdict; it has `completionSeconds: 0` and
// no result. It is not a data point yet, so it is dropped before any metric is
// computed rather than special-cased inside each one.
//
// ABORTED is excluded from the ESCAPE-RATE DENOMINATOR entirely:
//
//     escapeRate = escaped / (escaped + failed)
//
// A fire alarm is neither a win nor a loss, and counting it as a loss would
// punish a room for an evacuation. Aborts are reported on their own instead,
// as a count and an abort rate over all finished games.
//
// ---------------------------------------------------------------------------
// STATED CONVENTIONS  (the report asks for these by name)
// ---------------------------------------------------------------------------
//
// MEDIAN, EVEN-SIZED SET: the arithmetic mean of the two middle values,
//   rounded to the nearest whole second. The alternative (take the lower of the
//   two) is a real games's real time and arguably more honest, but it makes the
//   median of {40:00, 50:00} read 40:00, which a GM reads as wrong. Rounding
//   keeps the value a whole second so it formats as MM:SS with no truncation.
//
// WHICH GAMES FEED A TIMING METRIC: medians, fastest/slowest and the overtime
//   statistics are computed over LEADERBOARD-ELIGIBLE ESCAPES only — exactly
//   the leaderboard's own population. Not snobbery: an ineligible escape may be
//   an orphan-recovered record whose completionSeconds is a placeholder 0, and
//   one of those drags a median to nonsense. Outcome metrics (escape rate,
//   counts, abort rate) use every finished game regardless of eligibility,
//   because an ineligible escape still escaped.
//
// WHICH GAMES FEED A HINT METRIC: average hints per game and no-hint games are
//   computed over ESCAPED + FAILED (i.e. the escape-rate denominator), NOT over
//   aborts. `hintCount` is trustworthy on every record including recovered ones
//   (Stage 5 derives it from the hint journal), so eligibility is not required
//   here — but an aborted game was cut short, so its hint count is not
//   comparable to a game that ran its course.
//
// "% OF GAMES" in Most Used Clues: the denominator is GAMES PLAYED IN THE
//   CURRENT FILTER — every non-IN_PROGRESS session the filters admit, aborts
//   included. The numerator is the number of DISTINCT games the clue was used
//   in, not its raw use count, so the percentage is bounded at 100% even when a
//   GM shows the same clue three times in one game. `uses` (the raw count) is
//   reported alongside it, and the two differ on purpose.
//
// EMPTY SETS: every average, median and rate returns `null` — never NaN, never
//   0/0, never a misleading 0. `null` is the caller's cue to render an em dash.
//   A fresh install opens this modal with zero games and must look empty, not
//   look like a room with a 0% escape rate.

(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  } else {
    root.analyticsService = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const RESULT_ESCAPED = "ESCAPED";
  const RESULT_FAILED = "FAILED";
  const RESULT_ABORTED = "ABORTED";
  const RESULT_IN_PROGRESS = "IN_PROGRESS";

  // The plan requires All Time and This Month at minimum. The other three are
  // the same two lines of date arithmetic each, and "how did we do today" is
  // the question a GM actually asks at the end of a shift.
  const PERIOD_ALL = "all";
  const PERIOD_TODAY = "today";
  const PERIOD_WEEK = "week";
  const PERIOD_MONTH = "month";
  const PERIOD_YEAR = "year";

  const PERIODS = [
    { value: PERIOD_ALL, label: "All Time" },
    { value: PERIOD_TODAY, label: "Today" },
    { value: PERIOD_WEEK, label: "This Week" },
    { value: PERIOD_MONTH, label: "This Month" },
    { value: PERIOD_YEAR, label: "This Year" },
  ];

  const PERIOD_VALUES = PERIODS.map((p) => p.value);

  // How many rows the Most Used Clues table shows. Enough to be useful in a
  // 94-clue room without turning the tab into a second leaderboard.
  const MOST_USED_CLUES_LIMIT = 10;

  // -------------------------------------------------------------------------
  // Small helpers
  // -------------------------------------------------------------------------

  function asArray(value) {
    return Array.isArray(value) ? value : [];
  }

  function asTrimmedString(value) {
    if (value === null || value === undefined) return "";
    return String(value).trim();
  }

  /** A record's result, upper-cased; "" when absent. */
  function resultOf(session) {
    return asTrimmedString(session && session.result).toUpperCase();
  }

  /** Finite number or `fallback`. Journals are hand-editable; trust nothing. */
  function numberOr(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  /** Local-time `YYYY-MM-DD` for a Date. Matches gameSessionService's own. */
  function dateKey(date) {
    const yyyy = date.getFullYear();
    const mm = String(date.getMonth() + 1).padStart(2, "0");
    const dd = String(date.getDate()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd}`;
  }

  /**
   * The local calendar day a session belongs to, as `YYYY-MM-DD`.
   *
   * `gameDate` is already exactly that (gameSessionService.formatGameDate), so
   * it is used verbatim when present — string comparison against another
   * `YYYY-MM-DD` is timezone-proof and cheap. The fallbacks are ISO instants,
   * whose first ten characters are the UTC day and NOT necessarily the local
   * one, so those are parsed and re-formatted locally instead of sliced.
   *
   * @returns {string} "" when the record carries no usable date at all.
   */
  function sessionDateKey(session) {
    if (!session) return "";

    const gameDate = asTrimmedString(session.gameDate);
    if (/^\d{4}-\d{2}-\d{2}/.test(gameDate)) return gameDate.slice(0, 10);

    for (const field of ["sessionCreatedAt", "timerStartedAt", "gameEndedAt"]) {
      const raw = asTrimmedString(session[field]);
      if (!raw) continue;
      const parsed = new Date(raw);
      if (!Number.isNaN(parsed.getTime())) return dateKey(parsed);
    }
    return "";
  }

  /**
   * The local clock time a session started, as `HH:MM`.
   *
   * Shown beside the date so two games on the same day are tellable apart —
   * "the 2pm game" is how a venue actually refers to a slot.
   *
   * Derived from when the countdown STARTED rather than when the game ended,
   * because that is the moment a GM associates with a booking. Falls back to
   * session creation (Start pressed, before the intro video) and finally to
   * the end, so a record is only timeless if it carries no instant at all.
   *
   * Parsed and re-formatted with local getters, never sliced out of the ISO
   * string: an ISO instant's characters are UTC, and a 22:31Z game is 10:31
   * the NEXT MORNING here. That is the same trap `sessionDateKey` documents.
   *
   * @returns {string} "" when the record carries no usable instant.
   */
  function sessionTimeLabel(session) {
    if (!session) return "";

    for (const field of ["timerStartedAt", "sessionCreatedAt", "gameEndedAt"]) {
      const raw = asTrimmedString(session[field]);
      if (!raw) continue;
      const parsed = new Date(raw);
      if (Number.isNaN(parsed.getTime())) continue;
      return `${String(parsed.getHours()).padStart(2, "0")}:${String(
        parsed.getMinutes()
      ).padStart(2, "0")}`;
    }
    return "";
  }

  /**
   * The inclusive `YYYY-MM-DD` window a period covers, relative to `now`.
   * `null` means unbounded (All Time).
   *
   * The week runs Monday..Sunday — the escape-room working week, and what the
   * rest of the world outside the US means by "this week".
   *
   * @param {string} period
   * @param {Date} [now]
   * @returns {{from: string, to: string}|null}
   */
  function periodRange(period, now = new Date()) {
    const key = asTrimmedString(period).toLowerCase() || PERIOD_ALL;
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

    if (key === PERIOD_TODAY) {
      return { from: dateKey(today), to: dateKey(today) };
    }

    if (key === PERIOD_WEEK) {
      // getDay(): 0 = Sunday. Monday is 1, so Sunday is 6 days INTO the week.
      const offset = (today.getDay() + 6) % 7;
      const start = new Date(today);
      start.setDate(today.getDate() - offset);
      const end = new Date(start);
      end.setDate(start.getDate() + 6);
      return { from: dateKey(start), to: dateKey(end) };
    }

    if (key === PERIOD_MONTH) {
      const start = new Date(today.getFullYear(), today.getMonth(), 1);
      const end = new Date(today.getFullYear(), today.getMonth() + 1, 0);
      return { from: dateKey(start), to: dateKey(end) };
    }

    if (key === PERIOD_YEAR) {
      const start = new Date(today.getFullYear(), 0, 1);
      const end = new Date(today.getFullYear(), 11, 31);
      return { from: dateKey(start), to: dateKey(end) };
    }

    return null; // All Time, and any unrecognised value.
  }

  /**
   * Median of a list of numbers.
   *
   * Odd count: the middle value. Even count: the mean of the two middle
   * values, ROUNDED to the nearest integer (see the conventions note at the
   * top of this file). Empty: `null`, never NaN.
   *
   * @param {number[]} values
   * @returns {number|null}
   */
  function median(values) {
    const numbers = asArray(values)
      .map((v) => Number(v))
      .filter((v) => Number.isFinite(v))
      .sort((a, b) => a - b);

    if (numbers.length === 0) return null;

    const middle = Math.floor(numbers.length / 2);
    if (numbers.length % 2 === 1) return numbers[middle];
    return Math.round((numbers[middle - 1] + numbers[middle]) / 2);
  }

  /** Mean, rounded to `decimals`. `null` on an empty set. */
  function mean(values, decimals = 0) {
    const numbers = asArray(values)
      .map((v) => Number(v))
      .filter((v) => Number.isFinite(v));
    if (numbers.length === 0) return null;
    const total = numbers.reduce((sum, v) => sum + v, 0);
    const factor = Math.pow(10, decimals);
    return Math.round((total / numbers.length) * factor) / factor;
  }

  /**
   * A ratio as a percentage rounded to one decimal, or `null` when the
   * denominator is zero. This is the ONE place 0/0 is turned into something
   * renderable, so no caller has to remember to check.
   */
  function rate(numerator, denominator) {
    if (!denominator) return null;
    return Math.round((numerator / denominator) * 1000) / 10;
  }

  // -------------------------------------------------------------------------
  // The gates
  // -------------------------------------------------------------------------

  /** A game that has been played and given a verdict. Excludes IN_PROGRESS. */
  function isFinished(session) {
    const result = resultOf(session);
    return (
      result === RESULT_ESCAPED ||
      result === RESULT_FAILED ||
      result === RESULT_ABORTED
    );
  }

  /** Neither a win nor a loss: excluded from the escape-rate denominator. */
  function isDecided(session) {
    const result = resultOf(session);
    return result === RESULT_ESCAPED || result === RESULT_FAILED;
  }

  /**
   * THE LEADERBOARD GATE. Both halves, deliberately spelled out.
   *
   * `leaderboardEligible === true` is strict: a record with the flag absent
   * does not rank. See the header note.
   */
  function isLeaderboardEntry(session) {
    if (!session) return false;
    if (resultOf(session) !== RESULT_ESCAPED) return false;
    return session.leaderboardEligible === true;
  }

  // -------------------------------------------------------------------------
  // Filters
  // -------------------------------------------------------------------------

  /**
   * Normalize whatever the UI (or a test) hands over into the three filters.
   * An empty string means "all" for room and staff; an unknown period falls
   * back to All Time rather than silently hiding every game.
   *
   * @param {{roomId?: string, staffId?: string, period?: string}} [raw]
   */
  function normalizeFilters(raw) {
    const source = raw && typeof raw === "object" ? raw : {};
    const period = asTrimmedString(source.period).toLowerCase();
    return {
      roomId: asTrimmedString(source.roomId),
      staffId: asTrimmedString(source.staffId),
      period: PERIOD_VALUES.indexOf(period) !== -1 ? period : PERIOD_ALL,
    };
  }

  /**
   * Apply room + period + staff together, and drop IN_PROGRESS.
   *
   * Order matters only for cost, not for correctness — the three conditions are
   * independent, so they compose in any order and a test can assert any pair.
   *
   * @param {object[]} sessions
   * @param {object} [filters]
   * @param {{now?: Date}} [options]
   * @returns {object[]}
   */
  function filterSessions(sessions, filters, options = {}) {
    const f = normalizeFilters(filters);
    const range = periodRange(f.period, options.now || new Date());

    return asArray(sessions).filter((session) => {
      // IN_PROGRESS never reaches a metric. A live game is not a data point.
      if (!isFinished(session)) return false;

      if (f.roomId && asTrimmedString(session.roomId) !== f.roomId) return false;
      if (f.staffId && asTrimmedString(session.staffId) !== f.staffId) {
        return false;
      }

      if (range) {
        const key = sessionDateKey(session);
        // A record with no usable date cannot be shown to be inside a bounded
        // window, so it is excluded from one. It still appears under All Time.
        if (!key) return false;
        if (key < range.from || key > range.to) return false;
      }

      return true;
    });
  }

  // -------------------------------------------------------------------------
  // Hint events
  // -------------------------------------------------------------------------

  /**
   * Hint events grouped by session id, each list ordered by sequence number.
   * The same shape excelExporter.js already builds, so it can pass its own map
   * straight in rather than rebuilding it.
   * @returns {Map<string, object[]>}
   */
  function groupHintEventsBySession(hintEvents) {
    const map = new Map();
    for (const event of asArray(hintEvents)) {
      if (!event) continue;
      const id = asTrimmedString(event.sessionId);
      if (!id) continue;
      if (!map.has(id)) map.set(id, []);
      map.get(id).push(event);
    }
    for (const list of map.values()) {
      list.sort((a, b) => (a.sequenceNumber || 0) - (b.sequenceNumber || 0));
    }
    return map;
  }

  /**
   * How many hints a session recorded. Prefers the record's own `hintCount`
   * (written from the live in-memory counter, which cannot race a queued hint
   * write) and falls back to counting rows.
   */
  function hintCountFor(session, hintsBySession) {
    const stored = Number(session && session.hintCount);
    if (Number.isFinite(stored) && stored >= 0) return stored;
    const events = hintsBySession.get(asTrimmedString(session.sessionId));
    return events ? events.length : 0;
  }

  /**
   * THE MOST-USED-CLUES GROUPING KEY.
   *
   * By `clueLabel` + `containerName`, NEVER by `clueId`. Stage 4's identity
   * decision (control_section/hintDetails.js) exists because clue ids in this
   * app are `max+1` and are REUSED the moment the newest clue is deleted — so
   * two entirely different clues can and do share an id, and grouping by id
   * silently merges them into one row that is wrong in both directions.
   *
   * The container name is part of the key rather than decoration: "Try the
   * drawer" in the Study and "Try the drawer" in the Vault are two clues, and a
   * GM reading this table needs to know which one is being over-used.
   *
   * Case- and whitespace-insensitive, so a re-typed clue that differs only in
   * spacing does not split into two rows.
   */
  function clueGroupKey(event) {
    const label = asTrimmedString(event && event.clueLabel).toLowerCase();
    const container = asTrimmedString(
      event && event.containerName
    ).toLowerCase();
    return `${container} ${label}`;
  }

  /**
   * Most-used clues across a set of sessions.
   *
   * @param {object[]} sessions the already-filtered finished games.
   * @param {Map<string, object[]>} hintsBySession
   * @param {{limit?: number}} [options]
   * @returns {Array<{rank, clueLabel, containerName, uses, gameCount,
   *                  percentOfGames}>}
   */
  function buildMostUsedClues(sessions, hintsBySession, options = {}) {
    const limit = numberOr(options.limit, MOST_USED_CLUES_LIMIT);
    const gamesPlayed = sessions.length;
    const groups = new Map();

    for (const session of sessions) {
      const events = hintsBySession.get(asTrimmedString(session.sessionId));
      if (!events || events.length === 0) continue;

      // Per-session set, so a clue shown three times in one game counts three
      // USES but only one GAME. That is what keeps `% of Games` <= 100.
      const seenThisGame = new Set();

      for (const event of events) {
        const label = asTrimmedString(event.clueLabel);
        const text = asTrimmedString(event.clueText);
        if (!label && !text) continue;

        const key = clueGroupKey(event);
        let group = groups.get(key);
        if (!group) {
          group = {
            clueLabel: label || text,
            containerName: asTrimmedString(event.containerName) || null,
            uses: 0,
            gameCount: 0,
          };
          groups.set(key, group);
        }
        group.uses += 1;
        if (!seenThisGame.has(key)) {
          seenThisGame.add(key);
          group.gameCount += 1;
        }
      }
    }

    return Array.from(groups.values())
      .sort(
        (a, b) =>
          b.uses - a.uses ||
          b.gameCount - a.gameCount ||
          a.clueLabel.localeCompare(b.clueLabel)
      )
      .slice(0, Math.max(0, limit))
      .map((group, index) => ({
        rank: index + 1,
        clueLabel: group.clueLabel,
        containerName: group.containerName,
        uses: group.uses,
        gameCount: group.gameCount,
        // Denominator: games played in the current filter (aborts included).
        percentOfGames: rate(group.gameCount, gamesPlayed),
      }));
  }

  // -------------------------------------------------------------------------
  // Leaderboard
  // -------------------------------------------------------------------------

  /**
   * The ranking. Completion seconds ASCENDING, no hint penalty (plan §14) —
   * hints are carried on the row for display only and never touch the order.
   *
   * TIE-BREAKING, in order: fewer hints first (two teams on the same second is
   * a real possibility in a 60-minute room, and the one that asked for less
   * help is the better run), then earlier date, then team name. Fully
   * deterministic, so the modal and the workbook produce byte-identical
   * orderings from the same journal.
   *
   * `rank` is DENSE over the sorted rows (1, 2, 3…) rather than competition
   * ranking: the tie-break above makes exact ties vanishingly unlikely, and a
   * leaderboard with two "3"s and no "4" reads as a bug to a GM.
   *
   * @param {object[]} sessions already filtered by `filterSessions`.
   * @param {Map<string, object[]>} hintsBySession
   * @returns {Array<object>} row objects, ready for the table or the sheet.
   */
  function buildLeaderboard(sessions, hintsBySession) {
    return asArray(sessions)
      .filter(isLeaderboardEntry)
      .map((session) => ({
        session,
        completionSeconds: numberOr(session.completionSeconds, 0),
        hints: hintCountFor(session, hintsBySession),
      }))
      .sort(
        (a, b) =>
          a.completionSeconds - b.completionSeconds ||
          a.hints - b.hints ||
          sessionDateKey(a.session).localeCompare(sessionDateKey(b.session)) ||
          asTrimmedString(a.session.teamName).localeCompare(
            asTrimmedString(b.session.teamName)
          )
      )
      .map((entry, index) => ({
        rank: index + 1,
        sessionId: entry.session.sessionId || "",
        teamName: asTrimmedString(entry.session.teamName),
        roomName:
          asTrimmedString(entry.session.roomName) ||
          asTrimmedString(entry.session.roomId),
        completionSeconds: entry.completionSeconds,
        hints: entry.hints,
        overtimeSeconds: numberOr(entry.session.overtimeSeconds, 0),
        // The id travels WITH the name, and that pairing is the point. The
        // leaderboard's per-row editor has to pre-select this person in a
        // dropdown of staff, and the only other way to find them would be to
        // match the display name against the staff list - which quietly
        // reassigns the game whenever two people share a first name, or when
        // somebody has since been renamed. An id cannot be ambiguous.
        staffId: asTrimmedString(entry.session.staffId),
        staffName: asTrimmedString(entry.session.staffName),
        gameDate: sessionDateKey(entry.session),
        gameTime: sessionTimeLabel(entry.session),
        // The hints of this game, so clicking the Hints cell can show which
        // ones were actually given and how far in.
        hintBreakdown: buildHintBreakdown(entry.session.sessionId, hintsBySession),
      }));
  }

  /**
   * The hints of one game, in the order they reached the players.
   *
   * What the original plan's §9 calls the reconstructable detailed sequence:
   *
   *     14:22 — Clock Puzzle — Look under the rug
   *     25:37 — Mirror Puzzle — Check behind the glass
   *
   * `elapsedSeconds` is official elapsed time (Stage 4 computes it in the main
   * process from the session's timestamps, never from the visual clock), so
   * these read as "how far into the game", not wall-clock times of day.
   *
   * Ordered by `sequenceNumber` rather than by `sentAt`: the sequence is the
   * authority, and two hints sent in the same second must still order.
   */
  function buildHintBreakdown(sessionId, hintsBySession) {
    const events = hintsBySession.get(asTrimmedString(sessionId)) || [];

    return events
      .slice()
      .sort(
        (a, b) =>
          numberOr(a.sequenceNumber, 0) - numberOr(b.sequenceNumber, 0)
      )
      .map((event) => ({
        sequenceNumber: numberOr(event.sequenceNumber, 0),
        elapsedSeconds: numberOr(event.elapsedSeconds, 0),
        containerName: asTrimmedString(event.containerName),
        clueLabel: asTrimmedString(event.clueLabel),
        hintType: asTrimmedString(event.hintType) || "PRESET",
      }));
  }

  /** How many recent games the history list shows before it stops. */
  const RECENT_GAMES_LIMIT = 25;

  /**
   * Recent Game History — the original plan's §18 "optional later section".
   *
   * The counterpart to `buildLeaderboard`, and deliberately its opposite: the
   * leaderboard shows ONLY ranked escapes, which means a GM who finishes a
   * game as FAILED or ABORTED gets no confirmation anywhere in the app that it
   * was recorded. This shows every finished game in the current filter,
   * newest first, whatever its result.
   *
   * `hasTrustedTime` marks whether the clock was ever actually stopped on the
   * game. A session recovered by the orphan prompt carries completionSeconds 0
   * from a clock nobody froze; rendering that as "00:00" would read as a
   * miraculous escape. The UI shows a dash instead.
   *
   * @param {object[]} sessions already filtered by `filterSessions`.
   * @param {Map<string, object[]>} hintsBySession
   * @param {{limit?: number}} [options]
   */
  function buildRecentGames(sessions, hintsBySession, options = {}) {
    const limit = numberOr(options.limit, RECENT_GAMES_LIMIT);

    return asArray(sessions)
      .filter(isFinished)
      .slice()
      .sort((a, b) => {
        // Newest first. gameEndedAt is the moment the clock was frozen;
        // sessionCreatedAt covers a record that never got one.
        const at = asTrimmedString(a.gameEndedAt || a.sessionCreatedAt);
        const bt = asTrimmedString(b.gameEndedAt || b.sessionCreatedAt);
        return bt.localeCompare(at) ||
          asTrimmedString(b.sessionId).localeCompare(asTrimmedString(a.sessionId));
      })
      .slice(0, Math.max(0, limit))
      .map((session) => ({
        sessionId: asTrimmedString(session.sessionId),
        result: resultOf(session),
        teamName: asTrimmedString(session.teamName),
        roomName:
          asTrimmedString(session.roomName) || asTrimmedString(session.roomId),
        completionSeconds: numberOr(session.completionSeconds, 0),
        hasTrustedTime: Boolean(asTrimmedString(session.gameEndedAt)),
        overtimeSeconds: numberOr(session.overtimeSeconds, 0),
        hints: hintCountFor(session, hintsBySession),
        // See buildLeaderboard above: the editor needs the id, not the name.
        staffId: asTrimmedString(session.staffId),
        staffName: asTrimmedString(session.staffName),
        gameDate: sessionDateKey(session),
        gameTime: sessionTimeLabel(session),
        hintBreakdown: buildHintBreakdown(session.sessionId, hintsBySession),
        leaderboardEligible: session.leaderboardEligible === true,
        abortReason: asTrimmedString(session.abortReason),
        notes: asTrimmedString(session.notes),
      }));
  }

  // -------------------------------------------------------------------------
  // Analytics
  // -------------------------------------------------------------------------

  /**
   * Every metric on the Analytics tab, over an already-filtered session set.
   *
   * Every average / median / rate is `null` on an empty population. Counts are
   * genuine zeroes — "0 games played" is a fact; "0% escape rate over no
   * games" is not.
   *
   * @param {object[]} sessions already filtered by `filterSessions`.
   * @param {Map<string, object[]>} hintsBySession
   * @param {{mostUsedCluesLimit?: number}} [options]
   */
  function computeMetrics(sessions, hintsBySession, options = {}) {
    const finished = asArray(sessions);

    const escaped = finished.filter((s) => resultOf(s) === RESULT_ESCAPED);
    const failed = finished.filter((s) => resultOf(s) === RESULT_FAILED);
    const aborted = finished.filter((s) => resultOf(s) === RESULT_ABORTED);

    // The escape-rate denominator. Aborts are NOT here — that is the rule.
    const decided = escaped.length + failed.length;

    // Timing population: eligible escapes only. An ineligible escape may be an
    // orphan-recovered record carrying completionSeconds 0.
    const ranked = escaped.filter(isLeaderboardEntry);
    const rankedSeconds = ranked.map((s) => numberOr(s.completionSeconds, 0));

    // Hint population: escaped + failed, aborts excluded (a cut-short game's
    // hint count is not comparable), eligibility irrelevant.
    const hintPopulation = escaped.concat(failed);
    const hintCounts = hintPopulation.map((s) =>
      hintCountFor(s, hintsBySession)
    );

    // STAGE 7. The workbook's §22 sheet has a row called "No-Hint Escapes",
    // and the nearest thing this function returned was `noHintGames`, which
    // counts escapes AND failures. Filling that row from `noHintGames` would
    // have put a wrong number under a right label, and computing it inside
    // storage/excelExporter.js would have put a second implementation of
    // "which games count" outside this file. So it is computed here, once,
    // beside its sibling.
    //
    // Population: EVERY escape, eligible or not. Eligibility is a judgement
    // about whether a run was fair; "they got out without asking for help" is
    // a fact about the hint journal either way. (Contrast `overtimeGameCount`
    // just below, which stays over ranked escapes because an orphan-recovered
    // record carries overtimeSeconds 0 from a completion time nobody trusts.)
    const noHintEscapes = escaped.filter(
      (s) => hintCountFor(s, hintsBySession) === 0
    ).length;

    const overtimeGames = ranked.filter(
      (s) => numberOr(s.overtimeSeconds, 0) > 0
    );
    const overtimeSeconds = overtimeGames.map((s) =>
      numberOr(s.overtimeSeconds, 0)
    );

    return {
      gamesPlayed: finished.length,
      escapedCount: escaped.length,
      failedCount: failed.length,
      abortedCount: aborted.length,

      // escaped / (escaped + failed). Percentage, one decimal, null when the
      // denominator is empty. The numerator and denominator travel alongside
      // it so the UI can show "7 of 10" and the GM can check the arithmetic.
      escapeRate: rate(escaped.length, decided),
      escapeRateNumerator: escaped.length,
      escapeRateDenominator: decided,

      medianCompletionSeconds: median(rankedSeconds),
      // The original plan's §19.6 lists Fastest / Median / Average / Slowest
      // together. Average earns its place next to the median rather than
      // duplicating it: the gap between the two IS the reading. A room where
      // most teams finish near the median but a few grind into overtime pulls
      // the average well above it, and that skew is invisible from either
      // number alone. Same population as the rest — ranked escapes only.
      averageCompletionSeconds: mean(rankedSeconds, 0),
      fastestCompletionSeconds: rankedSeconds.length
        ? Math.min(...rankedSeconds)
        : null,
      slowestCompletionSeconds: rankedSeconds.length
        ? Math.max(...rankedSeconds)
        : null,
      rankedGameCount: ranked.length,

      averageHintsPerGame: mean(hintCounts, 1),
      medianHintsPerGame: median(hintCounts),
      totalHints: hintCounts.reduce((sum, n) => sum + n, 0),
      noHintGames: hintCounts.filter((n) => n === 0).length,
      noHintGameRate: rate(
        hintCounts.filter((n) => n === 0).length,
        hintPopulation.length
      ),
      hintPopulationCount: hintPopulation.length,

      // Escapes with zero hints. See the note above for why its population is
      // every escape rather than the ranked ones.
      noHintEscapes,
      escapedGameCount: escaped.length,

      overtimeGameCount: overtimeGames.length,
      overtimeRate: rate(overtimeGames.length, ranked.length),
      averageOvertimeSeconds: mean(overtimeSeconds, 0),
      medianOvertimeSeconds: median(overtimeSeconds),
      maxOvertimeSeconds: overtimeSeconds.length
        ? Math.max(...overtimeSeconds)
        : null,

      abortRate: rate(aborted.length, finished.length),

      mostUsedClues: buildMostUsedClues(finished, hintsBySession, {
        limit: options.mostUsedCluesLimit,
      }),
    };
  }

  // -------------------------------------------------------------------------
  // Filter option lists
  // -------------------------------------------------------------------------

  /**
   * The Room dropdown's options, from the data itself.
   *
   * roomId is still Stage 8's placeholder `"default"` on every record, so this
   * will return exactly one entry today — and that is fine. It is derived
   * rather than hardcoded precisely so the filter starts working the day
   * PLAN.md Phase 2 lands, with no change here.
   *
   * Built over ALL sessions rather than the filtered set: a dropdown whose
   * options disappear as you use it cannot be un-used.
   */
  function listRooms(sessions) {
    const seen = new Map();
    for (const session of asArray(sessions)) {
      if (!isFinished(session)) continue;
      const id = asTrimmedString(session.roomId);
      if (!id || seen.has(id)) continue;
      seen.set(id, {
        roomId: id,
        roomName: asTrimmedString(session.roomName) || id,
      });
    }
    return Array.from(seen.values()).sort((a, b) =>
      a.roomName.localeCompare(b.roomName)
    );
  }

  /**
   * The Staff dropdown's options, from the SESSIONS rather than staff.json.
   *
   * Deliberate: a Game Master who has been deactivated still ran the games they
   * ran, and filtering by them has to keep working. staff.json answers "who can
   * start a game today"; this answers "whose games are in this journal".
   */
  function listStaff(sessions) {
    const seen = new Map();
    for (const session of asArray(sessions)) {
      if (!isFinished(session)) continue;
      const id = asTrimmedString(session.staffId);
      const name = asTrimmedString(session.staffName);
      if (!id) continue;
      if (!seen.has(id)) seen.set(id, { staffId: id, staffName: name || id });
    }
    return Array.from(seen.values()).sort((a, b) =>
      a.staffName.localeCompare(b.staffName)
    );
  }

  // -------------------------------------------------------------------------
  // The one call the UI and the exporter both make
  // -------------------------------------------------------------------------

  /**
   * Everything both tabs need, from the two journal arrays and a filter.
   *
   * ONE entry point on purpose: the modal renders `report.leaderboard` and
   * `report.metrics`, and storage/excelExporter.js builds its Leaderboard sheet
   * from `report.leaderboard` — so the workbook and the screen cannot disagree
   * about who won, which is the whole reason Stage 6 replaces the exporter's
   * inline derivation.
   *
   * @param {object[]} sessions raw `sessions.json` records.
   * @param {object[]} hintEvents raw `hint-events.json` records.
   * @param {{roomId?: string, staffId?: string, period?: string}} [filters]
   * @param {{now?: Date, mostUsedCluesLimit?: number,
   *          hintsBySession?: Map<string, object[]>}} [options]
   */
  function buildReport(sessions, hintEvents, filters, options = {}) {
    const normalizedFilters = normalizeFilters(filters);
    const now = options.now || new Date();
    const hintsBySession =
      options.hintsBySession || groupHintEventsBySession(hintEvents);

    const filtered = filterSessions(sessions, normalizedFilters, { now });

    return {
      filters: normalizedFilters,
      periodRange: periodRange(normalizedFilters.period, now),
      generatedAt: now.toISOString(),

      rooms: listRooms(sessions),
      staff: listStaff(sessions),
      periods: PERIODS,

      // How many finished games exist at all, so the UI can tell "no games yet"
      // apart from "no games match these filters" — two very different empty
      // states with two very different fixes.
      totalFinishedGames: asArray(sessions).filter(isFinished).length,

      leaderboard: buildLeaderboard(filtered, hintsBySession),
      // Every finished game in the filter, newest first — including the
      // failures and aborts the leaderboard deliberately hides.
      recentGames: buildRecentGames(filtered, hintsBySession, {
        limit: options.recentGamesLimit,
      }),
      metrics: computeMetrics(filtered, hintsBySession, {
        mostUsedCluesLimit: options.mostUsedCluesLimit,
      }),
    };
  }

  return {
    RESULT_ESCAPED,
    RESULT_FAILED,
    RESULT_ABORTED,
    RESULT_IN_PROGRESS,
    PERIOD_ALL,
    PERIOD_TODAY,
    PERIOD_WEEK,
    PERIOD_MONTH,
    PERIOD_YEAR,
    PERIODS,
    PERIOD_VALUES,
    MOST_USED_CLUES_LIMIT,

    // gates
    isFinished,
    isDecided,
    isLeaderboardEntry,

    // pure maths
    median,
    mean,
    rate,

    // dates
    dateKey,
    sessionDateKey,
    sessionTimeLabel,
    periodRange,

    // filtering
    normalizeFilters,
    filterSessions,

    // derivation
    groupHintEventsBySession,
    hintCountFor,
    clueGroupKey,
    buildMostUsedClues,
    buildLeaderboard,
    buildRecentGames,
    buildHintBreakdown,
    computeMetrics,
    listRooms,
    listStaff,
    buildReport,
  };
});
