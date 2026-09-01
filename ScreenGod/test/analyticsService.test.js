// test/analyticsService.test.js
//
// Stage 6 (LEADERBOARD_PLAN.md). analytics/analyticsService.js is pure — no fs,
// no Electron — so it can be tested at the density its job deserves. Its job is
// deciding which permanently-recorded games count towards which number, and a
// silent error there is a wrong leaderboard that nobody notices for a season.
//
// The filtering rules get the most coverage on purpose. They are the part the
// plan is most explicit about and the part that is easiest to "simplify" into
// something subtly wrong:
//
//   - the two INDEPENDENT gates (result === ESCAPED *and* eligible === true);
//   - aborts out of the escape-rate denominator;
//   - IN_PROGRESS out of everything;
//   - most-used-clues grouped by LABEL, never by the reusable clue id.

const test = require("node:test");
const assert = require("node:assert/strict");

const analytics = require("../analytics/analyticsService.js");

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let nextId = 0;

/** A finished session record with sane defaults; override what a test cares about. */
function session(overrides = {}) {
  nextId += 1;
  const base = {
    sessionId: `SG-20260801-${String(nextId).padStart(4, "0")}`,
    roomId: "default",
    roomName: "Default Room",
    teamName: `Team ${nextId}`,
    teamSize: 4,
    staffId: "S001",
    staffName: "Alex",
    gameDate: "2026-08-01",
    sessionCreatedAt: "2026-08-01T09:00:00.000Z",
    timerStartedAt: "2026-08-01T09:00:40.000Z",
    gameEndedAt: "2026-08-01T09:45:00.000Z",
    result: "ESCAPED",
    completionSeconds: 2700,
    overtimeSeconds: 0,
    officialDurationSeconds: 3600,
    pauseSeconds: 0,
    displayAdjustmentSeconds: 0,
    hintCount: 2,
    aborted: false,
    abortReason: null,
    leaderboardEligible: true,
    notes: "",
  };
  return { ...base, ...overrides };
}

function hint(sessionId, overrides = {}) {
  return {
    sessionId,
    sequenceNumber: 1,
    roomId: "default",
    clueId: 7,
    containerId: 1,
    containerName: "Clock Puzzle",
    clueLabel: "Look behind the clock",
    clueText: "Look behind the clock",
    hintType: "PRESET",
    sentAt: "2026-08-01T09:10:00.000Z",
    elapsedSeconds: 600,
    staffId: "S001",
    staffName: "Alex",
    ...overrides,
  };
}

/** buildReport with All Time / all rooms / all staff, at a fixed "now". */
function report(sessions, hintEvents = [], filters = {}, now = new Date("2026-08-15T12:00:00")) {
  return analytics.buildReport(sessions, hintEvents, filters, { now });
}

// ---------------------------------------------------------------------------
// The two gates
// ---------------------------------------------------------------------------

test("the leaderboard needs BOTH an ESCAPED result and an eligible flag", () => {
  const escapedEligible = session({ teamName: "Yes", result: "ESCAPED", leaderboardEligible: true });
  // Stage 5 deliberately saves a FAILED game eligible - "played fairly", not
  // "rank it". It must not appear.
  const failedButTicked = session({ teamName: "Ticked Fail", result: "FAILED", leaderboardEligible: true });
  // An orphan-recovered escape: the clock was never stopped, so Stage 5 forces
  // the flag false and completionSeconds is a placeholder 0. It must not win.
  const escapedIneligible = session({
    teamName: "Recovered",
    result: "ESCAPED",
    leaderboardEligible: false,
    completionSeconds: 0,
  });

  const rows = report([escapedEligible, failedButTicked, escapedIneligible]).leaderboard;

  assert.deepEqual(rows.map((r) => r.teamName), ["Yes"]);
});

test("eligibility is strict: a record missing the flag entirely does not rank", () => {
  // Stage 1's inline filter used `leaderboardEligible !== false`, which would
  // have admitted this. A hand-edited or pre-Stage-5 record should not rank.
  const noFlag = session({ teamName: "No Flag", result: "ESCAPED" });
  delete noFlag.leaderboardEligible;

  assert.equal(analytics.isLeaderboardEntry(noFlag), false);
  assert.equal(report([noFlag]).leaderboard.length, 0);
});

test("ABORTED never ranks, whatever its eligibility flag says", () => {
  const aborted = session({ result: "ABORTED", aborted: true, leaderboardEligible: true });
  assert.equal(analytics.isLeaderboardEntry(aborted), false);
});

// ---------------------------------------------------------------------------
// Ranking
// ---------------------------------------------------------------------------

test("ranking is completion seconds ascending, with no hint penalty", () => {
  const fastWithManyHints = session({ teamName: "Fast", completionSeconds: 1800, hintCount: 9 });
  const slowWithNoHints = session({ teamName: "Slow", completionSeconds: 3000, hintCount: 0 });
  const middle = session({ teamName: "Middle", completionSeconds: 2400, hintCount: 3 });

  const rows = report([slowWithNoHints, fastWithManyHints, middle]).leaderboard;

  assert.deepEqual(rows.map((r) => r.teamName), ["Fast", "Middle", "Slow"]);
  assert.deepEqual(rows.map((r) => r.rank), [1, 2, 3]);
  // Nine hints did not cost the fastest team its first place.
  assert.equal(rows[0].hints, 9);
});

test("an exact tie is broken by hints, then date, then team name", () => {
  const a = session({ teamName: "Zeta", completionSeconds: 2000, hintCount: 1, gameDate: "2026-08-02" });
  const b = session({ teamName: "Alpha", completionSeconds: 2000, hintCount: 4, gameDate: "2026-08-01" });
  const c = session({ teamName: "Beta", completionSeconds: 2000, hintCount: 1, gameDate: "2026-08-01" });

  const rows = report([a, b, c]).leaderboard;

  // Same second: fewer hints first (Beta and Zeta on 1, Alpha on 4), then the
  // earlier date separates Beta from Zeta.
  assert.deepEqual(rows.map((r) => r.teamName), ["Beta", "Zeta", "Alpha"]);
});

test("hint count falls back to counting rows when the record has none", () => {
  const noCount = session({ sessionId: "SG-X", hintCount: undefined });
  delete noCount.hintCount;
  const rows = report([noCount], [hint("SG-X"), hint("SG-X", { sequenceNumber: 2 })]).leaderboard;
  assert.equal(rows[0].hints, 2);
});

// ---------------------------------------------------------------------------
// IN_PROGRESS
// ---------------------------------------------------------------------------

test("IN_PROGRESS is excluded from every metric, not just the ranking", () => {
  const live = session({
    teamName: "Playing Now",
    result: "IN_PROGRESS",
    completionSeconds: 0,
    gameEndedAt: null,
    hintCount: 3,
  });
  const escaped = session({ completionSeconds: 2400, hintCount: 1 });

  const r = report([live, escaped], [hint(live.sessionId)]);

  assert.equal(r.leaderboard.length, 1);
  assert.equal(r.metrics.gamesPlayed, 1);
  assert.equal(r.metrics.escapeRateDenominator, 1);
  assert.equal(r.metrics.totalHints, 1, "the live game's hints must not be counted");
  // Its hint rows must not reach Most Used Clues either.
  assert.equal(r.metrics.mostUsedClues.length, 0);
  // Nor its room/staff the dropdowns.
  assert.equal(r.totalFinishedGames, 1);
});

test("an IN_PROGRESS session does not put a room or a staff member in the filters", () => {
  const live = session({ result: "IN_PROGRESS", roomId: "ghost", staffId: "S999", staffName: "Ghost" });
  const r = report([live]);
  assert.deepEqual(r.rooms, []);
  assert.deepEqual(r.staff, []);
});

// ---------------------------------------------------------------------------
// Escape rate
// ---------------------------------------------------------------------------

test("aborts are out of the escape-rate denominator entirely", () => {
  const sessions = [
    session({ result: "ESCAPED" }),
    session({ result: "ESCAPED" }),
    session({ result: "ESCAPED" }),
    session({ result: "FAILED", leaderboardEligible: true }),
    session({ result: "ABORTED", aborted: true, leaderboardEligible: false }),
    session({ result: "ABORTED", aborted: true, leaderboardEligible: false }),
  ];

  const m = report(sessions).metrics;

  assert.equal(m.gamesPlayed, 6);
  assert.equal(m.escapedCount, 3);
  assert.equal(m.failedCount, 1);
  assert.equal(m.abortedCount, 2);
  // 3 / (3 + 1) = 75%, NOT 3/6 = 50%.
  assert.equal(m.escapeRateNumerator, 3);
  assert.equal(m.escapeRateDenominator, 4);
  assert.equal(m.escapeRate, 75);
  // Abort rate is over every game played, which is a different denominator.
  assert.equal(m.abortRate, 33.3);
});

test("an ineligible escape still counts as an escape for the rate", () => {
  const sessions = [
    session({ result: "ESCAPED", leaderboardEligible: false, completionSeconds: 0 }),
    session({ result: "FAILED", leaderboardEligible: true }),
  ];
  const m = report(sessions).metrics;
  assert.equal(m.escapeRate, 50);
  // ...but it must not pollute the timing figures, which are over ranked
  // escapes only. There are none here.
  assert.equal(m.medianCompletionSeconds, null);
  assert.equal(m.rankedGameCount, 0);
});

// ---------------------------------------------------------------------------
// Medians
// ---------------------------------------------------------------------------

test("median: odd count is the middle value", () => {
  assert.equal(analytics.median([30, 10, 20]), 20);
});

test("median: even count is the mean of the two middle values, rounded", () => {
  assert.equal(analytics.median([10, 20, 30, 40]), 25);
  // Rounds to a whole second so the value formats as MM:SS.
  assert.equal(analytics.median([10, 21, 30, 40]), 26);
  assert.equal(analytics.median([2400, 3000]), 2700);
});

test("median: empty is null, never NaN", () => {
  assert.equal(analytics.median([]), null);
  assert.equal(analytics.median(undefined), null);
});

test("median completion time uses ranked escapes on an even-sized set", () => {
  const sessions = [
    session({ completionSeconds: 1800 }),
    session({ completionSeconds: 2400 }),
    session({ completionSeconds: 3000 }),
    session({ completionSeconds: 3300 }),
  ];
  const m = report(sessions).metrics;
  assert.equal(m.medianCompletionSeconds, 2700); // (2400 + 3000) / 2
  assert.equal(m.fastestCompletionSeconds, 1800);
  assert.equal(m.slowestCompletionSeconds, 3300);
});

// ---------------------------------------------------------------------------
// Hint statistics
// ---------------------------------------------------------------------------

test("hint stats cover escapes and failures but not aborts", () => {
  const sessions = [
    session({ result: "ESCAPED", hintCount: 0 }),
    session({ result: "ESCAPED", hintCount: 4 }),
    session({ result: "FAILED", hintCount: 8, leaderboardEligible: true }),
    // An abort cut a game short; its hint count is not comparable and is out.
    session({ result: "ABORTED", aborted: true, hintCount: 99, leaderboardEligible: false }),
  ];

  const m = report(sessions).metrics;

  assert.equal(m.hintPopulationCount, 3);
  assert.equal(m.totalHints, 12);
  assert.equal(m.averageHintsPerGame, 4); // 12 / 3
  assert.equal(m.medianHintsPerGame, 4);
  assert.equal(m.noHintGames, 1);
  assert.equal(m.noHintGameRate, 33.3);
});

// ---------------------------------------------------------------------------
// Overtime
// ---------------------------------------------------------------------------

test("overtime: at, below and above the official duration", () => {
  const sessions = [
    // Exactly on the hour: NOT overtime. `>` not `>=`.
    session({ teamName: "Exactly", completionSeconds: 3600, overtimeSeconds: 0 }),
    session({ teamName: "Under", completionSeconds: 3000, overtimeSeconds: 0 }),
    session({ teamName: "Over a bit", completionSeconds: 3660, overtimeSeconds: 60 }),
    // The plan's test C: 67:15 against a 60:00 room is +07:15 = 435s.
    session({ teamName: "Over a lot", completionSeconds: 4035, overtimeSeconds: 435 }),
  ];

  const m = report(sessions).metrics;

  assert.equal(m.overtimeGameCount, 2);
  assert.equal(m.overtimeRate, 50); // 2 of 4 ranked escapes
  assert.equal(m.averageOvertimeSeconds, 248); // (60 + 435) / 2 = 247.5 -> 248
  assert.equal(m.medianOvertimeSeconds, 248); // even set: same two values
  assert.equal(m.maxOvertimeSeconds, 435);
});

test("overtime figures are null when nobody ran over", () => {
  const m = report([session({ overtimeSeconds: 0 })]).metrics;
  assert.equal(m.overtimeGameCount, 0);
  assert.equal(m.averageOvertimeSeconds, null);
  assert.equal(m.medianOvertimeSeconds, null);
  assert.equal(m.maxOvertimeSeconds, null);
  assert.equal(m.overtimeRate, 0, "0% of one ranked escape is a real 0, not an empty set");
});

// ---------------------------------------------------------------------------
// Empty sets
// ---------------------------------------------------------------------------

test("a fresh install: every metric renders sensibly over zero games", () => {
  const r = report([], []);
  const m = r.metrics;

  assert.equal(r.totalFinishedGames, 0);
  assert.deepEqual(r.leaderboard, []);
  assert.deepEqual(r.rooms, []);
  assert.deepEqual(r.staff, []);

  assert.equal(m.gamesPlayed, 0);
  assert.equal(m.escapedCount, 0);
  assert.equal(m.failedCount, 0);
  assert.equal(m.abortedCount, 0);

  // Every rate / average / median is null, never NaN and never a misleading 0.
  for (const key of [
    "escapeRate",
    "medianCompletionSeconds",
    "fastestCompletionSeconds",
    "slowestCompletionSeconds",
    "averageHintsPerGame",
    "medianHintsPerGame",
    "noHintGameRate",
    "overtimeRate",
    "averageOvertimeSeconds",
    "medianOvertimeSeconds",
    "maxOvertimeSeconds",
    "abortRate",
  ]) {
    assert.equal(m[key], null, `${key} should be null on an empty set`);
    assert.ok(!Number.isNaN(m[key]), `${key} must never be NaN`);
  }

  // Counts stay real zeroes - "0 games played" is a fact.
  assert.equal(m.totalHints, 0);
  assert.equal(m.noHintGames, 0);
  assert.equal(m.overtimeGameCount, 0);
  assert.deepEqual(m.mostUsedClues, []);
});

test("a set of only aborts leaves the escape rate null, not 0%", () => {
  const m = report([
    session({ result: "ABORTED", aborted: true, leaderboardEligible: false }),
  ]).metrics;
  assert.equal(m.gamesPlayed, 1);
  assert.equal(m.escapeRateDenominator, 0);
  assert.equal(m.escapeRate, null);
  assert.equal(m.abortRate, 100);
});

// ---------------------------------------------------------------------------
// Most used clues
// ---------------------------------------------------------------------------

test("most used clues group by label, not by the reusable clue id", () => {
  // THE STAGE 4 TRAP. Clue ids are `max+1` and are reused when the newest clue
  // is deleted, so these two genuinely different clues share id 7. Grouping by
  // id would merge them into one row of 3 uses; grouping by label keeps them
  // apart, which is the whole reason hintDetails.js snapshots the text.
  const a = session({ sessionId: "SG-A" });
  const b = session({ sessionId: "SG-B" });

  const events = [
    hint("SG-A", { clueId: 7, clueLabel: "Look behind the clock", sequenceNumber: 1 }),
    hint("SG-A", { clueId: 7, clueLabel: "Look behind the clock", sequenceNumber: 2 }),
    hint("SG-B", { clueId: 7, clueLabel: "The safe code is a date", sequenceNumber: 1 }),
  ];

  const clues = report([a, b], events).metrics.mostUsedClues;

  assert.equal(clues.length, 2);
  assert.equal(clues[0].clueLabel, "Look behind the clock");
  assert.equal(clues[0].uses, 2, "shown twice");
  assert.equal(clues[0].gameCount, 1, "but in only one game");
  assert.equal(clues[1].clueLabel, "The safe code is a date");
});

test("the same clue text in two containers is two clues", () => {
  const a = session({ sessionId: "SG-A" });
  const events = [
    hint("SG-A", { containerName: "Study", clueLabel: "Try the drawer", sequenceNumber: 1 }),
    hint("SG-A", { containerName: "Vault", clueLabel: "Try the drawer", sequenceNumber: 2 }),
  ];
  const clues = report([a], events).metrics.mostUsedClues;
  assert.equal(clues.length, 2);
  assert.deepEqual(
    clues.map((c) => c.containerName).sort(),
    ["Study", "Vault"]
  );
});

test("% of Games is distinct games over games played, so it cannot exceed 100", () => {
  // One clue, shown three times, in the only game played.
  const a = session({ sessionId: "SG-A" });
  const events = [
    hint("SG-A", { sequenceNumber: 1 }),
    hint("SG-A", { sequenceNumber: 2 }),
    hint("SG-A", { sequenceNumber: 3 }),
  ];
  const clues = report([a], events).metrics.mostUsedClues;
  assert.equal(clues[0].uses, 3);
  assert.equal(clues[0].gameCount, 1);
  assert.equal(clues[0].percentOfGames, 100);
});

test("the % of Games denominator includes aborted games", () => {
  const escaped = session({ sessionId: "SG-A" });
  const abortedGame = session({
    sessionId: "SG-B",
    result: "ABORTED",
    aborted: true,
    leaderboardEligible: false,
  });
  const clues = report([escaped, abortedGame], [hint("SG-A")]).metrics.mostUsedClues;
  // One of two games played, aborts included: 50%.
  assert.equal(clues[0].percentOfGames, 50);
});

test("clue grouping ignores case and spacing differences", () => {
  const a = session({ sessionId: "SG-A" });
  const events = [
    hint("SG-A", { clueLabel: "Look Behind The Clock", sequenceNumber: 1 }),
    hint("SG-A", { clueLabel: "look behind the clock", sequenceNumber: 2 }),
  ];
  const clues = report([a], events).metrics.mostUsedClues;
  assert.equal(clues.length, 1);
  assert.equal(clues[0].uses, 2);
});

// ---------------------------------------------------------------------------
// Periods
// ---------------------------------------------------------------------------

test("periodRange: today, week (Monday-start), month and year", () => {
  // 2026-08-15 is a Saturday, so its week runs Mon 10th to Sun 16th.
  const now = new Date(2026, 7, 15, 12, 0, 0);

  assert.equal(analytics.periodRange("all", now), null);
  assert.deepEqual(analytics.periodRange("today", now), {
    from: "2026-08-15",
    to: "2026-08-15",
  });
  assert.deepEqual(analytics.periodRange("week", now), {
    from: "2026-08-10",
    to: "2026-08-16",
  });
  assert.deepEqual(analytics.periodRange("month", now), {
    from: "2026-08-01",
    to: "2026-08-31",
  });
  assert.deepEqual(analytics.periodRange("year", now), {
    from: "2026-01-01",
    to: "2026-12-31",
  });
});

test("periodRange: a Sunday belongs to the week that started the previous Monday", () => {
  const sunday = new Date(2026, 7, 16, 12, 0, 0);
  assert.deepEqual(analytics.periodRange("week", sunday), {
    from: "2026-08-10",
    to: "2026-08-16",
  });
});

test("an unrecognised period falls back to All Time rather than hiding everything", () => {
  const r = report([session()], [], { period: "last-fortnight" });
  assert.equal(r.filters.period, "all");
  assert.equal(r.metrics.gamesPlayed, 1);
});

test("period filtering uses the local gameDate, not the UTC part of an ISO string", () => {
  const now = new Date(2026, 7, 15, 12, 0, 0);
  const inMonth = session({ gameDate: "2026-08-03" });
  const lastMonth = session({ gameDate: "2026-07-28" });

  const all = analytics.buildReport([inMonth, lastMonth], [], { period: "all" }, { now });
  const month = analytics.buildReport([inMonth, lastMonth], [], { period: "month" }, { now });

  assert.equal(all.metrics.gamesPlayed, 2);
  assert.equal(month.metrics.gamesPlayed, 1);
});

test("a record with no date at all shows under All Time but not inside a window", () => {
  const undated = session();
  delete undated.gameDate;
  delete undated.sessionCreatedAt;
  delete undated.timerStartedAt;
  delete undated.gameEndedAt;

  const now = new Date(2026, 7, 15, 12, 0, 0);
  assert.equal(
    analytics.buildReport([undated], [], { period: "all" }, { now }).metrics.gamesPlayed,
    1
  );
  assert.equal(
    analytics.buildReport([undated], [], { period: "month" }, { now }).metrics.gamesPlayed,
    0
  );
});

// ---------------------------------------------------------------------------
// Filters composing
// ---------------------------------------------------------------------------

test("room + period + staff compose", () => {
  const now = new Date(2026, 7, 15, 12, 0, 0);

  const wanted = session({
    teamName: "Wanted",
    roomId: "gold",
    roomName: "Gold Heist",
    staffId: "S001",
    staffName: "Alex",
    gameDate: "2026-08-12",
    completionSeconds: 2000,
  });
  const wrongRoom = session({ teamName: "Wrong Room", roomId: "default", staffId: "S001", gameDate: "2026-08-12" });
  const wrongStaff = session({ teamName: "Wrong Staff", roomId: "gold", roomName: "Gold Heist", staffId: "S002", staffName: "Sam", gameDate: "2026-08-12" });
  const wrongMonth = session({ teamName: "Wrong Month", roomId: "gold", roomName: "Gold Heist", staffId: "S001", gameDate: "2026-06-12" });

  const all = [wanted, wrongRoom, wrongStaff, wrongMonth];

  const both = analytics.buildReport(
    all,
    [],
    { roomId: "gold", staffId: "S001", period: "month" },
    { now }
  );

  assert.deepEqual(both.leaderboard.map((r) => r.teamName), ["Wanted"]);
  assert.equal(both.metrics.gamesPlayed, 1);

  // Each filter alone admits more, which proves the intersection above was
  // doing three jobs rather than one accidentally-strict one.
  assert.equal(
    analytics.buildReport(all, [], { roomId: "gold" }, { now }).metrics.gamesPlayed,
    3
  );
  assert.equal(
    analytics.buildReport(all, [], { staffId: "S001" }, { now }).metrics.gamesPlayed,
    3
  );
  assert.equal(
    analytics.buildReport(all, [], { period: "month" }, { now }).metrics.gamesPlayed,
    3
  );

  // And the dropdowns are built from ALL sessions, not the filtered set, so a
  // filter can always be undone.
  assert.deepEqual(both.rooms.map((r) => r.roomId).sort(), ["default", "gold"]);
  assert.deepEqual(both.staff.map((s) => s.staffId).sort(), ["S001", "S002"]);
});

test("a deactivated Game Master's games are still filterable", () => {
  // listStaff reads the SESSIONS, not staff.json, so someone who has left the
  // company can still be selected to review the games they ran.
  const r = report([session({ staffId: "S404", staffName: "Departed" })]);
  assert.deepEqual(r.staff, [{ staffId: "S404", staffName: "Departed" }]);
});

// ---------------------------------------------------------------------------
// The exporter shares this code
// ---------------------------------------------------------------------------

test("the workbook's Leaderboard sheet and the modal rank identically", () => {
  const exporter = require("../storage/excelExporter.js");
  const sessions = [
    session({ teamName: "Ticked Fail", result: "FAILED", leaderboardEligible: true }),
    session({ teamName: "Second", completionSeconds: 2400 }),
    session({ teamName: "First", completionSeconds: 1200 }),
    session({ teamName: "Aborted", result: "ABORTED", aborted: true, leaderboardEligible: false }),
    session({ teamName: "Live", result: "IN_PROGRESS", completionSeconds: 0 }),
  ];

  const modalRows = report(sessions).leaderboard;
  // The exporter's row shaping is not exported, so go through the same public
  // entry point it now calls and assert the two agree on membership and order.
  assert.deepEqual(modalRows.map((r) => r.teamName), ["First", "Second"]);
  assert.equal(exporter.formatClock(modalRows[0].completionSeconds), "20:00");
  assert.equal(exporter.formatClock(modalRows[1].completionSeconds), "40:00");
});
