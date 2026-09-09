# Multi-Room ⇄ Camera ⇄ Leaderboard — Merge Plan

Status: **Phase 1 DONE — this branch. Phase 2 is ONE MERGE, still to come, gated on Flo.**

```text
integrate/multi-room-camera   <- you are here
  daa7354  Merge multi-room into the camera work
  40e48ac  Per-room cameras, credentials left behind
```

**Flo: the rest of the multi-room work continues HERE, on this branch — not on
`multi-room-web-cutover`.** Building on the old branch regrows the five conflicts already
resolved in `daa7354`. The section you most want before touching `clues_section/clues.js`
is **2g**.

**How Phase 2 will happen.** Once the multi-room work is finished on this branch,
`feat/leaderboard` is merged into it, in one go. Steps 2a-2i below are therefore **not** a
copy-across sequence any more — they are the conflict-resolution guide for that single
merge, in the order the conflicts are best taken.

**Nothing in Phase 2 is done on this branch.** Steps 2a-2c were carried out once on a
scratch branch, purely to find out whether they were right. They were not, in three places,
and those corrections are recorded in 2a. That branch reached 195 of 196 tests passing and
was then discarded, having served its purpose. So the guidance below is tested rather than
theoretical — which is why it names specific files, specific counts and specific failures.

Two documents linked from here — `LEADERBOARD_INTEGRATION.md` and `BOOKING_SHEET_SETUP.md`
— live on `feat/leaderboard` and arrive with that merge. Those links dangle until then.

## The goal, and what it is NOT

Produce **one branch — `integrate/multi-room-camera` — that is `main`'s camera work with
Flo's multi-room commits merged into it, conflicts resolved**, and hand it to Flo so the
rest of his multi-room work continues on a base that is already reconciled.

**That objective is met: this branch is it.** It was emphatically **not** a decision to
land multi-room on `main`: `main` is untouched, and the multi-room work is still
partially done — which is exactly why the rest of it belongs here.

Doing it now rather than at the end is the entire point. The five conflicts are
camera-against-multi-room and exist whatever happens to the leaderboard; resolving them
against a moving target is strictly worse than resolving them once and building forward
from the result.

**Phase 2 is a separate, later question** and is documented here only so the shape of it is
known. Do not start it as part of this work.

Companion to [LEADERBOARD_INTEGRATION.md](LEADERBOARD_INTEGRATION.md), which assessed
*whether* and *in what order*. This document is the *how*: the exact sequence, measured
against the repository as it stands on 2026-09-06.

---

## Measurements taken 2026-09-06

Everything below was re-measured rather than carried over from the assessment. Two numbers
in circulation were wrong and are corrected here.

```text
git version                     2.53.0
main / origin/main              07c597c   (camera work; 16 commits past the base)
origin/multi-room-web-cutover   dd2cca3   (FloGizzle; 8 commits past the base)
common ancestor                 857e63e   (Phase 1)
feat/leaderboard-flow           6d2f0d6   (leaderboard + start/stop flow; LOCAL ONLY)
```

### Correction 1 — it is 5 conflicts, and they are the assessment's 5

`git merge-tree --write-tree main origin/multi-room-web-cutover` is the authoritative
check on git 2.53 and reports exactly:

```text
CONFLICT (content):       ScreenGod/.env.example
CONFLICT (content):       ScreenGod/index.html
CONFLICT (content):       ScreenGod/main.js
CONFLICT (modify/delete): ScreenGod/preload.js
CONFLICT (content):       ScreenGod/server/localServer.js
```

An earlier count of 7 in conversation was wrong: it came from grepping the *old*
`git merge-tree` output format, which lists `menu.js` and `webShim.js` as "changed in
both" even though both auto-merge cleanly. The assessment's original figure of 5 was
right.

### Correction 2 — THERE ARE NO TESTS ON EITHER BRANCH BEING MERGED

This is not recorded anywhere else and it changes what "verify" means in Phase 1.

```text
main                     "test": "echo \"Error: no test specified\" && exit 1"
multi-room-web-cutover   "test": "echo \"Error: no test specified\" && exit 1"
feat/leaderboard-flow    "test": "node --test \"test/**/*.test.js\""   → 209 tests, 10 files
```

The whole suite exists only on the leaderboard branch. Phase 1 — a five-file conflict
resolution across `main.js`, `localServer.js` and `index.html` — therefore runs with **no
automated safety net at all**. Verification there is launching the app and exercising it
by hand, on both transports. The tests do not arrive until Phase 2a/2b.

Plan accordingly: Phase 1's failure mode is "it looks fine and something is silently
broken". That is the reason Phase 1 and Phase 2 are separate branches (see *Why two
branches* below).

### Conflict sizes, both sides

| File | `main` side (camera) | Flo's side | Shape |
|---|---:|---:|---|
| `.env.example` | +22 | +27 | Both merely append. Trivial. |
| `index.html` | +443 −157 | +20 −8 | Lopsided — camera dominates; Flo adds a room bar |
| `main.js` | +97 −8 | +132 −98 | Flo restructures; camera adds startup |
| `server/localServer.js` | +41 −4 | +629 −83 | Flo rewrites the router; camera holds 8 channels in it |
| `preload.js` | +17 | *deleted* | modify/delete |

Files Flo **adds**, none of which can conflict:

```text
ScreenGod/server/room.js              ScreenGod/control_section/roomBar.js
ScreenGod/server/roomRegistry.js      ScreenGod/lifecycleLogger.js
ScreenGod/server/roomTimer.js         ScreenGod/login.html
ScreenGod/server/auth.js              ScreenGod/rooms.html
ScreenGod/BREAK-TEST-FINDINGS.md
```

Files Flo **deletes**: `ScreenGod/preload.js` — and nothing else.

---

## Why Phase 1 was done first, and alone — settled, kept for the reasoning

Phase 1 and Phase 2 fail in different ways, and mixing them destroys the ability to tell
which caused what.

- **Phase 1 had no tests.** It fails silently. A camera channel re-homed onto the wrong
  signature, or an auth gate that does not cover what it should, produces an app that
  starts and looks correct.
- **Phase 2 brings 196 tests with it.** It fails loudly, with a test name attached.

Done together, a red test in Phase 2 might have been caused by a Phase 1 mistake made days
earlier, with no clean commit to bisect back to. Doing Phase 1 alone meant it was signed
off by hand before anything depended on it — which is what `daa7354` and `40e48ac` are.

The same reasoning is why Phase 2 now waits for Flo rather than being merged into a base
that is still moving. See the GATE below.

---

## Phase 0 — preflight — DONE

> Historical. Kept because the reasoning still explains the branch you are on.
> Do not re-run these commands.

```bash
cd /Users/user/Desktop/ScreenGod_Repo && git fetch origin && git status
```

The working tree must be clean before starting. It is, as of `6d2f0d6`.

The four newest commits on `feat/leaderboard-flow` — `937375a`, `f00f577`, `4b31952`,
`6d2f0d6` — exist **only on this machine**. Before a multi-day merge, mark them so they
survive an accidental branch deletion:

```bash
git tag pre-multiroom-leaderboard feat/leaderboard-flow
```

A tag is local and costs nothing. Pushing `feat/leaderboard-flow` to `origin` is the
stronger backup, but it publishes the work — a separate decision, taken deliberately.

### What Flo needs — notice, not permission

Flo's sign-off is **not** a precondition here, because nothing is being landed on `main`
and no claim is being made that his branch is finished. Merging into a side branch decides
nothing on his behalf.

What he does need is to be **told**, and told before he writes much more:

> The rest of multi-room should continue from `integrate/multi-room-camera`, not from
> `multi-room-web-cutover`.

If he keeps building on the old branch, these same five conflicts regrow against his new
commits and this work is thrown away. That is the only way this exercise fails, and it
fails through silence rather than through anything technical.

### DECIDED 2026-09-06: cameras are per-room — 4 per room, 3 rooms, 12 total

Supersedes the venue-wide arrangement in place today. Step 5 implements this.

It fits Flo's architecture rather than fighting it. `server/room.js` states the Phase 2
decision plainly: rooms are **fully isolated** — media, clue files, translations and
thumbnails all live in the room's own folder, *"so a room folder can be copied or backed
up as a self-contained unit."* Cameras belonging to a room follows the same grain. It also
maps exactly onto the existing UI: 4 cameras per room is precisely the 2x2 wall the GM
already watches, so the console filters by room rather than changing shape.

#### ⚠️ The collision this creates — camera passwords cannot live in a room folder

`camera/cameraConfigStore.js` encrypts camera passwords with Electron `safeStorage`, and
records why that constrains where they may be stored:

> safeStorage is machine- and account-bound (Keychain on macOS, DPAPI on Windows)

So the two principles meet head-on. A room folder is supposed to be copyable to another
machine as a self-contained unit; an encrypted camera password copied to another machine
is **undecryptable there**. Putting camera credentials in `data/rooms/<id>/` produces a
room folder that looks self-contained, copies without error, and yields cameras that
silently fail to authenticate on the destination machine.

The repo has already taken this decision once, in
[BOOKING_SHEET_SETUP.md](BOOKING_SHEET_SETUP.md), for the same reason: the Google key file
goes in userData and *"deliberately not in `data/` — that folder gets copied around when
rooms are moved between machines, and a credential should not travel with room content."*

**Recommended split, consistent with that precedent:**

| What | Where | Why |
|---|---|---|
| Camera **assignment and identity** — id, name, address, enabled, which room | `data/rooms/<id>/cameras.json` | No secrets. Copies cleanly. Makes the room genuinely self-contained. |
| Camera **credentials** — encrypted passwords | `userData`, keyed by camera id | Machine-bound by construction. Re-entered once per machine, which is honest about what safeStorage guarantees. |

A room copied to a new machine then arrives with its four cameras defined and needing
passwords — a visible, recoverable state, rather than a silent authentication failure.

#### ⚠️ REVERSED 2026-09-09 by Flo — one server PC, all rooms, 12 streams

**The section below is wrong about the deployment and is kept only for its reasoning.**
Flo confirmed the actual architecture, and it is the opposite of what was assumed here:

> The server PC is the one that stores all the data of all the rooms. The individual PCs
> are just the hull to control that room from one set place.

And decisively, on concurrency:

> All three rooms can be played at the exact same time and often will be.

So there is **one server PC holding every room's data**, with a thin control PC per room,
and every room is live simultaneously. MediaMTX therefore streams **all rooms at once —
12 paths, not 4**. Scoping the stream to an "active room" left the other two control PCs
watching a dead camera wall while their games were running.

Implemented 2026-09-09; see the CAMERA_PLAN.md progress entry of that date. Two things
that section got right and that survive the reversal: cameras belong to a room, and
credentials stay out of the room folder. Both are *more* correct under one server, because
all 12 cameras are administered and decrypted on the same machine.

**What this invalidates:** the soak evidence. "Four concurrent cameras per machine is the
real production shape" was true only of the abandoned deployment. The real shape is
**12 concurrent on one machine, for a full shift** — three times what C7 measured, on
hardware nobody has tested. That is now the largest open risk in the system.

#### DECIDED 2026-09-06 — the active room's 4, because it is one console per room

> Superseded — see the reversal directly above.

The venue runs **one console per escape room**, three consoles. Each machine therefore
drives one room and streams that room's 4 cameras. MediaMTX's `paths` map holds 4 entries,
never 12.

**Flo has already built the mechanism**, which is a good sign the deployment matches the
architecture rather than fighting it. `.env.example` on his branch:

```text
# Which room THIS machine's local Electron windows control ("the active room").
# Set this on a fixed install where a machine should ALWAYS come up on the same
# room: it overrides the remembered choice on every start.
# ACTIVE_ROOM=pirate-ship
```

wired in `main.js` as `preferredRoom: process.env.ACTIVE_ROOM`. Each venue PC sets
`ACTIVE_ROOM` to its own room; `cameraService`'s path map is built from that room's
cameras. There is no per-switch start/stop to write, because a fixed install does not
switch.

**What this settles beyond the merge:**

- **The existing soak evidence applies directly, with no extrapolation.** Four concurrent
  cameras per machine is the real production shape, not a scaled-down test. The pending
  full-shift soak answers the memory-creep question for the actual deployment.
- **Hardware acceleration stays a 4-camera decision**, as already measured.
- **The credential split above costs almost nothing.** A machine owns one room and its four
  cameras, so re-entering passwords only arises when a room is moved to different
  hardware — rare, and visible when it happens.

**Worth raising with Flo, not blocking:** if each machine is a fixed single-room install,
what are the Rooms admin page and the room bar for in practice — switching between rooms
on one machine, or administering rooms whose data lives on other machines? That shapes
what he builds next, and he is better placed to answer it than this document is.

> **ANSWERED 2026-09-09.** Not a fixed single-room install. One server PC owns every
> room; the per-room PCs are thin control clients. So the Rooms admin page administers
> all rooms from one place and is central rather than vestigial, and the multi-room
> work in PLAN.md Phases 2-4 is exactly the architecture the venue wants.

---

## Phase 1 — camera ⇄ multi-room — DONE (`daa7354`, `40e48ac`)

> Historical, and the record of how this branch was built. Do not re-run it.

```bash
git switch -c integrate/multi-room-camera main
git merge origin/multi-room-web-cutover
```

This stops with the five conflicts above. Resolve in the order below — easiest first, so
Flo's structure is familiar by the time the hard one arrives.

### 1. `.env.example` — take both sides

Both only append: camera vars against Flo's auth/LAN vars. Delete the markers, keep both
blocks. No judgement required.

### 2. `index.html` — camera's version wins, re-apply the room bar

Lopsided in our favour: 443 lines of camera against 20 of room bar. Start from the camera
side and hand-add Flo's room bar markup.

Then check the `<script>` block, which both sides edited. **Script order carries meaning
here** — `control_section/gameSession.js` must load before `control_section/startButton.js`,
because the latter guards on `window.gameSession` existing and gives up if it does not.

### 3. `preload.js` — honour the delete

```bash
git rm ScreenGod/preload.js
```

Verified on 2026-09-06 rather than taken on trust, because this is the conflict that looks
alarming and is not:

- `main`'s `webShim.js` already defines `window.cameraAPI` (line 134).
- `main`'s `server/localServer.js` already routes all eight camera channels (lines
  188–195): `get-cameras`, `get-camera-status`, `get-camera-stream-info`, `save-camera`,
  `delete-camera`, `test-camera`, `restart-camera-service`, `camera-ptz`.
- Camera **video** never used the bridge at all — `getStreamInfo()` returns WHEP URLs and
  the renderer connects to MediaMTX directly.

Cameras already work end-to-end over WebSocket. Phase 3's cutover costs them nothing.

### 4. `main.js` — Flo's structure, camera's startup re-inserted

Take **their** version wholesale, then re-insert the camera side's ~97 lines: `CameraService`
startup and the MediaMTX packaged-path resolution.

Do not reconcile this hunk by hunk. Flo rewrote the file's shape (+132 −98); a
hunk-by-hunk merge yields a file that is neither shape and that nobody can reason about
afterwards.

### 5. `server/localServer.js` — the real work

Take Flo's rewritten router (+629 −83), then re-home the eight camera channels into
`buildInvokeHandlers` with the new `(room, …)` signature.

This is where the per-room-vs-venue-wide camera question from Phase 0 gets answered in
code.

### ⚠️ The security interaction — verify explicitly, do not assume

`main`'s camera block in `server/localServer.js` carries this warning verbatim:

> SECURITY: this transport still has no authentication (Phase 1 / PLAN.md Phase 4). It
> stays bound to loopback, so these channels are no more reachable than the clue and HA
> channels already beside them — but they do add camera administration to what an
> unauthenticated local client can do. **Authentication must land before this server is
> exposed to LAN/Tailscale.**

Flo's Phase 4 (`27c1e36`) does *both* halves at once: it adds shared-passphrase auth **and**
binds to the LAN. **This merge is the moment that precondition is tested.**

His model, from `.env.example`: `ACCESS_TOKEN` gates the control pages, the WebSocket and
the media upload endpoint, and the server *refuses to start on a non-loopback host* unless
it is set. `REQUIRE_AUTH_ON_LOOPBACK` defaults false, so the console machine itself needs
no passphrase — correct, since whoever is at the console is physically in the building.

**The concrete check:** the eight camera channels must live inside
`buildInvokeHandlers` — the router `ACCESS_TOKEN` actually gates — and not on any separate
or earlier-registered path that bypasses it. Four of them are administrative:
`save-camera`, `delete-camera`, `restart-camera-service`, `camera-ptz`. Outside the gate
they expose camera administration and live PTZ steering to anything on the venue LAN.

Verify by reading the merged router, as its own step. The re-homing in step 5 will not
carry it automatically.

### Verifying Phase 1 — a narrow bar, by hand, because there are no tests

```bash
cd ScreenGod && npm start
```

**The question being asked is only: did the conflict resolution lose anything?** It is NOT
"does multi-room work". Flo's branch is partially done, so half-built multi-room behaviour
will fail by design, and reading that as a botched merge would send someone hunting a bug
that does not exist.

What must hold — the camera subsystem, which was complete before the merge and must still
be:

```text
the app boots                           cameras stream
the 2x2 wall renders and reconnects     PTZ actually moves a camera
clues send to the player screen         the timer runs, pauses, adjusts
```

Then the same list in a browser tab at `localhost:4173`. After Phase 3 that transport is
the only one, so a browser-only regression is a total regression, not a degraded mode.

Structural checks, which matter more here than behaviour:

```text
all 9 of Flo's new files present        preload.js gone
Flo's router structure intact in server/localServer.js
the 8 camera channels inside the auth gate, not beside it
```

Anything failing that is *recognisably* an unfinished multi-room feature is Flo's
remaining work, not a merge defect. Note it for him rather than fixing it.

### Escape hatches

```bash
git merge --abort                                          # mid-conflict, before committing
git switch main && git branch -D integrate/multi-room-camera  # after committing; discards the attempt
```

`main` is never modified by Phase 1, and nothing reaches GitHub until an explicit
`git push`. Every step is reversible.

### Handing it over

Once the bar above is met, the branch is a deliverable rather than an experiment — Flo
builds on it, so it has to be somewhere he can reach:

```bash
git push -u origin integrate/multi-room-camera
```

Then tell him, in the words of *What Flo needs* above. Pushing publishes the work, so take
that step deliberately.

---

## Phase 2 — merge the leaderboard in

**Only once the multi-room work on this branch is finished.** See the GATE below for why,
and for the one question that decides it.

Then, from this branch:

```bash
git merge feat/leaderboard
```

A real merge, not a copy-across: both branches descend from `857e63e`, so history is
shared and nothing is applied twice.

Measured with `git merge-tree --write-tree` on 2026-09-06, **before** the remaining
multi-room work — so this is a floor, not a forecast. Every file the rest of that work
touches may join the list:

```text
CONFLICT (content)         ScreenGod/clues_section/clues.js
CONFLICT (content)         ScreenGod/control_section/secondWindow.js
CONFLICT (content)         ScreenGod/control_section/timer.js
CONFLICT (content)         ScreenGod/fileManager.js
CONFLICT (content)         ScreenGod/index.html
CONFLICT (content)         ScreenGod/main.js
CONFLICT (content)         ScreenGod/server/localServer.js
CONFLICT (modify/delete)   ScreenGod/preload.js
```

`preload.js` is honoured as a delete, for the reason given in Phase 1 step 3: cameras and
everything else already work over WebSocket, and the leaderboard's `sessionAPI` block
ports into `webShim.js` instead. `webShim.js` and `package.json` auto-merge today, which
is worth re-checking rather than assuming when the time comes — an earlier draft of this
paragraph listed both as conflicts and was wrong.

The steps below are the order to take the conflicts in, and what each one has to preserve.

### 2a. The architecture-independent files — VALIDATED, with three corrections

```text
storage/sessionStore.js            control_section/gameDetails.js
storage/excelExporter.js           control_section/gameResults.js
analytics/analyticsService.js      control_section/hintDetails.js
analytics/staffService.js          control_section/workbookStatus.js
analytics/gameSessionService.js    styles/game-setup.css
styles/game-finish.css             styles/leaderboard.css
9 of the 10 files in test/         the five plan documents
```

`gameSessionService.js` comes across here rather than waiting for 2e: it requires only the
three UMD rules modules above, and 2e reworks *which events call it*, not what it depends
on. Its tests then pass immediately.

`exceljs@^4.4.0` has to be added to `dependencies` — `excelExporter.js` needs it and the
merged `package.json` does not list it.

Storage location needs no change: the journals deliberately live at the top of `data/`,
not per-room, because analytics is cross-room — which already matches the multi-room
layout.

#### ⚠️ Three things this section got wrong, found by doing it

This list was inherited from `LEADERBOARD_INTEGRATION.md`'s "ports unchanged" table, which
was written before commit `937375a` and before Flo rewrote `fileManager.js`. It was
accurate then. Three claims had gone stale:

**1. It is 9 of 10 test files, not 10.** `test/excelSummarySheets.test.js` requires
`../ipc/sessionHandlers.js` — the transport file 2d deletes and re-homes. It cannot pass
until 2d, and it is the one remaining failure. The other nine are genuinely free of
architectural dependencies, as claimed.

**2. `fileManager.js` was missing from the plan entirely.** Both sides changed it: the
leaderboard added the official-duration config (+219/−32), Flo turned it into a thin layer
forwarding to the active room. Seven `config.test.js` tests need the leaderboard half.
Reconciling it is its own step — see 2c-bis below.

**3. The renderer files are NOT separable from 2d.** The assessment described
`gameSetup.js`, `gameFinish.js` and `leaderboard.js` as "mechanically fine, each needs a
`roomId`", which reads as work that can be done ahead of the channel re-homing. It cannot.
Verified against this branch's transport layer:

```text
sessionAPI in webShim.js .............. 0 occurrences
session channels in localServer.js .... 0 occurrences
```

Those three plus `gameSession.js` and `startButton.js` all reach through
`window.sessionAPI`, which does not exist until 2d. Bringing them across early stages five
dead files and an `index.html` whose 🏆 button throws. They belong *after* 2d, not before.

**The pattern worth carrying forward:** the measurements in this document — "5 conflicts",
"+629 lines", the file lists — are claims about two fixed commits and stay true. Claims
that something has *no* dependencies are claims about everything else holding still, and
they rot. When reusing this plan, re-verify the negative claims first.

### 2b. Restore the test script — before 2c, not after

`package.json`'s `"test"` is the placeholder on both merged branches. Put it back:

```json
"test": "node --test \"test/**/*.test.js\""
```

This is what gives the rest of Phase 2 a safety net. Doing it first means every step from
2c onward is verifiable; doing it last means repeating them.

**This earned its keep immediately.** Restoring the script before the migration fix, rather
than at the end of Phase 2, is what surfaced corrections 1 and 2 above — as eight named
test failures, minutes after 2a, rather than tangled up with the genuinely hard work in
2d-2e days later.

### 2c. Patch `roomRegistry.js` — VALIDATED

Its legacy migration copies everything at the data root into `rooms/default/`, skipping
only `rooms`. Add to `LEGACY_SKIP_ENTRIES`:

```text
sessions.json   hint-events.json   staff.json   ScreenGOD_Data.xlsx   backups
active-room.json
```

`active-room.json` was not in the original list and belongs there for the reason its own
comment in `roomRegistry.js` already gives: it records *this machine's* choice of active
room, and a room folder must stay copyable between machines without carrying another PC's
preference inside it. Its declaration moved above the set that now references it.

Without this the journals are duplicated into a room folder where nothing will read them.

### 2c-bis. Reconcile `fileManager.js` — VALIDATED

Not in the original plan; see correction 2 above. Adds the official-duration config and
room identity to Flo's forwarding layer. Resolve `fileManager.js`'s merge conflict this
way.

**Official game length is PER ROOM** (decided 2026-09-06, alongside per-room cameras), so
the three escape rooms may differ. This needed almost no implementation: Flo's
`loadConfig`/`saveConfig`/`updateConfig` already forward to the active room, so a reader
and writer built on them are per-room by construction. The decision cost a comment.

**Room identity now comes from the Room object**, which is precisely what
`LEADERBOARD_PLAN.md` anticipated — *"When PLAN.md Phase 2 lands, the Room object supplies
these instead and this becomes the single-room fallback."* Phase 2 has landed, so there is
no fallback branch left to keep. `roomRegistry.loadRoomFromDisk` already derives a room's
display name from its own `roomName` config key, which is the same key `setRoomName`
writes — the two halves had agreed all along.

- `getRoomId()` returns the room's folder slug, fixed at creation. That is the property
  analytics requires: a room renamed mid-life must not split into two rows across all
  history.
- Pre-Phase-2 records stored `"default"`, which is also the default room's id, so old and
  new sessions group together rather than splitting.
- `setRoomName()` updates the cached `Room.name` as well as the file, or the rename is on
  disk while every `getRoomName()` in the process stays stale.

`config.test.js` moves to `data/rooms/<id>/config.json` and points `roomRegistry` at its
temp folder before first use. The assertions are unchanged — what moved is where the
config lives, not what the reader and writer owe the caller.

---

## ⚠️ GATE — everything below is unstarted and waits on Flo

Steps 2d-2h attach the leaderboard to the three files Flo may still be reshaping:
`server/localServer.js` (2d), `server/roomTimer.js` (2e) and `clues_section/clues.js` (2g).
If he restructures any of them, this work is redone.

**The question to put to him:** are those three files stable, or does the rest of his
multi-room work change them?

This is the same reasoning that produced Phase 1 — resolve against a fixed base, not a
moving one — applied to the leaderboard instead of the cameras.

---

### 2d. Re-home 13 session channels

Into `buildInvokeHandlers` / `buildEventHandlers`, room-scoped, with `(room, …)` for
invokes and `(payload, ctx)` for events.

**Thirteen, not the assessment's eleven.** Commit `937375a` added two:
`update-session-details` and `resume-session`.

`ipc/sessionHandlers.js` is deleted and re-homed. `preload.js` is already gone. `webShim.js`
becomes the only renderer-side definition — the three-place rule collapses to a two-place
rule, which is a genuine simplification.

### 2e. Re-hook `gameSessionService` onto `roomTimer.command()`

Replace the renderer's four notifications:

| Renderer today | Server-side hook |
|---|---|
| `start` / `toggle`→running | `timer-started` / `timer-resumed` |
| `pause` / `toggle`→stopped | `timer-paused` |
| `add` / `subtract` | `timer-adjusted` |

Note their `parseAdjustment` allows any validated second count, not just ±60. The service
becomes room-scoped: one live session per room, not one globally. The timestamp arithmetic
itself is untouched.

**This is the highest-risk step in the plan**, and specifically the `resume-session`
arithmetic — the stop-to-resume interval must be recorded as pause time, not play time. It
is risky because it degrades *quietly*: a pause miscounted by ninety seconds does not
crash, it writes a completely plausible-looking leaderboard row that is wrong, onto a
permanent record that cannot be reconstructed afterwards. The tests in 2a catch this; a
running game watched by eye does not.

### 2f. Take Flo's `timer.js` wholesale

Theirs makes the file a pure view. Ours adds notifications to a renderer-owned clock that
no longer exists after Phase 3. Drop ours entirely; the server hooks in 2e replace it.

### 2g. Take Flo's `clues.js`, re-apply the Stage 3/4/5 interpositions

`sendCurrentClue()` survives on their branch and is still the single funnel to the display.
It now emits `clue-state` — the whole selection state, owned by the room.

**Keep the explicit `hint-sent` event alongside `clue-state`.** `clue-state` is a state
broadcast, not an event: it fires on selection changes and clears alike. Deriving "a hint
was actually sent, and which one" by diffing state is fragile, and breaks outright on a
re-show, which must count as a second hint. The renderer already knows the difference and
says so — do not make the server infer it. `{ system: true }` continues to suppress
recording for the Start/Stop messages.

Also re-apply from `937375a`: the inverted Start flow (start the game, open the dialog
beside it), `stoppedStartTime` parking, and the `notifySessionChanged()` calls the Start
button listens for.

### 2h. Re-verify the Start ordering property

`startGame()` currently relies on `notifyGameStarted()` landing before `resetTimer()`, so
the reset lands on the new session rather than the previous one. With the clock server-side
the reset becomes a `timer-command` that the server orders itself.

From `937375a`'s own commit message: this needs re-verifying, **not assuming**.

### 2i. Verify

```bash
cd ScreenGod && npm test
```

Then a live game per transport — Electron and browser — start to finish, including a
deliberate accidental Stop followed by Resume Session, with the recorded completion time
checked against a stopwatch.

---

## Summary of what changes against the earlier assessment

| Assessment said | Actually |
|---|---|
| 5 conflicts | 5 conflicts — confirmed, and the same five files |
| 11 session channels to re-home | **13** — `937375a` added two |
| (not mentioned) | **No test suite exists on either merged branch** |
| (not mentioned) | **Phase 4's auth+LAN bind meets camera admin channels in step 5** |
| 10 portable test files | **9** — `excelSummarySheets.test.js` needs `ipc/sessionHandlers.js` |
| `fileManager.js` not mentioned | **Both sides changed it**; it is now step 2c-bis |
| renderer files "mechanically fine" | **Blocked on 2d** — `window.sessionAPI` does not exist before it |
