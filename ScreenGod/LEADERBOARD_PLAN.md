# Screen GOD — Leaderboard & Analytics (revised implementation plan)

## Context

`~/Downloads/SCREEN_GOD_LEADERBOARD_ANALYTICS_IMPLEMENTATION_PLAN.md` specifies leaderboard,
game-session tracking and analytics for this app. The intent is sound and is adopted wholesale.
This document is the revision: the original was written without knowledge of five facts about
this repo that change the design, plus eight user decisions taken during planning.

**What the app records today:** one line per game in `data/history.txt` (`fileManager.js:111`),
containing only start/end/duration. Duration is reverse-engineered by *parsing the display
string* (`clues.js:484-500`) against a hardcoded `3600`, so every `+1`/`-1` press corrupts it.
No team, no staff, no hints, no result, no session id. The in-console history panel
(`control_section/history.js`) is DOM-scraped and explicitly non-persistent.

**Intended outcome:** every game produces one durable, structured session record with team,
staff, result, accurate active-play duration, overtime, and an ordered list of the hints that
actually reached the player screen — surfaced as a leaderboard and analytics view in the GM
console, and as a human-readable `.xlsx` workbook.

### Five repo facts that revise the original plan

1. **Two transports, not one.** `preload.js` (Electron IPC) and `webShim.js` →
   `server/localServer.js` (WebSocket) expose the same API surface; `server/displayHub.js`
   bridges events across both. Any new channel added in only one place makes the browser
   client silently diverge. The original's `Renderer → IPC → Main` diagram is half the picture.
2. **The timer has no timestamps.** `control_section/timer.js:1-3` is a renderer-local
   `setInterval` decrementing counter. Nothing can reconstruct real elapsed time from it.
3. **Clue IDs are `max+1` and reusable** (`clues.js:433`); clues have **no name field**.
4. **The countdown starts after the intro video**, not on Start (`timer.js:5-13`) — that gap
   is currently unrecorded.
5. **60 minutes is hardcoded in 5 places**: `timer.js:1`, `timer.js:83`, `clues.js:492-493`,
   `index.html:283`, `secondWindow.html:11`.

### Decisions taken (supersede the original where they conflict)

| Topic | Decision |
|---|---|
| Storage | **JSON journal is authoritative; `.xlsx` is generated from it.** Not SQLite — same plain-file style as `config.json` / `ha-links.json`. Supersedes original §2.4 / §23. |
| Leaderboard UI | **In-console modal**, like Camera Settings. Supersedes original §16 (no new `BrowserWindow`). |
| Official clock | Starts when the **countdown actually begins**; official elapsed = wall clock − pauses; `+1`/`-1` logged separately as `DisplayAdjustmentSeconds`. |
| Staff | **In-app staff manager modal**, seeded empty. |
| Clue identity | **Container name + clue-text snapshot** captured at send time; clue ID stored but not trusted for grouping. |
| Stop behaviour | Stop pauses the clock and opens the Finish dialog. The player screen shows **ESCAPED! with the time at once** (changed 2026-09-14 at the venue's request); choosing Failed or Aborted replaces it, and Resume Session restores what was on screen. |
| Hint counting | Re-showing a previously used clue **counts again**. Clearing a hint is **not** recorded. Start/Stop system messages are **not** hints. |
| Orphan sessions | Prompt on next startup to finalize or abort (no preference given; taking the recommendation). |

Unchanged from the original and adopted as-is: §4 session model and states, §6 column set,
§7.3 overtime, §8 hint columns, §13 eligibility, §14 ranking (completion seconds ASC, **no hint
penalty**), §19 metrics, §25 multi-room fields, §26 (no product rename), §27 (no HA analytics),
§29 test scenarios, §30 (keep `history.txt` writing during transition).

---

## Architecture

```
GM console renderer                    (clues.js, timer.js, new gameSession.js)
   │  electronAPI.sendToMain / invoke  ──┐
   │                                     ├─ both transports
   └─ webShim → WS → localServer.js    ──┘
                     ↓
              ipc/sessionHandlers.js          ← new: single registration point
                     ↓
   analytics/gameSessionService.js  (owns the live session + authoritative clock)
   analytics/analyticsService.js    (pure functions: leaderboard, metrics)
                     ↓
   storage/sessionStore.js          (append-only JSON journal — authoritative)
   storage/excelExporter.js         (regenerates ScreenGOD_Data.xlsx from journal)
```

**New files**

```
ScreenGod/
├── analytics/gameSessionService.js
├── analytics/analyticsService.js
├── storage/sessionStore.js
├── storage/excelExporter.js
├── ipc/sessionHandlers.js
├── control_section/gameSession.js      ← renderer: Start/Finish/Staff dialogs
├── control_section/leaderboard.js      ← renderer: leaderboard + analytics modal
├── styles/leaderboard.css
└── data/
    ├── sessions.json        (authoritative session records)
    ├── hint-events.json     (authoritative hint records)
    ├── staff.json
    ├── ScreenGOD_Data.xlsx  (generated)
    └── backups/
```

Data files live at the top level of `getDataFolderPath()` (`path.js:6`), **not** under
`data/rooms/<id>/` — analytics is cross-room by design, so it must not be sharded when
`PLAN.md` Phase 2 lands. `data/` is already gitignored and already excluded from the
electron-builder bundle (`!data`), so this needs no packaging change. `exceljs` is pure JS —
safe under asar, no rebuild.

**The three-place rule.** Every new channel must be added to `preload.js`, `webShim.js`, and
`server/localServer.js` together. This is the single most likely source of silent bugs in this
work; treat a channel as incomplete until all three exist.

---

## The authoritative clock (the crux of the whole feature)

The visual timer in `control_section/timer.js` is **not modified in behaviour**. It keeps
counting down, keeps supporting `+1`/`-1`, keeps driving the player display. It stays the
GM's clock.

Alongside it, `gameSessionService` in the main process keeps a *separate* record built purely
from `Date.now()` timestamps, fed by four new notifications from the renderer:

| Renderer moment | Existing function | Notifies main with |
|---|---|---|
| Countdown first starts | `startTimer()` `timer.js:55` | `timer-started` |
| Pause | `pauseTimer()` `timer.js:64` | `timer-paused` |
| Resume | `startTimer()` on a running session | `timer-resumed` |
| `+1` / `-1` | `addMinute()` `:88` / `removeMinute()` `:93` | `timer-adjusted` ±60 |

```
completionSeconds = (endedAt - timerStartedAt)/1000 − Σ pause durations
overtimeSeconds   = max(0, completionSeconds − officialDurationSeconds)
displayAdjustmentSeconds = Σ (±60)   // recorded, never subtracted
```

This satisfies original test F (pause 5 min → 30:00, not 35:00) and test G (`+1` recorded as
+60 without touching elapsed) without rewriting the timer. `formatTimePlayed()`
(`clues.js:484`) is left alone for now — it only feeds the legacy `history.txt` line, which
§30 says to keep during transition.

**Game duration** becomes `officialDurationSeconds` in `config.json`, defaulting to 3600,
replacing the five hardcoded occurrences listed above. It is read per-session and stored on the
session record, so changing the room length later doesn't retroactively change past overtime.

---

## Storage model

`storage/sessionStore.js` is the only module that touches session files.

- **Writes are append-then-rewrite of a small JSON array**, serialized through a single
  in-process promise chain (the "write queue" of original §23), using write-temp-then-`rename`
  for atomicity. `rename` on the same filesystem is atomic, so a crash mid-write can never
  leave a truncated `sessions.json`.
- **A hint write is a few KB and completes in milliseconds**, which is what makes
  `elapsedSeconds` on hint events trustworthy.
- **Excel is never on the hot path.** `excelExporter.js` regenerates the whole workbook from
  the journal on session finalize, on staff change, and on demand from the leaderboard modal.
  If the workbook is locked (`EBUSY`/`EPERM`), the export fails loudly in the UI with the
  message from original §23.2 — and **no data is at risk**, because the journal already has it.
  Retrying is just "click Export again".
- **Backups**: `data/backups/ScreenGOD_Data_YYYY-MM-DD.xlsx` written once per day on first
  export of that day, plus a journal copy before any schema migration. Journal files carry a
  `schemaVersion`.

Record shapes (fields follow original §6 and §8; camelCase in JSON, mapped to the plan's
column labels only in the Excel exporter):

```js
// sessions.json
{ sessionId: "SG-20260830-0001", roomId: "default", roomName: "Default Room", gameId: null,
  teamName, teamSize, staffId, staffName, gameDate,
  sessionCreatedAt, timerStartedAt, gameEndedAt,          // ISO strings
  result: "IN_PROGRESS"|"ESCAPED"|"FAILED"|"ABORTED",
  completionSeconds, overtimeSeconds, officialDurationSeconds,
  pauseSeconds, displayAdjustmentSeconds,
  hintCount, aborted, abortReason, leaderboardEligible, notes }

// hint-events.json
{ sessionId, sequenceNumber, roomId, clueId, containerId, containerName,
  clueLabel,            // text snapshot, or image filename — the analytics grouping key
  clueText, hintType: "PRESET"|"CUSTOM",
  sentAt, elapsedSeconds, staffId, staffName }
```

---

## Stages

Each stage is self-contained, leaves the app fully working, and ends with a report of files
changed / behaviour added / tests run. **Stop after each stage unless told to continue.**

### Stage 1 — Storage foundation
`storage/sessionStore.js` + `storage/excelExporter.js` + `exceljs` dependency. Journal
auto-creation, atomic writes, serialized queue, backups folder, `officialDurationSeconds`
added to `config.json` with a 3600 default.
**Done when:** missing files are created on launch; a hand-written sample journal exports to a
workbook with all five sheets (`Game Sessions`, `Hint Events`, `Staff`, `Leaderboard`,
`Analytics`) that opens cleanly in Excel; **no app behaviour changed at all**.

### Stage 2 — Session tracking with the authoritative clock
`analytics/gameSessionService.js` + `ipc/sessionHandlers.js` + the four timer notifications +
`control_section/gameSession.js` wiring in `startGame()`/`stopGame()`. Placeholder team/staff
(`Unnamed Team` / `Unknown`) until Stage 3. Also replaces the five hardcoded 3600s.
**Done when:** one game → exactly one session record; test F (pause) and test G (`+1`) pass;
duplicate Start clicks don't create a second session; `history.txt` still written as before.

### Stage 3 — Staff manager + Start Game dialog
`staff.json` + a staff-management modal (add / deactivate) + the Start Game dialog (Team Name,
Team Size, Game Master) following the `.hidden`-toggle + overlay pattern of the camera settings
modal (`index.html:382-522`, `styles/camera-settings.css`).
**Done when:** dropdown is populated from `staff.json`; Cancel does not start the game; a
session carries real team and staff; Start with no staff configured prompts to add one.

### Stage 4 — Hint event tracking
Hook `sendCurrentClue()` (`clues.js:445-466`) — the single true "reached the player screen"
boundary. Capture container name + text snapshot per the identity decision. Record preset and
custom sends; re-shows count again; clears and Start/Stop system messages do not.
**Done when:** hint count matches hints actually shown; sequence numbers increment; an image
clue records its filename rather than the literal `"image hint"` the current DOM-scraped
history logs (`history.js:144-171`).

### Stage 5 — Finish Game dialog
Stop pauses the clock and opens the dialog (ESCAPED / FAILED / ABORTED, notes, abort reason,
leaderboard-eligible checkbox defaulting to N for aborts). The player screen message is sent
**after** the choice; the existing 2-minute auto-reset (`clues.js:572`) still runs.
Orphaned `IN_PROGRESS` sessions prompt on next launch to finalize or abort.
**Done when:** all three results save; overtime correct on test C (67:15 → +07:15); a session
cannot be finalized twice; the ESCAPED path still looks identical to today on the player screen.

### Stage 6 — Leaderboard + Analytics modal
`analytics/analyticsService.js` (pure functions over the journal: ranking, escape rate, medians,
hint stats, most-used clues, aborts) + a 🏆 Leaderboard button in the GM console, visually
separated from Start/Stop/timer controls + the two-tab modal with room / period / staff filters.
**Done when:** ranking is completion-seconds ascending; FAILED / ABORTED / ineligible excluded;
aborts excluded from the escape-rate denominator; the modal opens and closes without touching a
running game; it works in a plain browser tab as well as in Electron.

### Stage 7 — Excel summary sheets + reliability pass
Wire the exporter to session finalize and to a manual Export button; generate the `Leaderboard`
and `Analytics` sheets; verify test I (workbook open in Excel → visible warning, zero data loss).

### Stage 8 — Multi-room readiness (deferred)
Replace `roomId: "default"` when `PLAN.md` Phase 2 lands. Nothing to do now beyond keeping the
fields populated, which Stages 1–7 already do.

---

## Critical files

**Modified:** `control_section/timer.js` (add notifications only, no behaviour change),
`clues_section/clues.js` (`startGame` :516, `stopGame` :539, `sendCurrentClue` :445),
`index.html` (button + modal markup + script tags), `main.js` (register session handlers),
`preload.js` + `webShim.js` + `server/localServer.js` (the three-place rule), `fileManager.js`
(config duration default).

**Reused, not reinvented:** `path.js:getDataFolderPath()` for data location;
`server/displayHub.js` for any player-screen send; the `.hidden` modal pattern and
`.camera-btn` / `is-primary` / `is-danger` button conventions from the camera settings work;
`styles/history.css` as the template for the leaderboard panel; `fileManager.js` for the
config read/write idiom.

**Deliberately untouched:** the clue save/load format, the clue editor, camera and Home
Assistant code, `secondWindow.js` rendering, and the visual timer's user-facing behaviour.

---

## Verification

- **Unit** — add `node:test` (built into Node, zero dependencies; `npm test` currently just
  errors out) covering the pure math: completion/pause/overtime, session-id generation, escape
  rate with aborts excluded, median on even and odd counts, most-used-clue grouping. These are
  the parts where a silent error corrupts a permanent record.
- **End-to-end** — run via the existing `run-screengod` skill and drive the app, walking every
  scenario in original §29: normal escape, no-hint escape, overtime escape, failed, aborted,
  pause, `+1` adjustment, hint sequence, and workbook-locked-in-Excel.
- **Regression** — after each stage: Start / Stop / Reset / pause / `+1` / `-1`, preset clue
  send, custom hint, Remove Hint, and intro-video-then-timer all behave exactly as before;
  `history.txt` still gains its line.
- **Cross-transport** — for Stages 4 and 6, repeat the core checks in a plain browser tab at
  `http://localhost:4173/index.html` to confirm the WS path was wired, not just the IPC path.

## Out of scope

Hint time penalties, staff performance rankings, charts, Home Assistant event analytics,
the ScreenHuman → Screen GOD product rename, removing `history.txt`, and importing legacy
`history.txt` into the workbook.
