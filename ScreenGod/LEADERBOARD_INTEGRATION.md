# Leaderboard ⇄ Multi-Room Integration Assessment

Status: **assessment only.** Nothing has been merged, rebased or pushed. Both lines of
work are intact on their own branches.

## The situation

Two lines of work diverged at `857e63e` (Phase 1) and have been built on different
architectures:

| | `origin/feat/leaderboard` | `origin/multi-room-web-cutover` |
|---|---|---|
| Author | Fred + Claude | FloGizzle |
| Dates | 30 Aug – 2 Sep | 27 – 30 Aug |
| Content | LEADERBOARD_PLAN.md Stages 1–7, plus one camera commit | PLAN.md Phases 2, 3, 4 |
| Transport | Electron IPC **and** WebSocket | WebSocket only — `preload.js` deleted |
| Clock owner | renderer, with a parallel timestamp record in main | `server/roomTimer.js` |
| Data folder | flat `data/` | `data/rooms/<id>/` |

`origin/main` is at `07c597c` and **neither branch has landed on it.**

The leaderboard work was deliberately moved off `main` onto `feat/leaderboard` so that
multi-room can land on a clean `main` first. `main` is now identical to `origin/main`:
camera work only.

### Where the camera work lives — important

**All 14 earlier camera commits are already on `origin/main`** and have been for days.
They are not held back and cannot be: they are public history. `21dd3cb` (camera panel
collapse) is the one exception and currently rides along on `feat/leaderboard`.

The multi-room branch diverged at `857e63e` (Phase 1), which is *before* the camera
line — so it contains **no camera files at all**. Landing it on `main` therefore
requires integrating with the camera work regardless of what happens to the
leaderboard. See "Camera ⇄ multi-room" below; that merge is a prerequisite, not an
afterthought.

---

## Correction to an earlier assessment

An earlier read of this suggested the server-side timer would supply `timerStartedAt`
and pause segments, letting `gameSessionService` shed code. **That is wrong**, and it
changes the integration estimate.

`server/roomTimer.js` is still a `setInterval` countdown. Its state is:

```js
{ totalSeconds, isRunning, updatedAt }
```

There is no start timestamp and no pause history — `updatedAt` is just "when this last
changed". It solves a **multi-client synchronisation** problem (a second control page
no longer resets a running room), not a **historical recording** problem.

So Stage 2's timestamp arithmetic is still required in full. What changes is only
*where it hooks*: `roomTimer.command()` in the server instead of four notifications
from the renderer. That is a smaller, cleaner surface — and being server-side removes
the renderer-throttling hazard Stage 2 had to work around — but no analytics code
becomes redundant.

---

## File by file

### Ports unchanged — no architectural dependency

These know nothing about transports, rooms, or where the clock lives. They are the
bulk of the leaderboard work.

| File | Notes |
|---|---|
| `storage/sessionStore.js` | Journal I/O. Already takes `configure({ dataFolderPath })`. |
| `storage/excelExporter.js` | Reads journals, writes `.xlsx`. |
| `analytics/analyticsService.js` | Pure functions. No I/O at all. |
| `control_section/gameDetails.js` | Start-dialog rules (UMD). |
| `control_section/gameResults.js` | Finish-dialog rules + player messages (UMD). |
| `control_section/hintDetails.js` | Clue identity rules (UMD). |
| `control_section/workbookStatus.js` | Export-outcome reporting. |
| `styles/game-setup.css`, `game-finish.css`, `leaderboard.css` | Presentation only. |
| All six test files | Unit tests run without Electron. |

**Storage location is already correct.** The leaderboard journals deliberately live at
the top of `data/`, not per-room, because analytics is cross-room. That matches the
multi-room layout, which puts room content under `data/rooms/<id>/` and leaves the data
root in place. No change needed.

One small fix: `roomRegistry.js`'s legacy migration copies everything at the data root
into `rooms/default/`, skipping only `rooms`. Add `sessions.json`, `hint-events.json`,
`staff.json`, `ScreenGOD_Data.xlsx` and `backups` to `LEGACY_SKIP_ENTRIES` so the
journals are not duplicated into a room folder where nothing will read them.

### Needs rework — moderate

| File | What changes |
|---|---|
| `analytics/gameSessionService.js` | Hook `roomTimer.command()` instead of the renderer's four notifications. `start`/`toggle`→running becomes `timer-started`/`timer-resumed`; `pause`/`toggle`→stopped becomes `timer-paused`; `add`/`subtract` becomes `timer-adjusted` (note their `parseAdjustment` allows any validated second count, not just ±60). Becomes room-scoped: one live session per room, not one globally. The timestamp arithmetic itself is untouched. |
| `control_section/gameSession.js` | The renderer bridge. `window.sessionAPI` now comes only from `webShim.js`. The timer notifications disappear entirely — the server sees those commands directly. Start/Stop/finalize/staff/analytics calls remain. |
| `control_section/leaderboard.js`<br>`gameSetup.js`, `gameFinish.js` | Mechanically fine. Each needs a `roomId` in its calls, and the Room filter becomes real rather than a single-entry placeholder. |

### Needs rewriting — the real work

| File | What changes |
|---|---|
| `ipc/sessionHandlers.js` | **Delete and re-home.** Phase 3 retires `ipcMain`; handlers now live inline in `localServer.js` with a different signature — `(room, ...args)` for invokes, `(payload, ctx)` for events, where `ctx` carries `room` and `reply`. Our 11 channels move into `buildInvokeHandlers`/`buildEventHandlers` and each gains room scoping. |
| `preload.js` | **Gone on their branch.** Our `sessionAPI` block is deleted, not merged. |
| `webShim.js` | Our `sessionAPI` block ports across, but into their restructured file. This becomes the only definition — the three-place rule collapses to a two-place rule, which is a simplification. |
| `control_section/timer.js` | **Theirs wins outright.** Ours adds notifications to a renderer-owned clock; theirs makes the file a pure view. Take their version and drop our notifications — the server hooks replace them. |
| `clues_section/clues.js` | Genuine three-way overlap. See below. |
| `index.html` | Additive on both sides — our three modals and the 🏆 button, their room bar. Should merge with little trouble, but both edited the script-tag block. |

### `clues.js` — the one that needs care

Both branches changed `sendCurrentClue()`, `startGame()` and `stopGame()`.

Good news: **the function survives on their branch** (still at line 445) and remains the
single funnel to the display. It now emits `clue-state` — the whole selection state,
owned by the room — instead of `send-clue`.

That is a *better* hook point in principle, but `clue-state` is a state broadcast, not
an event: it fires on selection changes and clears alike, and deriving "a hint was
actually sent, and which one" from diffing state is fragile — particularly for a
re-show, which Stage 4 must count as a second hint.

**Recommendation:** keep Stage 4's explicit `hint-sent` event alongside `clue-state`.
The renderer already knows the difference and says so; do not make the server infer it.
`{ system: true }` continues to suppress recording for the Start/Stop messages.

`startGame()` and `stopGame()` keep our Stage 3/5 interposition, but the ordering
property changes shape: `notifyGameStarted()` had to be first so a following
`resetTimer()` landed on the new session. With the clock server-side, the reset is a
`timer-command` the server orders itself — this needs re-verifying, not assuming.

---

## Camera ⇄ multi-room — a prerequisite, measured

Dry-run merges (`git merge-tree`, read-only) against the two branches:

| Merging multi-room into… | Conflicting files |
|---|---:|
| `07c597c` — camera only, no leaderboard | **5** |
| `feat/leaderboard` — camera + leaderboard | **9** |

So **five of the nine conflicts are camera**, and happen whatever is decided about the
leaderboard. They are:

| File | Camera lines | Why it conflicts |
|---|---:|---|
| `index.html` | 129 | camera wall + settings modal vs the new room bar |
| `main.js` | 22 | CameraService startup and MediaMTX paths vs the restructured main |
| `server/localServer.js` | 21 | 8 camera channels vs the rewritten router |
| `preload.js` | 17 | modify/delete — the file is deleted by Phase 3 |
| `.env.example` | 8 | camera vars vs the new auth/LAN vars |

Everything else camera-related merges clean as a new file — all six `camera/` modules,
`ipc/cameraHandlers.js`, `cameras.js`, `cameraSettings.js`, `cameraCollapse.js`, both
stylesheets, `CAMERA_PLAN.md`. Roughly 5,500 of the subsystem's ~5,600 code lines
cannot conflict at all, because the multi-room branch never touches them.

**The `preload.js` conflict is not the problem it looks like.** Cameras already work
over WebSocket: `webShim.js` defines `window.cameraAPI` and `localServer.js` already
routes all eight channels. Camera *video* never used that bridge either — `getStreamInfo()`
returns WHEP URLs and the renderer connects to MediaMTX directly. Phase 3's cutover
costs cameras nothing; the work is re-homing those 8 channels into
`buildInvokeHandlers` with the new `(room, …)` signature.

One design question falls out of that: **are cameras per-room or venue-wide?** They are
venue-wide today, stored under `app.getPath("userData")` rather than the data folder.
That is arguably still right — a foyer camera belongs to no single room — but it should
be a decision rather than an accident.

## Recommended order

**Land `multi-room-web-cutover` first, then rebuild the leaderboard on top.**

The reverse means merging the leaderboard into `main`, then re-solving every one of
these conflicts when the multi-room branch lands anyway. The multi-room branch is the
deeper structural change; the leaderboard is the more portable one.

Rough shape of the rebase:

1. Land multi-room on `main`, which means resolving the **5 camera conflicts** above
   first — `main` already carries the camera work, so those are unavoidable and belong
   to this step, not to the leaderboard.
2. Bring across the unchanged files above verbatim, plus their tests. Should be green
   immediately; they have no architectural dependencies.
3. Re-home the 11 channels into `localServer.js`'s handler builders, room-scoped.
4. Re-hook `gameSessionService` onto `roomTimer.command()`, one session per room.
5. Take their `timer.js` wholesale; take their `clues.js` and re-apply the Stage 3/4/5
   interpositions onto it.
6. Merge `index.html` and re-run the full 167-test suite plus a live game per transport.

Steps 1–2 are mechanical. Steps 3–5 are where the judgement is.

---

## Open questions for FloGizzle

1. **Is `multi-room-web-cutover` finished and intended for `main`?** It carries a
   `BREAK-TEST-FINDINGS.md` and commits fixing P1/P2/P3 findings, which reads as
   reviewed but perhaps not signed off.
2. **Is the camera work meant to land in it**, or be merged after? The branch predates
   it.
3. **Does the room model want a per-room game duration?** The leaderboard made
   `officialDurationSeconds` a config value read per session; multi-room has
   `ROOM_DURATION_SECONDS` as a constant in `room.js`. These should become one thing.
4. **Should `roomTimer` record a start timestamp and pause segments itself?** It has the
   authority and the natural place to do it. If it did, `gameSessionService` really
   could shed its own tracking — but that is a change to their design, and their call.

---

## Also outstanding, unrelated to this merge

- Windows locked-workbook test — macOS locking is advisory; this cannot be verified here.
- The Export button has never been clicked in the native Electron window (only over
  WebSocket). Moot if Phase 3 lands, since Electron windows become WS clients.
- `ScreenGod/NICE_TO_HAVE.md` is still untracked.
- `"!test"` is missing from electron-builder's `files` exclusions, so the test suite
  ships inside the portable `.exe`.
