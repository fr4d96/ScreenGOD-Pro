// The workbook's "Most Used Clues" sheet: the leaderboard's table of the same
// name, for every room, every clue, ranked within its room (2026-10-29).
const test = require("node:test");
const assert = require("node:assert/strict");

const excelExporter = require("../storage/excelExporter.js");
const analyticsService = require("../analytics/analyticsService.js");

function game(sessionId, roomId, roomName) {
  return { sessionId, roomId, roomName, result: "ESCAPED" };
}

function hints(...rows) {
  const bySession = new Map();
  rows.forEach(([sessionId, containerName, clueLabel], index) => {
    if (!bySession.has(sessionId)) bySession.set(sessionId, []);
    bySession.get(sessionId).push({ sessionId, sequenceNumber: index + 1, containerName, clueLabel, clueText: clueLabel });
  });
  return bySession;
}

test("each room is ranked on its own, with % of that room's games", () => {
  const sessions = [game("g1", "gh", "GH - Gold Heist"), game("g2", "gh", "GH - Gold Heist"), game("j1", "jp", "JP - Jackpot")];
  const events = hints(
    ["g1", "45 - 40 Green switches", "5 green switches = 5 witness profiles"],
    ["g1", "45 - 40 Green switches", "5 green switches = 5 witness profiles"],
    ["g2", "60 - 50 Definition of gold", "It may be on the walls"],
    ["j1", "Mine", "Follow the tracks"]
  );

  const rows = excelExporter.buildMostUsedClueRows(sessions, events);

  assert.deepEqual(rows, [
    { Room: "GH - Gold Heist", Rank: 1, Clue: "45 - 40 Green switches — 5 green switches = 5 witness profiles", Uses: 2, Games: 1, "% of Games": "50%" },
    { Room: "GH - Gold Heist", Rank: 2, Clue: "60 - 50 Definition of gold — It may be on the walls", Uses: 1, Games: 1, "% of Games": "50%" },
    { Room: "JP - Jackpot", Rank: 1, Clue: "Mine — Follow the tracks", Uses: 1, Games: 1, "% of Games": "100%" },
  ]);
});

test("every clue is listed, not just the ten the leaderboard shows", () => {
  const sessions = [game("g1", "gh", "GH")];
  const labels = Array.from({ length: analyticsService.MOST_USED_CLUES_LIMIT + 5 }, (_, i) => ["g1", "Box", `Clue ${i}`]);
  const rows = excelExporter.buildMostUsedClueRows(sessions, hints(...labels));
  assert.equal(rows.length, analyticsService.MOST_USED_CLUES_LIMIT + 5);
});

test("a room's rows agree with the leaderboard's table for that room", () => {
  const sessions = [game("g1", "gh", "GH"), game("g2", "gh", "GH"), game("g3", "gh", "GH")];
  const events = hints(["g1", "A", "one"], ["g2", "A", "one"], ["g2", "B", "two"], ["g3", "C", "three"], ["g3", "C", "three"]);
  const onScreen = analyticsService.buildMostUsedClues(sessions, events);
  const rows = excelExporter.buildMostUsedClueRows(sessions, events);
  assert.deepEqual(
    rows.map((r) => [r.Rank, r.Uses, r.Games]),
    onScreen.map((c) => [c.rank, c.uses, c.gameCount])
  );
});

test("a renamed room is one block, under its latest name", () => {
  const sessions = [game("g1", "gh", "Gold Heist"), game("g2", "gh", "GH - Gold Heist")];
  const rows = excelExporter.buildMostUsedClueRows(sessions, hints(["g1", "A", "one"], ["g2", "A", "one"]));
  assert.deepEqual(rows.map((r) => r.Room), ["GH - Gold Heist"]);
  assert.equal(rows[0].Games, 2);
});

test("no hints at all gives an empty sheet body", () => {
  assert.deepEqual(excelExporter.buildMostUsedClueRows([game("g1", "gh", "GH")], new Map()), []);
});
