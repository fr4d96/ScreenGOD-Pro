# Screen Human — Multi-Room / Remote-Access Architecture Plan

This is the **single source of truth** for this effort. It's meant to survive across machines and across sessions (human or Claude Code) — read the "How to use this file" section before touching anything below.

## Context

A full audit of the app found it hard-wired for exactly **one room per process**: `mainWindow`, `secondWindow`, the Home Assistant client, and the entire `data/` folder are module-level singletons, and every IPC handler assumes exactly those two windows exist. The "virtual screen" preview only captures the same machine's second monitor for a local operator preview — nothing today actually sends anything to another PC.

The goal is a server PC running **multiple rooms** at once, each room's guest display shown on a **separate PC over the LAN**, with operators getting **full control from anywhere**, while on-site operation must keep working with **zero internet dependency** (remote access is additive, never a requirement).

**Hard constraint:** remoting in must only ever reach the control application (the "Screen Human" body/control panel) — it must never touch, mirror, or disrupt the in-room guest-facing display screen. This rules out any remote-desktop-style approach (RDP, VNC, TeamViewer/AnyDesk, etc.), since that class of tool is well known to blank/redirect a machine's physical monitor output the moment someone connects remotely (classic Windows RDP console-session takeover) — which would knock out the in-room screen exactly when a game is running.

Phase 0/1 are additive and behavior-preserving — the app keeps working exactly as it does today throughout both.

## Recommended direction

- **Reject video/WebRTC streaming** of room displays — too much CPU/bandwidth/latency for a mostly-static countdown+text+image screen, and it degrades sharpness. Instead: a **state-sync thin client**. The display page keeps ~90% of today's `secondWindow.js` logic but receives the same events (`update-timer`, `display-clue`, `video-control`, media selection) over a **WebSocket** instead of Electron IPC, with media files served over local HTTP instead of `file://` paths.
- **Unify local and remote into one code path**: the Electron main process hosts a local **HTTP + WebSocket server** that owns all room state and serves the control UI and display UI as plain web pages. Both the on-site Electron windows and any other PC's browser (LAN or remote) become equally-capable clients of that one server.
- **Remote access via a private mesh VPN (Tailscale)** rather than public port-forwarding: the server binds to its LAN + tailnet interfaces only; remote operator devices join the same tailnet. On-site LAN clients hit the server's local LAN IP directly and never touch the internet — so remote-access downtime can never break on-site operation.
- **Remote access is a web page, not a remote desktop.** A remote operator's browser talks to the control-role WebSocket endpoint over the tailnet — the exact same protocol a LAN control client uses, just reached from further away. There is no screen-mirroring or session hijacking involved anywhere, so an in-room display PC (or the server PC's own physical output) is structurally incapable of being disrupted by a remote control connection — it's simply never in the data path.
- Replace the global singletons with a **`Room` abstraction** in Phase 2 (own state, own `data/rooms/<id>/` folder, own connected WS clients) — Phase 1 deliberately keeps today's single-implicit-room shape so Phase 2 is a mechanical generalization, not a rewrite.

---

## Related documents

- **[BREAK-TEST-FINDINGS.md](BREAK-TEST-FINDINGS.md)** — adversarial testing of the Phase 2 build (2026-08-27). **All P1/P2/P3 items are fixed.** What remains is the upload endpoint's dependency on Phase 4 authentication, plus two deferred items (free-text room names, and clue text rendered with `innerHTML`). Read it before starting Phase 4; it also records what has already been proven sound, so that does not get re-tested.

## How to use this file

- **Before starting:** read this file top to bottom, find the first unchecked (`- [ ]`) item, and read its surrounding phase context before touching code.
- **While working:** check off (`- [x]`) items as they're completed. If a step turns out to need a different approach than written, **edit the plan text itself** to reflect reality — don't leave it stale.
- **Before stopping (every session, no exceptions):** append one entry to the **Progress Log** section at the very bottom. Never edit or delete prior entries — only append. Use this template:

  ```markdown
  ### YYYY-MM-DD — <who/what, e.g. "Claude Code session">
  **Done:** <what was completed, referencing file paths>
  **Next:** <the specific next unchecked step(s) a future session should pick up>
  **Notes:** <anything a future session needs to know that isn't obvious from the code/plan — gotchas, decisions made, things tried that didn't work>
  ```

---

## Phase 0 — Safe groundwork (no behavior change)

Refactors/bugfixes only, in this order (each independently testable/revertable):

- [x] **`clues_section/clues.js:35`** — `translatedClues = null;` → `let translatedClues = null;` (implicit global today; will break under strict mode / ES modules later).
- [x] **`main.js` `get-containers` handler** — dead `clues.containers && Array.isArray(...)` branch removed; collapsed to the single real branch (`readClues()` only ever returns a plain array or `[]`).
- [x] **Deduped "copy file into data folder" logic** — new **`fileHelpers.js`** exports `ensureInDataFolder(absoluteSourcePath, dataFolderPath, { overwrite })` and `pickAndImportFile(browserWindow, { filters, title, dataFolderPath })`. All 4 call sites (`menu.js` New File, Select HA Links File, `selectFile()`; `main.js` `dialog:openImage`) now call into these. New File uses `{ overwrite: true }` since it's always meant to produce a fresh blank file, not preserve a stale same-named one.
- [x] **Split `main.js` (601 → 283 lines) into `ipc/clueHandlers.js`, `ipc/mediaHandlers.js`, `ipc/haHandlers.js`** — each exports `register(ipcMain, ...)`. `mediaHandlers`/`haHandlers` take getter functions (`getMainWindow`, `getSecondWindow`, `getHaClient`) rather than values, since those singletons are reassigned after registration (e.g. `secondWindow` → `null` on close, `haClient` created inside `app.whenReady()`). `haHandlers.js` also exports `getHALinksPath` and `setupHAEventListeners` for `main.js`'s HA `'authenticated'` handler to call directly.
- [x] **Fixed Home Assistant reconnect giving up forever** (`automation/homeAssistantClient.js`) — removed the 10-attempt cap; now retries indefinitely with exponential backoff capped at 60s, resets on successful connection. Also fixed a related bug found while re-testing: `disconnect()` (called on app quit) closes the socket, which fires the `'close'` handler, which was unconditionally calling `attemptReconnect()` — i.e. quitting the app scheduled a reconnect attempt during shutdown. Added an `intentionalDisconnect` flag, checked at the top of `attemptReconnect()`, cleared at the start of `connect()`.

**Verification:** run the app, exercise New File / Open / Save, wallpaper/music/sound/video pickers, image clue picker, HA Links file picker, HA Linker window — confirm byte-identical behavior to today.

---

## Phase 1 — Local HTTP + WebSocket server (additive, non-breaking)

**Goal:** prove the transport by loading `http://localhost:PORT/index.html` and `.../secondWindow.html` in ordinary browser tabs, fully functional, side-by-side with the still-working Electron windows.

- [x] **Library: Node's built-in `http` + the already-installed `ws`** (no Express) — implemented exactly as planned in `server/localServer.js`.
- [x] **New file `server/localServer.js`** — `startLocalServer({ port, getDataFolderPath, appRootPath, getHaClient })`, started from `main.js` in `app.whenReady()` alongside the existing window creation. Serves `index.html`/`secondWindow.html`/`haAutomiser.html`/`webShim.js` and the `styles/`/`clues_section/`/`control_section/`/`automation/` directories from an explicit allowlist (deliberately not a wide-open static server, to avoid exposing `node_modules`/`.env`/etc.), plus a `/media/*` route serving files out of the data folder (path-traversal-checked on both routes).
- [x] **WS envelope** implemented exactly as planned (`invoke`/`invoke-reply` with correlation ids, `event` for fire-and-forget).
- [x] **New file `webShim.js`** — self-activates only when `window.clueAPI` is missing; rebuilds `clueAPI`/`electronAPI`/`mediaAPI` over the WebSocket. Also always defines `window.mediaUrl(dataFolderBase, relativePath)`, used by the one renderer edit needed (`clues.js`, `popup.js` — image clue URLs now go through it instead of a hardcoded `file://` prefix).
  - **New file `server/displayHub.js`** (not originally named in the plan, but necessary to satisfy verification step 3 below): the single place that knows about every connected control/display client, Electron or WS. `ipc/mediaHandlers.js`'s `timer-update`/`to-second-window`/`to-main-window`/`send-clue` handlers and `menu.js`'s wallpaper/video-selected sends now go through `displayHub.toDisplay`/`toControl`/`sendMediaToDisplay` instead of touching `getSecondWindow()?.webContents.send(...)` directly — this is what makes an event sent by *either* transport reach clients on *both* transports.
  - Small additive exports added to the existing Phase-0 `ipc/*` modules so the WS router calls the exact same logic instead of duplicating it: `clueHandlers.getContainers`, `haHandlers.getPossibleStates`/`getHaEntities`/`getHaAreas`, `mediaHandlers.resolveMediaConfig`.
  - `load-config`'s WS response returns `/media/...` URLs (via `resolveMediaConfig` with a different path-resolver callback); the Electron IPC response is byte-for-byte unchanged.
- [x] **Explicitly out of scope for Phase 1**, confirmed still true: no multi-room, no `data/` layout changes, no authentication — and the server is bound explicitly to `127.0.0.1` (caught during review: `http.createServer(...).listen(port, cb)` with no host binds to *all* interfaces by default, which would have made this reachable from the LAN with zero auth; fixed by passing `"127.0.0.1"` explicitly). `dialog:openImage` (native file picker) is a known, explicitly-flagged gap over the web transport - returns `null` with a console warning rather than crashing.

**Verification — all passed:**
1. `npm start` — both Electron windows behave as before.
2. Opened `http://localhost:4173/index.html` and `.../secondWindow.html` in two plain browser tabs (via the Browser tool) — sending a clue and starting the timer from the control tab updated the display tab in real time.
3. The same browser-tab-originated clue and timer update also reached the *Electron* `secondWindow` (confirmed via screenshot: same clue text, ticking timer) — proving `displayHub`'s cross-transport bridging works, since Electron-originated events go through the identical `displayHub.toDisplay()` call.

---

## Phase 2 — Room abstraction & multi-room data

**Decisions taken before starting (see Progress Log 2026-08-27):**
- **Rooms are FULLY ISOLATED.** Everything — config, clue files, media, translations, thumbnails, HA links, history — lives inside `data/rooms/<id>/`. Nothing is shared between rooms, so a room folder can be copied or backed up as a self-contained unit. (The alternative, a shared media library at the data root, was rejected.)
- **Migration copies, never moves.** On first launch the old flat `data/` contents are copied into `data/rooms/default/`, leaving the originals in place as a fallback.
- **Admin surface is a web page** (`rooms.html`), not Electron menu entries — it is reachable from any LAN/remote client, which is where Phases 3–5 end up anyway.

- [x] **`dataFolderPath` singleton replaced by a `Room` class** (`server/room.js`): own folder, config, clue file, ha-links, history, thumbnails, and own WS client sets (`controlClients` / `displayClients`). `server/roomRegistry.js` owns the set of rooms, discovery, creation, lazy init and the legacy-data migration. `fileManager.js` and `thumbnailLoader.js` are now thin forwarders to the **active room** so the whole Electron IPC path kept working unchanged.
  - **`mainWindow`/`secondWindow` are deliberately NOT replaced yet** — they stay bound to the single "active room" until Phase 3 retires the Electron IPC path entirely. `displayHub` gates on the active room so a background room's clue can never appear on the local Electron display. This differs from the original wording of this step, which implied all three singletons go at once; splitting it keeps Phase 2 additive.
- [x] **`global.haLinks` is now per-room** (`room.haLinks`, primed from each room's own `ha-links.json`). `main.js`'s HA `event` handler walks every room and matches against that room's links, then sends the action through `displayHub.toControl(..., room)` — so an automation fires only in the rooms that configured it, and two rooms may legitimately watch the same entity. Links for **all** rooms are primed on HA authentication, not just the active one, so a background room's automations keep firing.
- [x] **Room registry + admin surface**: `rooms.html`, served by `localServer` and backed by new invoke channels `list-rooms`, `create-room`, `set-active-room`, `list-clue-files`, `assign-clue-file`, `create-clue-file`. Lists rooms with live client counts, creates rooms, assigns/creates clue files, switches the active room, and links straight to each room's control and display pages.
- [x] **WS envelope gains a `room` field**; `server/localServer.js` routes by room. Clients declare their room at connect time (`?room=<id>`, handled in `webShim.js`) and may override per message. Media URLs became **`/media/<roomId>/<path>`**, resolved inside that room's folder with the path-traversal guard now anchored to the room. Omitting the room falls back to the active room, so every Phase 1 URL still works.

**Admin page additions (same session, after first review):**
- [x] **Per-room progress bar on `rooms.html`.** The track is one hour (`ROOM_DURATION_SECONDS` in `server/room.js`, matching `control_section/timer.js`'s `60 * 60`). It fills as the game runs and **overflows past the track's right edge** with a striped red segment once a team goes into overtime, with the exact figure beside it (`+04:15 OVERTIME`). Also renders paused (`45:36 left · paused`), idle (`Not running`), and warns `control disconnected` when a room reports running but has no control client left.
- [x] **`timer-update` payload extended** with `totalSeconds` and `isRunning` (it previously carried only the formatted `timeString` and `isRed`, which is neither enough to compute progress nor to tell running from paused). `totalSeconds` goes negative in overtime, which is what drives the overflow. `toggleTimer()` now calls `updateDisplay()` after flipping state — pausing stops the interval, so without that the last update the server ever saw would still say "running". Both transports record it via `room.recordTimerUpdate()`.
- [x] **"← Rooms" bar on the control page** (`control_section/roomBar.js` + `.room-bar` in `styles/global.css`), showing the room's display name and linking back to the admin page. Shown **only when served over HTTP** — inside Electron the page is loaded via `file://`, where `/rooms.html` would not resolve and the native menu bar is the navigation. It is `position: fixed` in the bottom-right rather than in the document flow, because `body` is `height: 100vh; overflow: hidden` and an in-flow bar would push the app section down and clip it.
  - Deliberately **not** added to `secondWindow.html`: that page is the guest-facing display, and operator navigation must never appear on it.

**Live room state moved to the server (bug fix — taking control reset the room):**

Opening a second control page for a running room reset it. Root cause: the clock and the clue selection lived in each control client (`control_section/timer.js` owned `totalSeconds` + its own `setInterval`; `clues_section/clues.js` owned `currentClueObject` / `clickedClueID` / `previouslyClickedIDs`). A freshly opened control started at 60:00/stopped with a blank board and immediately broadcast that as the room's state. With one operator the running page's next tick papered over it; with two operators, or if the first page closed, the real game was gone.

- [x] **The room owns its clock.** `server/roomTimer.js` is the single owner: it holds the interval, applies `timer-command` actions (`start`/`pause`/`toggle`/`reset`/`add`/`subtract`) and broadcasts `update-timer` to **every** client of that room — controls included, via the new `displayHub.toRoom()`. `control_section/timer.js` is now a view: it renders what it receives and sends commands. `toggleTimer`/`resetTimer`/`addMinute`/`removeMinute` keep their names so `clues.js`'s `startGame`/`stopGame` are unchanged.
- [x] **The room owns its clue state** — `room.gameState` holds the clue on the display, the untranslated object control pages work with, the selected box, and the ids shown so far. Controls send the whole selection as `clue-state`; the server stores it, renders it to the displays and mirrors it to every *other* control. `clues.js` gained `applyClueState()`, which adopts pushed state and never echoes back (echoing is what would make two control pages fight).
- [x] **State is pushed on connect** — a WS client gets the room's real clock and clue the moment it connects, and the Electron windows get the same on `did-finish-load`. The old client-authored `timer-update` and `send-clue` channels are gone: a client sending them would be trying to overwrite a running game.

**Verified:** with a game running at 47:50 and a clue on the display, a second control page opened mid-game showed **47:35, paused-state correct, and the current clue already adopted**, disturbing neither the display nor the first control. Acting from the second control (pause + new clue) propagated to the first control and the display. A **display reloaded mid-game** recovered the exact time and clue rather than resetting to 60:00 — so a display PC rebooting mid-game no longer wipes the room. Room isolation held throughout (`default` untouched at 60:00 while `pirate-ship` ran).

**Virtual screen replaced with a live display copy (the preview showed nothing):**

The control panel's "virtual screen" was a **screen capture** — `getDisplayMedia()` in `control_section/virtualscreen.js`, routed by `main.js`'s `setDisplayMediaRequestHandler` to the second monitor. It could only ever film a monitor physically attached to the machine running the control page, so it failed everywhere except the original single-PC Electron setup: a browser control page was refused outright (`NotAllowedError` — it is called on `DOMContentLoaded` with no user gesture, and Electron's handler does not cover an external browser), and macOS refused it too (`Failed to get sources`, needs Screen Recording permission). More fundamentally, once room displays are LAN clients there is **no local monitor to film** — and for a remote operator it would have captured their own desktop.

- [x] **The preview is now the real display page, embedded and scaled.** `secondWindow.html?preview=1&room=<id>` in an iframe, rendered at a fixed 1920x1080 logical size and scaled to fit with a `ResizeObserver`. It is a state-driven page, so a second copy renders identical output — exact, no permissions, no video stream, and it works from any machine.
- [x] **New `preview` client role.** Previews receive everything a display does (`displayHub.toDisplay` fans out to `room.previewClients`) but are counted separately, so the admin page still reports how many REAL guest screens a room drives. `room.previewClients` is its own set.
- [x] **Preview is silent and inert** — `secondWindow.js` forces `muted` on the video when `preview=1` (re-applied on every `play`, since the volume handlers reassign `volume` from the room's config), or the room's audio would play out of the operator's machine as well as the room. The iframe is `pointer-events: none` so a stray click can never reach the guest page.
- [x] **`setDisplayMediaRequestHandler` deleted from `main.js`**, along with the now-unused `desktopCapturer`/`session` imports and the dead `screenAPI` bridge in `preload.js`. This also removes the long-standing unhandled `Failed to get sources` rejection — confirmed gone from the startup log.
- New IPC/WS channel `get-server-origin`: Electron loads its pages from `file://`, so the renderer cannot derive the local server's address for the iframe. Over HTTP it is simply `location.origin`.

**Verified:** with a game running, the control panel's preview showed the guest display live (52:53 and the current clue, matching the control's own timer), the embedded video reported `muted: true`, the iframe `pointer-events: none`, and the room reported `1 control / 0 displays / 1 preview`. A freshly opened control page showed the in-progress game in its preview immediately, confirming previews get pushed state on connect.

**Choosing which room a machine comes up on:**

The active room (the one this machine's Electron windows drive) was runtime-only and always started at `default`. It is now configurable and remembered, resolved on startup in this order:

1. **`ACTIVE_ROOM` in `.env`** — explicit deployment config, wins every start. For a fixed install that must always come up on the same room. An id that does not exist is warned about and ignored, never fatal.
2. **The remembered choice** — `set-active-room` ("Make active" on the Rooms page) now persists to `data/active-room.json`.
3. **`default`**, then whatever room exists, so the app always has something to load.

`active-room.json` lives at the **data root, not in a room folder** — it is a property of the installation, not of any room, and a room folder must stay copyable between machines without dragging another PC's choice with it. Setting the active room while `ACTIVE_ROOM` is set logs a warning that the .env value will take over on the next restart.

"Make active" asks for confirmation first. It re-points the machine and rewrites a setting that persists across restarts, so it must not happen on a mis-click. The dialog names the room being replaced, and when that room's clock is running it says so **with the live time on it**. The wording is deliberately accurate about scope: no room data is deleted and no running game is stopped (other control pages keep working) - what changes is which room this PC's local windows follow. Both branches verified: cancel leaves the active room untouched, accept switches it and persists.

**Switching the active room now actually re-points this machine.** `roomRegistry.onActiveRoomChange()` notifies `main.js`, which re-applies the window title and reloads both Electron windows. Without this the switch was cosmetic: `displayHub` began routing the new room's events immediately, but the renderers still held the OLD room's clue list, media config and timer — and if the new room was idle, nothing would ever arrive to correct them, so the window sat on the old room indefinitely. Reloading re-runs every load-time fetch against the new active room, and the existing `did-finish-load` hook then pushes it the room's live clock and clue. **Verified** by watching the Electron window's own preview client move from `default` (previews 1 → 0) to `pirate-ship` (0 → 1) across the switch, with `[rooms] Active room is now "pirate-ship" - reloading local windows` in the log and no errors. This supersedes the earlier note that said a manual reload was needed and that it would be left to Phase 3.

**Verified** all four cases end to end: baseline → `default`; "Make active" on Pirate Ship → written to `data/active-room.json` and still active after a full restart; `ACTIVE_ROOM=default` with `pirate-ship` remembered → env won and the remembered file was left untouched; `ACTIVE_ROOM=does-not-exist` → warned and fell back to the remembered room.

**Verification — all passed:**
1. First launch migrated the legacy `data/` into `data/rooms/default/` (copy; originals untouched) and reported `[rooms] 1 room(s) available: default`.
2. Created a second room "Pirate Ship" (`pirate-ship`) from `rooms.html`.
3. **Isolation proven both directions:** a clue sent from the `pirate-ship` control reached only the `pirate-ship` display (`default`'s stayed empty), and vice versa.
4. **Two concurrent games:** both rooms ran independent timers at once (default 59:07 while pirate-ship showed 59:55, matching their separate start times) — timer events never crossed rooms.
5. **File isolation:** creating a clue file for `pirate-ship` wrote only `data/rooms/pirate-ship/{config.json,pirate-clues.json}`; `default`'s folder was untouched.
6. **Path traversal guards hold** on the room-scoped media route: `/media/pirate-ship/pirate-clues.json` → 200, while `../../../package.json` (raw and URL-encoded), an unknown room, `/media/../package.json`, `/package.json` and `/.env` all → 404.

## Phase 3 — Full cutover to the web server

- [x] **Electron's own windows load from the local server** — `loadURL('http://localhost:PORT/index.html?room=<id>&local=1')` and `.../secondWindow.html?...`, plus the Home Assistant Linker window. Same URLs, same `webShim.js`, same WebSocket protocol as a LAN display or a remote browser. `startLocalServer()` now returns a `ready` promise and the windows are not pointed at anything until it resolves, since they depend on it for their pages.
- [x] **`preload.js` deleted; no `ipcMain` anywhere.** The `register()` functions in `ipc/clueHandlers.js`, `ipc/mediaHandlers.js` and `ipc/haHandlers.js` are gone; those files now hold only the shared logic the WS router calls (`getContainers`, `resolveMediaConfig`, the HA helpers). `menu.js`'s eight direct `webContents.send()` calls go through `displayHub` instead.
- [x] **`displayHub` lost all its Electron special-casing** — the window getters, the "is this the active room?" gate, and the dual-payload media send existed only to bridge IPC to WS. Routing is now just "which room is this client in".
- [x] **New `local=1` client flag.** Ambient music/sound must play from the machine wired to the venue's speakers, not a remote operator's laptop — a gap flagged since Phase 1. Once Electron's window became "just another control client" that distinction was no longer expressible, so clients on the server PC now declare `local=1` and `displayHub.toLocalControl()` targets only them. This preserves the existing behaviour exactly; Phase 4/5 still has to decide where room audio really belongs (most likely the in-room display client).
- Dead code removed on the way: `homeAssistantClient`'s `ha-event`/`ha-trigger` renderer sends (nothing listened to them), the `get-server-origin` IPC channel (pages are served over HTTP now, so `location.origin` works), and `virtualscreen.js`'s `file://` branch.

**Verified:** the app starts with all three Electron surfaces connecting as WebSocket clients — `role: control, room: pirate-ship, local`, `role: display, ..., local`, and the control panel's `role: preview`. The window title reads "Screen Human - Pirate Ship - pirate-clues", and both windows render correctly with the "← Rooms" bar now visible in Electron too. **Driving the room from a plain browser tab updated both Electron windows live** (timer 60:00 → 50:51, clue text on the guest display and in the control panel's preview), which is the whole point of the phase: Electron has no privileged path any more.

**Not end-to-end tested:** `toLocalControl` routing (music/sound/save-clues-request) is only triggered by native menu actions, which cannot be driven from here. The `local` flag is confirmed in the connection log; the routing itself is verified by construction only.

## Phase 4 — LAN display rollout

> All [BREAK-TEST-FINDINGS.md](BREAK-TEST-FINDINGS.md) defects are fixed, and the upload endpoint's blocker is closed by the authentication below.

**Built auth first, then the LAN bind, so the two can never exist apart.**

- [x] **Shared-passphrase authentication** (`server/auth.js`), gating pages, the WebSocket **and** `POST /upload/<roomId>`. `ACCESS_TOKEN` in `.env`. A sign-in page (`login.html`) sets a long-lived `HttpOnly` cookie; the cookie carries a hash of the passphrase, not the passphrase, and is derived deterministically so a kiosk display stays signed in across a server restart.
- [x] **The dangerous combination is impossible, not merely discouraged.** `auth.assertSafeToBind()` refuses to listen on any non-loopback host without a token, with an error that says how to fix it. Binding the LAN unauthenticated would expose room control *and* a remote file-write.
- [x] **Server binds the LAN interface** — `LOCAL_SERVER_HOST` (default `127.0.0.1`; set `0.0.0.0` to serve the LAN).
- [x] **Requests from the server PC are trusted by default**, so the Electron windows need no passphrase and Phase 3 behaviour is unchanged. `REQUIRE_AUTH_ON_LOOPBACK=true` turns that off.
- [x] **Kiosk-friendly sign-in for display PCs** — a display has no keyboard, so `?token=<passphrase>` on any URL authenticates it once, sets the cookie, then **redirects to strip the token from the address** so it stops travelling in links and logs.
- [x] **On-site PCs point at their room's display URL** — the Rooms page now shows each room's `Display PC URL` with a Copy button, built from `location.origin` so opening the admin page from the LAN yields the LAN address rather than `localhost`.

**Verified end to end** (bound to `0.0.0.0`, tested from this machine's real LAN address so requests were genuinely non-loopback):

| | Result |
|---|---|
| LAN bind with no token | **Refused to start**, nothing listening, actionable error |
| `GET /rooms.html` from LAN, no cookie | 302 → `/login.html?next=%2Frooms.html` |
| `POST /upload/...` from LAN, no cookie | **401** — the blocker that gated this phase |
| `/login.html` unauthenticated | 200 (must stay reachable) |
| Wrong passphrase | back to login with an error, `next` preserved |
| Correct passphrase | cookie set, redirected to the intended page |
| `next=//evil.com` | ignored, falls back to `/rooms.html` (no open redirect) |
| Kiosk `?token=` | 302 with cookie, token stripped from the URL; follow-up 200 |
| WS from LAN: no cookie / wrong token | **closed 4401**, clients redirect to sign-in |
| WS from LAN: cookie / valid `?token=` | allowed |
| WS from loopback | allowed (trusted) |

**Deliberate limitations, recorded rather than hidden:**
- **One shared passphrase for everything** — the plan's stated minimum. There is no per-role or per-user credential: anyone who can open a display can also open a control page. Per-role tokens are the obvious next step if the venue ever wants display PCs to be less trusted than operators.
- **Plain HTTP.** The passphrase and cookie cross the LAN in clear text. Acceptable on a private wired network; **not** acceptable over the internet, which is exactly why Phase 5 is a tailnet rather than port-forwarding.
- **Trusting loopback** means anyone with a session on the server PC has full control without the passphrase. That is the venue's own machine, and it is what keeps the Electron windows working untouched.

## Phase 5 — Tailscale remote access

- [x] **Server binds its tailnet interface — no code was needed.** `LOCAL_SERVER_HOST=0.0.0.0` already binds *every* interface, so a tailnet address is covered the moment Tailscale is up; the same is true of MediaMTX's WebRTC listener. Remote operators therefore hit the server exactly like a LAN client, which was the requirement.
- [ ] **Confirm over a real tailnet.** Blocked on Flo: Tailscale is installed on the dev Mac but its daemon is not running, and signing in is an account action. Decided 2026-09-10 to use the **Personal** (free) plan for now and migrate when the venue server PC exists — noting Tailscale's Personal plan is documented as non-commercial, so a paid tier applies once this is live in the venue.
- [ ] **Verify: no internet does not affect on-site operation.** Strong evidence gathered, final test outstanding:
  - **Zero external resource loads** in any served page. The only external URLs in the tree are comments inside vendored WebRTC code; fonts are served locally from `styles/fonts/`.
  - **The Electron app holds only loopback connections** — every socket is `127.0.0.1`.
  - **MediaMTX talks only to the LAN** — the nine cameras on `192.168.178.x` plus local viewers. Nothing outside private address space.
  - What remains is the physical test: pull the site's internet uplink mid-game and confirm nothing changes. Deliberately not done from here, since it would cut the dev machine's connectivity.
- [x] **Verify: a remote session cannot disturb an in-room display or the server's own output.** Structurally true — a remote operator is an ordinary WebSocket control client, there is no screen mirroring anywhere, and no display is ever in a remote session's data path. Tested rather than assumed, and **the test found a real hole**, now fixed:
  - Any authenticated control client could drive **any** room by setting `room` on the message envelope. A client connected to `pirate-ship` took ten minutes off `gold-heist`'s clock mid-play.
  - The override exists for the Rooms admin page, which legitimately administers rooms it is not connected to. It should never have extended to live game state.
  - `ROOM_LOCKED_CHANNELS` now pins the channels that change what players are experiencing — `timer-command`, `clue-state`, `save-clues`, `to-second-window`, `to-main-window`, `save-volumes` — plus `camera-ptz`, which physically steers a camera in someone else's room. Administrative and read-only channels keep the override.
  - **Verified from a non-loopback address:** own-room control still works, cross-room timer and clue injection are refused and logged, and the admin page's cross-room channels still function.

---

## Critical files

- `main.js`, `menu.js`, `preload.js` — current singleton/IPC structure being generalized.
- `automation/homeAssistantClient.js` — reconnect fix.
- `clues_section/clues.js`, `clues_section/popup.js` — the one media-URL edit in Phase 1.
- `path.js`, `fileManager.js` — data-folder resolution, referenced by the new `/media/*` route.
- New (created across Phases 0-1): `fileHelpers.js`, `ipc/clueHandlers.js`, `ipc/mediaHandlers.js`, `ipc/haHandlers.js`, `server/localServer.js`, `server/displayHub.js`, `webShim.js`.
- New (Phase 2): `server/room.js` (the `Room` class), `server/roomRegistry.js` (room discovery/creation/migration + the active room), `rooms.html` (admin surface). `fileManager.js` and `thumbnailLoader.js` became thin forwarders to the active room and are retired along with the IPC path in Phase 3.

---

## Progress Log

<!-- Append new entries below this line. Do not edit or remove prior entries. -->

### 2026-08-25 — Claude Code session
**Done:** All of Phase 0. Fixed `clues.js:35` implicit global; removed dead branch in `main.js`'s `get-containers`; added `fileHelpers.js` (`ensureInDataFolder`, `pickAndImportFile`) and refactored all 4 duplicate copy-into-data-folder call sites in `menu.js`/`main.js` to use it; split `main.js` into `ipc/clueHandlers.js`, `ipc/mediaHandlers.js`, `ipc/haHandlers.js` (main.js now 283 lines, was 601); fixed `automation/homeAssistantClient.js`'s reconnect logic (indefinite retry with capped exponential backoff instead of giving up after 10 attempts) and an intentional-disconnect-triggers-a-reconnect bug found while re-testing. Verified by running the app (`npm start`) before and after each change — both windows render correctly, no regressions, and the new reconnect log format (`Attempting to reconnect in 5s... (attempt 1)`) confirmed the fix is live.
**Next:** Phase 1 — local HTTP + WebSocket server. Start with `server/localServer.js` (static file serving for `index.html`/`secondWindow.html`/assets + the WS upgrade on the same `http.Server`), then the WS envelope, then `webShim.js`. See the Phase 1 checklist above for the full breakdown.
**Notes:** This machine has no `node`/`npm` on PATH within the automation shell even though Node is installed at `C:\Program Files\nodejs\` — prepend `$env:PATH = "C:\Program Files\nodejs\;" + $env:PATH` (PowerShell) before running `npm`/`node` commands in a fresh shell session, or call the .exe by full path. Also: `npm install` on this project trips npm 11's new `allowScripts` gate for `electron`/`sharp`/`lzma-native`/`electron-winstaller`'s install scripts — run `npm approve-scripts <pkg>` for each (or `npm approve-scripts --allow-scripts-pending` to review all), then `npm rebuild <pkgs>` to actually execute them (a second plain `npm install` reports "up to date" and does *not* run them). Without this, `node_modules/electron/dist/electron.exe` never gets downloaded and the app can't launch. Separately (unrelated to Phase 0, worth knowing): running the app under this automation's remote/virtualized display surfaced GPU-compositor white-screen crashes; fixed with `app.disableHardwareAcceleration()` in `main.js` — that fix predates this session's Phase 0 work and is already in `main.js`, not something to redo.

### 2026-08-25 — Claude Code session (repo cleanup)
**Done:** Discovered the repo actually already existed and was connected to `https://github.com/WebTZ-dev/ScreenGod.git` (a `.git` at the `ScreenHumanUpgrades` root, one level above where this file lives) — committed Phase 0 there and pushed. Found the remote's default branch `main` only had a placeholder README while all real content was on `master` instead; merged `master` into `main` (`--allow-unrelated-histories`, clean merge, no conflicts) and pushed, so `main` is now the branch with everything. Then, per request: flattened the redundant double-nested project folder (`my-electron-app-main/my-electron-app-main/` → `ScreenGod/` at the repo root, matching the actual product/repo name) and deleted `my-electron-app-Third-Window/` entirely (it was only ever kept around as the source the Home Assistant integration was originally merged from into main — everything useful from it already lives in `ScreenGod/`). Verified the app still launches correctly from the new path before committing (path resolution is all dynamic via `app.getAppPath()`, nothing hardcoded). Committed and pushed both changes to `main`.
**Next:** Phase 1 (see above) — nothing about the reorg changes that plan; all file paths referenced elsewhere in this doc were already written relative to the project root, so they're still accurate. Old `master` branch (local and remote) still exists with the pre-reorg history if it's ever needed, but isn't the working branch anymore.
**Notes:** If you're a fresh clone/session: the project root is `ScreenGod/` — `cd` there before running `npm install`/`npm start`, not into some `my-electron-app-main` subfolder (that no longer exists).

### 2026-08-26 — Claude Code session
**Done:** All of Phase 1. Added `server/localServer.js` (HTTP static file server + WebSocket upgrade on the same `http.Server`, bound explicitly to `127.0.0.1`) and `server/displayHub.js` (the cross-transport control/display client registry that turned out to be necessary — not just `webShim.js` as originally scoped — to make an event sent by either transport reach clients on both). Added `webShim.js`, loaded first in `index.html`/`secondWindow.html`, which no-ops inside Electron and otherwise rebuilds `window.clueAPI`/`electronAPI`/`mediaAPI` over WebSocket. Made small additive exports to the Phase-0 `ipc/*` modules (`getContainers`, `getPossibleStates`, `getHaEntities`, `getHaAreas`, `resolveMediaConfig`) so the WS router reuses the exact same logic instead of duplicating it. Rewired `ipc/mediaHandlers.js`'s cross-window sends and `menu.js`'s wallpaper/video-selected sends through `displayHub` instead of touching `getSecondWindow()?.webContents.send(...)` directly. One renderer edit: `clues.js`/`popup.js` now build image clue URLs via `window.mediaUrl()` instead of a hardcoded `file://` prefix. Caught and fixed a real gap during review: the HTTP server would have bound to all interfaces by default (Node's `http.Server.listen(port, cb)` with no host) despite Phase 1's "localhost only, no auth" requirement — fixed by binding to `"127.0.0.1"` explicitly.
**Verified end-to-end** using the Browser tool: opened `index.html` and `secondWindow.html` as two separate plain browser tabs (not Electron windows), sent a clue and ran the timer from the control tab, confirmed both updated live on the display tab. Also confirmed the *Electron* `secondWindow` received the same browser-tab-originated events (via screenshot) — proving the `displayHub` bridge works, since Electron- and WS-originated events both flow through the identical `toDisplay()`/`toControl()` calls.
**Next:** Phase 2 — Room abstraction & multi-room data (see checklist above). Before starting, decide the `data/rooms/<id>/` layout concretely and how `global.haLinks` becomes per-room (`ipc/haHandlers.js`'s `setupHAEventListeners` and `main.js`'s HA `'event'` handler both currently assume one flat list).
**Notes:** `dialog:openImage` (native "Browse Image" file picker) is NOT implemented over the WS transport - calling it from a browser tab logs a warning and returns `null` (popup.js's `if (path)` check just no-ops, no crash). This needs a real solution before browser/remote clients are expected to add image clues - likely an HTML `<input type="file">` upload flow in Phase 2/3, not a native dialog. Also: `music-selected`/`sound-selected` deliberately still only reach the Electron control panel (unchanged, IPC-only) - those play through whichever machine's control panel is open, and broadcasting them to remote WS control clients would mean a remote operator's laptop tries to play the venue's ambient audio through its own speakers, which is very likely not what's wanted. Left as a known, deliberate gap - revisit when Phase 5 (remote access) defines what remote operators should actually hear, if anything. The recurring "mainWindow closes itself for no code-related reason" environment quirk (documented in earlier chat history, not in this file) showed up again during Phase 1 testing - confirmed once more that it's environmental, not caused by this change (the app's own shutdown path, including the new `localServer.stop()`, ran cleanly every time).

### 2026-08-26 — Claude Code session (fresh macOS clone + smoke test)
**Done:** No plan work — cloned the repo onto a new machine (macOS, Apple Silicon) and verified the app still runs there, specifically on a machine with **no second display**. Confirmed the no-second-display fallback in `main.js` behaves as written: `secondDisplay` is `undefined`, so `secondWindowOptions` takes the else branch and `secondWindow` becomes an ordinary framed 800x600 window on the primary display instead of frameless/fullscreen/alwaysOnTop. Both windows are created; the app launches, the control panel renders correctly (timer, Start/Stop, clue entry, media tabs, menu strip), and `[localServer] Listening on http://localhost:4173` comes up. Drove the full Phase 1 stack from two browser tabs (`index.html` control + `secondWindow.html` display): custom clue send and timer start/tick both propagate control -> server -> display live. Also confirmed the Phase 0 HA reconnect fix live — with no Home Assistant on this network it backs off to the 60s cap and keeps retrying past attempt 10 instead of giving up.
**Next:** Unchanged — Phase 2 (Room abstraction & multi-room data). Nothing found here alters that plan.
**Notes for future sessions on macOS:**
- The Windows npm notes in the 2026-08-25 entry do **not** apply here. This machine has node v22.23.2 / **npm 10**, and npm 10 has no `approve-scripts` gate (that was npm 11) — a plain `npm install` is enough. `electron` 34.5.8 unpacks as `node_modules/electron/dist/Electron.app`, and `sharp` + `ws` both load natively on arm64 with no rebuild.
- **`desktopCapturer` fails on macOS**: startup logs two `UnhandledPromiseRejectionWarning: Failed to get sources` from the `setDisplayMediaRequestHandler` in `main.js`. macOS gates `desktopCapturer.getSources()` behind the Screen Recording privacy permission, which a plain `electron .` run does not hold — so the virtual-screen preview is dead on macOS until that permission is granted to the Electron binary. The same feature over the web transport fails as `NotAllowedError: Permission denied`. The rejection is currently **unhandled** (no `.catch()`), which is worth fixing regardless of platform — it is noise on Windows and a hard failure here.
- `isDev` is `!app.isPackaged`, so `electron .` **always** takes the dev branch where `mainWindow` fills the whole work area. On a single-screen machine that completely buries the 800x600 `secondWindow` behind it — the window exists and works, it just cannot be seen without packaging the app or moving the main window. Worth knowing before concluding the second window "didn't open".
- `mainWindow.on("closed", () => app.quit())` (`main.js:286`) means closing the control window quits the entire app, including the local server — by design, but it makes the app exit look mysterious in logs (the shutdown trace points at `homeAssistantClient.disconnect()` from `before-quit`, which is a symptom, not the cause).

### 2026-08-27 — Claude Code session (Phase 2)
**Done:** All four Phase 2 checklist items — see the ticked Phase 2 section above for the detail and the six verification steps. In short: added `server/room.js` and `server/roomRegistry.js`, made `displayHub` room-scoped, moved `global.haLinks` onto the Room, taught `localServer`/`webShim` to route by room, moved media URLs to `/media/<roomId>/...`, and built `rooms.html` as the admin surface. Verified two rooms running concurrent, fully isolated games (independent timers and clues, neither leaking to the other), per-room files on disk, and the room-anchored path-traversal guards.
**Next:** Phase 3 — Electron's own windows switch from `loadFile()`+IPC to `loadURL('http://localhost:PORT/...?room=<id>')`+`webShim.js`, then `preload.js`/`ipcMain` retire in favour of the WS router. Phase 2 was deliberately built so this is now a deletion job rather than a rewrite: `fileManager.js`, `thumbnailLoader.js` and the whole `ipc/` folder exist only to serve the Electron IPC path, and every one of their code paths already has a working WS equivalent that addresses rooms explicitly.
**Notes:**
- **The `mainWindow`/`secondWindow` singletons were deliberately left in place**, even though the original Phase 2 wording lumped them in with `dataFolderPath`. They stay bound to one "active room" until Phase 3. `displayHub` gates every send on `room.id === activeRoom.id` so a background room's clue can never reach the local Electron display — that check is what makes leaving them safe, and it must not be dropped when Phase 3 rewires the windows.
- `fileManager.js` is now a compatibility shim forwarding to the active room, not a data layer. New code that knows its room should call the Room's own methods (`room.readClues()`, `room.loadConfig()`, ...) instead. Same for `thumbnailLoader.getOrCreateThumbnail(path, room)`.
- `menu.js` resolves the active room's folder **per call** (`getDataFolderPath()` is now a local function, no longer imported from `path.js`). It previously cached the folder once at menu construction; caching it now would silently write one room's imported media into another room's folder after a room switch.
- `path.js`'s `getDataFolderPath()` still returns the **data root**, not a room folder — it is the parent of `data/rooms/`. Don't confuse it with `menu.js`'s same-named local helper.
- Room ids are path segments (`data/rooms/<id>/` and `/media/<id>/...`), so they are validated against `/^[a-z0-9][a-z0-9_-]*$/` in `server/room.js`. Room names are free text and slugified into ids; the display name is stored as `roomName` in the room's own config so it travels with the folder.
- Migration only runs when `data/rooms/` does not exist yet, and copies every entry at the data root (skipping `rooms` itself). It never overwrites an existing destination file, so re-running it cannot clobber room data. On a real install with large media this first launch will copy those files — expected, given the fully-isolated decision.
- Still **no authentication** and still bound to `127.0.0.1` — unchanged from Phase 1, and still required before Phase 4 ships.
- Testing note for future sessions: when driving the app from browser tabs, a display read issued immediately after a control click in the same `browser_batch` can run *before* the WS round-trip lands, and the Start button's intro-video phase delays the timer by several seconds. Both look exactly like "the event never arrived". Re-read after a beat before concluding anything is broken.

### 2026-08-27 — Claude Code session (Phase 2 admin-page follow-up)
**Done:** Added the per-room timer bar to `rooms.html` and a "← Rooms" back button to the control page — see the Phase 2 section above for the full detail. Extended the `timer-update` payload with `totalSeconds`/`isRunning` and made `toggleTimer()` redraw so pause/resume is actually reported; `Room` now keeps a live `timerState` (not persisted — it is game state, and a restarted server has no running games) recorded from both transports. Verified all four bar states against a real running room: running, **overtime** (bar full + striped spill past the track, `+04:15 OVERTIME`), paused, and idle, plus the `control disconnected` warning after closing the control tab mid-game.
**Next:** Still Phase 3 — unchanged by this work.
**Notes:**
- The admin page polls `list-rooms` once a second and updates **only** the meta line and the bar in place; it does a full rebuild only when the set of room ids changes. Rebuilding whole cards every second would reset the clue-file dropdown while an operator was choosing from it.
- The overflow segment is visually capped at 25% of the track so a long overtime cannot blow out the card layout; the number next to it is always exact.
- Testing gotcha worth knowing: **the green Start button cannot be driven from a browser tab in this environment.** `startGame()` waits for the intro video's `video-ended`, and the pane blocks autoplay, so the timer never starts and it looks like a routing bug. Drive `#playPause` (and `addMinute`/`removeMinute` to reach an overtime state quickly) instead — same code path the bar consumes. This is a test-environment limitation, not an app bug; the video path works in Electron.

### 2026-08-27 — Claude Code session (server-owned room state)
**Done:** Fixed a real bug found in testing — opening a control page for an active room reset it — by moving live room state out of the control clients and onto the server, per Flo's instruction that "the state of the room, time and current shown clues... should all live in the server". Added `server/roomTimer.js` (sole owner of every room's clock) and `room.gameState` (clue on display, selected box, ids shown so far). `control_section/timer.js` became a view that renders `update-timer` and sends `timer-command`; `clues_section/clues.js` sends the whole selection as `clue-state` and adopts pushed state via `applyClueState()`. State is pushed to any client the moment it connects, and to the Electron windows on `did-finish-load`. See the Phase 2 section above for the detail and what was verified.
**Next:** Phase 3 — unchanged, and now materially easier: the renderers no longer own game state, so switching Electron's windows to `loadURL(...)` is closer to a pure transport swap.
**Notes:**
- **The client-authored `timer-update` and `send-clue` channels are deliberately gone**, not deprecated. Any client still sending them is asserting its own idea of a running game's state, which is exactly the bug. If something breaks with a silent "unknown event channel" warning, that is the cause.
- `displayHub.toRoom()` (control + display) exists specifically for the clock: control pages now *render* the timer rather than driving it, so they must receive it like any display.
- `clue-state` carries both `clue` (what the display renders — may be the translated copy) and `controlClue` (the untranslated object control pages branch on). Collapsing those two into one field will subtly break translated clues.
- `applyClueState()` must never send. The send path is `sendCurrentClue()` only. Wiring the adopt path back into a send is how you get two control pages ping-ponging state at each other.
- Timer state is intentionally **not persisted**: it is live game state, and a restarted server has no running games. `localServer.stop()` clears any running intervals so a stray one cannot keep the process alive.
- Still to consider for a later phase: two operators can still both hit Start; the server applies whatever arrives last. That is correct-by-construction now (one owner, last write wins) but there is no operator-presence indicator — worth revisiting when Phase 5 defines what remote operators see of each other.

### 2026-08-27 — Claude Code session (display preview)
**Done:** Replaced the control panel's screen-capture "virtual screen" with a live, scaled, muted copy of the room's actual display page, added a `preview` client role so previews don't count as real guest screens, and deleted the screen-capture path entirely. See the Phase 2 section above for detail and verification.
**Next:** Phase 3 unchanged. Note that Phase 4 (LAN displays) is now the natural next practical step for the venue — see the hardware note below.
**Notes:**
- **Hardware direction confirmed with Flo:** the three room PCs currently drive their guest screens through HDMI-over-Ethernet extenders. The extenders come OUT of the system in Phase 4 — each room PC sits by its screen on a short HDMI cable and runs Chrome in kiosk mode on `http://<server-lan-ip>:PORT/secondWindow.html?room=<id>`. Centralising the HDMI on the server PC was considered and **rejected**: it would make the server's own video output the in-room display, recreating exactly the disruption risk that ruled out RDP/VNC in the first place, and display enumeration (`screen.getAllDisplays()` ids/order) is not stable across reboots or a projector power-cycle, so room-to-screen mapping is *more* reliable as a URL than as a GPU output index. No new hardware is needed - the PCs already exist.
- The preview is a real client of the room, so it is subject to everything a display is. If a future change makes displays do something with side effects, check it is safe for a preview to do it too.
- The preview iframe deliberately renders at a fixed 1920x1080 and scales. If the guest screens are not 16:9 this will letterbox rather than distort; change `LOGICAL_WIDTH`/`LOGICAL_HEIGHT` in `virtualscreen.js` if a venue screen differs.
- `main.js` no longer imports `desktopCapturer` or `session`. If screen capture is ever wanted again (it should not be), note it cannot serve a display on another machine.

### 2026-08-27 — Claude Code session (active-room configuration)
**Done:** Made the active room configurable and persistent — `ACTIVE_ROOM` in `.env` (documented in `.env.example`) overrides a remembered choice in `data/active-room.json`, which `set-active-room` now writes. See the Phase 2 section above for the precedence order and what was verified.
**Next:** Phase 3 unchanged.
**Notes:**
- This came out of a real confusion worth recording: the local Electron window appeared to have a dead timer while a browser control page was running fine. Nothing was broken — the Electron windows are bound to the ACTIVE room, and every game had been started against a different room. If this is reported again, check `[rooms] ... (active: X)` in the startup log against the `?room=` of the page being compared, before looking for a bug.
- **Known rough edge, deliberately not patched:** switching the active room at runtime re-points the Electron windows at the new room's event stream *without reloading them*, so their clue board still shows the previous room's clues while the timer follows the new one. Reloading the Electron window fixes it (the `did-finish-load` push sends correct state). Not worth a hack now — it disappears in Phase 3 when the Electron windows become ordinary `loadURL(...?room=<id>)` clients and the whole "active room" concept goes away.
- `data/active-room.json` is per-installation state at the data root. Do not move it into a room folder, and do not commit it.

### 2026-08-27 — Claude Code session (active-room switch actually applies)
**Done:** Fixed the follow-up Flo reported: clicking "Make active" updated the admin page but left the running Electron app on the old room. Added `roomRegistry.onActiveRoomChange()`; `main.js` subscribes, re-applies the window title (it names the room) and reloads both local windows. Confirmation dialog for "Make active" added in the same pass — see the Phase 2 section.
**Next:** Phase 3 unchanged.
**Notes:**
- I had earlier written this off as a Phase 3 problem needing a manual reload. That was wrong in a way worth remembering: the failure is not just a stale clue board. If the newly-activated room is idle, **no event is ever emitted**, so nothing corrects the renderer and the window stays on the old room forever. "It'll catch up on the next event" is not true for an idle room.
- The reload is the whole fix precisely because every load-time fetch (`get-clues`, `load-config`, `get-data-folder-path`) resolves against the active room. If Phase 3 makes the Electron windows ordinary `loadURL(...?room=<id>)` clients, this listener should switch from reloading to re-navigating them to the new room's URL, and the "active room" concept can retire.
- A browser page keeps whatever room it resolved at connect time; it is not affected by an active-room switch. That is correct - `?room=<id>` pages are explicitly bound. Only the Electron windows follow the active room.

### 2026-08-27 — Claude Code session (admin page fails visibly when the app is down)
**Done:** Flo reported that "Make active" no longer changed the local app. The switch logic was fine - **the Electron app had self-closed again**, so there was nothing running to re-point, and the admin page gave no indication. The remembered choice had in fact been written: restarting brought the app up on the room he had clicked. Fixed the silence: `rooms.html` now shows a persistent "Not connected to ScreenGod" banner with a reload button, `invoke()` rejects immediately on a closed socket instead of queueing forever, the connect promise rejects on error/close rather than never settling, and every handler is wrapped in a `guard()` that reports failures instead of dying as an unhandled rejection. Verified both states: connected (banner hidden, two room cards) and app stopped (banner shown, "Make active" reports the reason).
**Next:** Phase 3 unchanged.
**Notes:**
- **The self-closing app has now caused a real diagnostic wild goose chase.** It has happened on every macOS run of this session and previously on Windows. Symptoms are confusing precisely because the browser pages keep rendering their last state - only actions fail. Before debugging anything that "stopped working", check the app is actually running (`pgrep -f node_modules/electron`, or look for the banner now).
- The page previously hung rather than failed: `ready` was a promise that only ever resolved on `open`, so with the server down every button silently did nothing. Any future page speaking this WS protocol should reject on close/error the same way.
- `invoke()` treats CONNECTING as acceptable (messages queue behind `ready`) but CLOSING/CLOSED as an immediate failure.

### 2026-08-27 — Claude Code session (in-page dialog replaces confirm/prompt)
**Done:** Flo reported "Make active" always answering "Active room unchanged". Cause: the confirmation used `window.confirm()`, which is **suppressed in some embedded browser contexts and returns false immediately**, so the action silently never ran. Replaced it (and the `prompt()` used for New clue file) with an in-page `<dialog>` - `ask({title, paragraphs, okLabel, input})` returning a promise. Verified end to end by clicking the real buttons: Cancel leaves the active room untouched; Confirm switches it, persists it, and the running Electron app re-points (its preview client moved `pirate-ship` 1 → 0, `default` 0 → 1) with `[rooms] Active room is now "default" - reloading local windows` in the log.
**Next:** Phase 3 unchanged.
**Notes:**
- **My own testing caused this miss and the lesson generalises:** the first version was "verified" by stubbing `window.confirm` to return true/false, which tested the branches but never the dialog itself - the exact thing that was broken. Don't stub the browser API whose behaviour is the thing under test; drive the real control.
- Do not reintroduce `confirm()`/`prompt()`/`alert()` anywhere in the served pages. They are unreliable in embedded/kiosk contexts, which is precisely where these pages will run (Phase 4 puts display pages in kiosk browsers). Use `ask()`.
- `ask()` resolves false/null on Esc via the dialog's `close` event, so a dismissed dialog is treated as a cancel rather than hanging the promise.
- Electron's own DevTools frontend logs `Uncaught (in promise) SyntaxError: ... "HTTP/1.1 4"` when a window with DevTools open is reloaded. It comes from `devtools://devtools/bundled/...`, not from app code - ignore it.

### 2026-08-27 — Claude Code session (instrumented the self-closing app)
**Done:** Added `lifecycleLogger.js` and wired it into `main.js` to diagnose the recurring unattended self-close, which has now caused two false bug reports. It appends to **`data/lifecycle.log`** (gitignored) as well as stdout, because the app has died unattended and overnight when nobody was watching the terminal. Captures: app start (pid/electron/platform), `before-quit`/`will-quit`/`quit` with exit code, `window-all-closed`, `child-process-gone` and `render-process-gone` (with reason + exitCode), per-window `close`/`closed`/`unresponsive`/`did-fail-load`, `powerMonitor` suspend/resume/shutdown/lock, and uncaught exceptions. Every line carries an ISO timestamp and uptime.
**Next:** Phase 3 — but first, read `data/lifecycle.log` the next time the app closes itself.
**How to read the log when it next happens:**
- **`app before-quit` FIRST, then the windows close** -> something quit the *app*: an external signal, macOS logout/restart/update, or Cmd-Q.
- **`mainWindow close` / `closed` FIRST, then `before-quit`** -> something destroyed the *window*, and our own `mainWindow.on("closed") -> app.quit()` then took the app down. That is the case worth chasing, and `render-process-gone`'s `reason` tells you which: `"crashed"` or `"oom"` is a genuine renderer crash; `"killed"` with `exitCode: 15` is a deliberate teardown.
- A `powerMonitor` line immediately before the exit points at system sleep or shutdown.
**Notes:**
- **Measured limitation, do not misread it:** Electron handles SIGTERM natively and Node's `process.on("SIGTERM")` handlers do NOT reliably fire - a test `kill` produced `app before-quit` with no "process signal received" line at all. The absence of a signal line is therefore NOT evidence that no signal was sent; use the event ORDER above instead. This is recorded in a comment in `lifecycleLogger.js` too.
- Verified working by killing the app and reading back the full teardown chain (`before-quit` -> window closes -> GPU/Utility/renderer gone with `reason: "killed", exitCode: 15` -> `app quit {exitCode: 0}`).
- The `close` stack is intentionally captured: if our own JS ever calls `win.close()`, it will show in that stack. A native-originated close shows only the emit frame, which itself rules JS out.
- `lifecycleLogger.js` is diagnostic scaffolding. Remove it (and its `main.js` wiring) once the cause is found - it is not meant to ship.
- The log only ever appends. If it is still in place months from now, cap or rotate it.

### 2026-08-27 — Claude Code session (break-testing)
**Done:** Committed all Phase 2 work as `9ed05a8` on branch `phase-2-multi-room`, then break-tested the running build directly over WS/HTTP. Findings written up in **BREAK-TEST-FINDINGS.md** (linked at the top of this file and from Phase 4): five open defects — two P1 (symlink escape in `/media/`, unvalidated `timer-command` corrupting a room's clock into `NaN:NaN`), one P2 (fs errors leaking absolute paths and breaking the `{success:false}` contract), two P3 (`create-clue-file ".."` making a hidden `...json`; Windows-reserved room ids like `con` accepted). Also recorded what held up, so it is not re-tested: room-id traversal, room targeting, malformed-frame handling, timer interval leaks, client-set leaks on abrupt disconnect, 2 MB payloads, and the static allowlist.
**Next:** Phase 3 — or fix the two P1s first if Phase 4 is coming up soon; they are cheap and they gate it.
**Notes:**
- Break-testing **mutates real room data**. It created junk rooms (`etc`, `con`, `script-x-script`, a 64-char id) and rewrote `default`'s config to point at a junk clue file. All cleaned up afterwards and verified (`data/rooms/` back to `default` + `pirate-ship`, `pirate-ship` untouched, working tree clean) - but use a throwaway room next time and check `data/rooms/` when finished.
- The most useful discriminator found: almost every issue is invisible on loopback and only becomes exploitable when Phase 4 binds the LAN. That is the right lens for triaging anything else found later.

### 2026-08-27 — Claude Code session (P1 fixes)
**Done:** Fixed both P1 items from BREAK-TEST-FINDINGS.md. (1) Path containment is now realpath-based (`containedRealPath()` in `server/localServer.js`), closing the symlink escape - and closing a **second, worse instance of the same bug found while fixing it**: `get-thumbnail-path` fed a client path straight to sharp with no containment, letting any readable image be copied into the room's thumbnails folder and served. (2) `timer-command` adjustments are validated in `server/roomTimer.js` - finite numbers only, no coercion, out-of-range rejected, plus a `clampClock()` backstop so a room can never hold a non-finite clock.
**Next:** Phase 3. The remaining P2/P3 findings are open and tracked in BREAK-TEST-FINDINGS.md.
**Notes:**
- **The lesson worth keeping: a lexical path check is not a containment check.** Both bugs passed `startsWith(roomFolder + sep)`. Any new code that takes a client-supplied path must go through `containedRealPath()`, not a string comparison.
- Finding the second instance came from asking "where else does a client-supplied path reach the filesystem?" rather than only fixing what the test happened to hit. Worth repeating for the P2/P3 items.
- Rejecting out-of-range timer adjustments beat clamping them: the clamped version was still finite but produced a 25-hour clock on the guest display from a single hostile message.

### 2026-08-27 — Claude Code session (media upload)
**Done:** Closed the Phase 1 gap where `dialog:openImage` returned `null` over the web transport. Added `POST /upload/<roomId>` (raw-body streaming, not multipart - the browser sends a File as the body, so a large intro video streams to disk with no parser and no whole-file-in-memory step), plus `list-media`/`delete-media` invokes. Two entry points as agreed: the **admin page** gained per-room media upload with real progress (XHR, since `fetch` reports none), a file list with sizes, and delete; the **clue-image picker** now opens a browser file picker and uploads, returning a room-relative path - the exact shape Electron's dialog returns, so `popup.js` is unchanged. The Electron native dialog is untouched and still used on the server PC.
**Next:** Phase 3. Note the new Phase 4 blocker below.
**Notes:**
- **`POST /upload/` is now a Phase 4 blocker alongside auth** and is recorded in BREAK-TEST-FINDINGS.md. Harmless on loopback; an unauthenticated remote file-write once the LAN bind lands.
- **The extension allowlist is a security control, not a convenience.** Room folders are served from `/media/` on the same origin as the control page, so an uploaded `.html`/`.js` would be stored XSS with a path to controlling every room. Do not widen it casually.
- Uploads stream to a `.part` temp file and rename on success, so an aborted upload cannot leave a half-written file that looks valid.
- Names carrying a path are **rejected**, not stripped: `path.basename()` would have silently turned `../escape.png` into `escape.png`, which is contained but surprising. Browsers send bare filenames, so a path means something is wrong.
- `delete-media` refuses to remove a file the room is using as its clue file, wallpaper, music, sound or video - that class of mistake is not recoverable from this UI.
- Duplicate handling differs by entry point on purpose: the admin page asks before replacing; the clue picker auto-renames (`clue-photo-2.png`), because an operator adding a second photo should not be stopped to rename it.
- **I reintroduced `alert()` in `webShim.js` and had to remove it** - the same mistake this file already warns about. Served pages now use `window.showRoomToast()`.

### 2026-08-27 — Claude Code session (remaining findings fixed)
**Done:** Closed the last P2 and both P3 items from BREAK-TEST-FINDINGS.md, which is now clear of open defects. (1) `safeFailure()` logs filesystem errors server-side and returns only `"<action> failed (<errno>)"` to the client, so no absolute paths escape and the `{success:false}` contract holds - applied to `create-clue-file`, `assign-clue-file`, `create-room` and `save-ha-links`. (2) Clue file names now go through the same `safeRoomFileName()` helper the upload endpoint uses, restricted to `.json`, killing the hidden `...json` case; `assign-clue-file` uses it too and confirms existence via `containedRealPath()`. (3) `isValidRoomId()` rejects Windows reserved device names with a distinct, explanatory error.
**Next:** Phase 3.
**Notes:**
- **The upload work paid for these fixes.** `safeRoomFileName()` was written for uploads; the clue-file and room-id rules are the same rules, so the P3s collapsed into reusing it rather than writing three separate validators. Worth remembering: when the same kind of check appears twice, the second one is usually a refactor, not new code.
- **`create-room` deliberately does NOT sanitise all errors.** Validation messages ("is a reserved name on Windows") are written for the operator and must reach them verbatim; only errors carrying an `errno` are filtered. Filtering everything would have made the reserved-name fix useless.
- Reserved names get their own error text on purpose - "Con" reporting the same "does not produce a usable room id" as "!!!" tells the operator nothing about why a perfectly sensible room name was refused.
- The friendly `"good"` -> `good.json` behaviour is preserved by appending the extension *before* validating, not after.
- ENAMETOOLONG can no longer occur: the name is rejected by validation before it ever reaches the filesystem, so that path is now unreachable rather than merely handled.

### 2026-08-30 — Claude Code session (Phase 3)
**Done:** Full cutover to the web server. Electron's windows (and the HA Linker) now load their pages from the local HTTP server with `?room=<id>&local=1` and talk over the same WebSocket as every other client; `preload.js` is deleted and there is no `ipcMain` left in the app. See the ticked Phase 3 section above for the detail and what was verified.
**Next:** Phase 4 — LAN display rollout. Read BREAK-TEST-FINDINGS.md first: control-role authentication and the upload endpoint's dependency on it are the blockers.
**Notes:**
- **The `local=1` flag is the one genuinely new concept**, and it exists because Phase 3 destroyed the old way of saying "only the machine in the venue". Ambient audio plays through whichever control panel is open; before this, "Electron only" meant that implicitly. Do not delete the flag without deciding where room audio belongs - that decision is still owed from Phase 1.
- `startLocalServer()` returns `{ ready, origin, ... }` now. The windows MUST wait on `ready`: they load their pages from that server, so creating them first would race the `listen()`.
- The `ipc/` folder no longer contains IPC. Its three files are shared logic for the WS router (`getContainers`, `resolveMediaConfig`, HA helpers) and the name is now misleading - worth folding into `server/` or a `lib/` in a later tidy, but not worth the churn mid-phase.
- `displayHub` got substantially simpler rather than more complex, which is the sign the phase was worth doing: the window getters, the active-room gate and the dual-payload media send all existed purely to bridge two transports.
- Electron's DevTools logs an "unsafe-eval" CSP warning on these pages now that they are served over HTTP. It comes from the DevTools frontend, is dev-only, and does not appear in a packaged build.
- **Everything is still bound to `127.0.0.1` with no authentication.** Phase 3 changed the transport, not the exposure.

### 2026-08-30 — Claude Code session (Phase 4)
**Done:** Phase 4 — shared-passphrase authentication, the LAN bind, and kiosk display URLs. Built **auth first, then the bind**, so the two never existed apart. See the ticked Phase 4 section above for the full verification table.
**Next:** Phase 5 — Tailscale remote access. The two verifications it names (pulling the server's internet does not affect on-site operation; a remote control session cannot disturb an in-room display) are the point of the whole architecture, so do them properly rather than assuming.
**Notes:**
- **`auth.assertSafeToBind()` is the most important thing in this phase.** It makes "LAN-exposed with no password" a state the app cannot enter, rather than a mistake to avoid. Any future host/binding option must keep going through it.
- The session cookie holds a **hash** of the passphrase, derived deterministically. Deliberate: a random server-side session id would be cleared on restart, and a kiosk display in a locked room must not need re-authenticating when the venue PC reboots. The trade-off is that the cookie is as good as the passphrase - which is already true of any shared-secret scheme.
- **`?token=` redirects to strip itself** once the cookie is set. Without that, the passphrase would live forever in the kiosk's address bar, browser history and any screenshot of it.
- Trusting loopback is what keeps the Electron windows working with no token plumbing. It also means anyone with a session on the server PC has full control - acceptable for a machine the venue physically controls, and switchable via `REQUIRE_AUTH_ON_LOOPBACK`.
- **Everything is still plain HTTP.** Fine on a private wired LAN; the reason Phase 5 must be a tailnet and not a port forward.
- One shared passphrase covers display and control alike. If the venue ever wants display PCs to be less trusted than operators, per-role tokens are the next step - the plumbing (roles are already declared at connect time) is in place.
- Testing note: bind `0.0.0.0` and hit the machine's own LAN address (`ipconfig getifaddr en0`) - `remoteAddress` is then genuinely non-loopback, so the auth path is really exercised. Testing via `localhost` silently takes the trusted path and proves nothing.

### 2026-08-30 — Claude Code session (room audio moved to the display client)
**Done:** Resolved the audio question that had been open since Phase 1 and deliberately preserved through Phase 3. **Flo's decision: room audio belongs to the display client** - the machine in the room wired to the TV and speakers (a Raspberry Pi in the venue setup), not the operator's control panel.

Ambient music and sound effects now play on the display, following the pattern **video already used**: the control panel sends `audio-control` (`toggle-play`/`play`/`pause`/`reset`/`toggle-mute`/`set-volume`) and holds no `Audio` objects at all. `control_section/secondWindow.js` owns the playback, loads the room's audio from its media config, and echoes `audio-state` back so the control panel's play/mute buttons show the room's real state instead of guessing - which matters as soon as two operators watch the same room. `menu.js` now routes `music-selected`/`sound-selected` to the display for playback and to control clients only for the file-name label.

**Verified:** moving the control panel's volume slider set the display's `audioMusic.volume` to 0.25; mute toggles alternate correctly (🔈/🔇) and match the display's real state; music loops; the control panel has no `Audio` objects left.

**Notes:**
- **A real bug found by verifying rather than assuming:** the control panel's embedded preview is also a display page, so it received `audio-control` too - it un-muted itself on a mute toggle and echoed `audio-state {muted:false}`, overwriting the real room's state on every control panel. A preview is a mirror: it now never reports state, and is re-muted after every command whatever the command said. Anything added to the display page from here on must ask "what does the preview copy of this do?".
- `displayHub.sendMediaToLocalControl`/`toLocalControl` still exist but are now used only for `save-clues-request` (the native Save menu item, which lives on the server PC). The `local=1` flag introduced in Phase 3 is no longer carrying the audio decision - it is worth keeping, but its original justification is gone.
- Autoplay: the display starts audio only on an explicit command, so browser autoplay policy is not in the way. On a kiosk Pi, launch Chromium with `--autoplay-policy=no-user-gesture-required` anyway, because the intro **video** does autoplay.

### 2026-09-09/10 — Claude Code sessions (camera integration meets multi-room; first real deployment)

Work happened on `integrate/multi-room-camera`, which is `main`'s camera work with all of Phases 2-4 merged into it. **The rest of the multi-room work belongs on that branch, not `multi-room-web-cutover`** - see MERGE_PLAN_MULTIROOM_CAMERA.md.

**The deployment was confirmed with Flo, and it reversed an assumption the camera work was built on.** One server PC holds every room's data; each room has a thin control PC; **all three rooms are played at the same time, routinely**. The camera service had been written for one console per room, streaming only the "active" room's four cameras - which would have left two of three control PCs watching a dead wall mid-game.

**Done:**
- **MediaMTX streams every room's cameras**, not the active room's. Path names became room-scoped (`cam-<roomId>-<id>-sub`): ids are only unique *within* a room, and the camera plan's own examples are "entrance"/"exit-door", so two rooms' cameras would have collided on one path with one silently overwriting the other.
- **Camera streams reach the network** - `CAMERA_STREAM_LAN` binds WebRTC to all interfaces while the Control API and RTSP listener stay on loopback. Exposure **requires** a password, enforced inside `writeConfig()` so a network-bound config cannot reach disk without one. The renderer rebuilds WHEP URLs against the host it loaded the app from, so the same payload works locally, on the LAN and (later) over Tailscale.
- **Camera walls are room-scoped** - `getCameraStatus()` filters by room. Ingest covers every room; a control page only ever shows its own.
- **`cameras.json` and friends are protected** - room bookkeeping was listed as media, assignable as a clue file, and deletable. Deleting it would have silently un-defined a room's cameras.
- **Last-frame retention** - a dropped stream holds its last frame instead of going black, visibly dimmed with an age counter.
- **The console reconnects itself** when the server returns, reloading rather than resuming so clue lists and media config are certainly current.
- **A second copy refuses to start** instead of running serverless - and, more importantly, no longer kills the running copy's MediaMTX.
- **`scripts/camera-soak.js`** committed, because the C7 harness never was.

**Measured (30 min, 9 cameras, 4 clients, real hardware):** ~295 KiB/s ingest, MediaMTX 9.6% CPU avg / ~70 MB, Electron 8.2% / ~195 MB, **zero camera dropouts across 120 samples**. Memory flat between halves; the sampler's least-squares slope over-reads GC churn and should not be trusted over short runs.

**Notes:**
- **Two diagnoses I got wrong, both from not checking before concluding.** I called duplicate WebRTC sessions a leak - they were Flo's three room PCs connecting for the first time, visible immediately in the client addresses. And I first captured the frozen frame at failure time, which yields nothing: the track has ended and `videoWidth` is 0. Capture while live.
- **The instrumentation caused a bug.** `lifecycleLogger`'s `uncaughtException` handler overrode Node's default of exiting, keeping broken processes alive. An observer must not change what it observes.
- **The tiles going offline were never a camera fault.** Zero RTSP source drops in every run; the cameras encode H.264 with B-frames, which WebRTC cannot carry, so MediaMTX kills the session and the client reconnects. **The fix is a camera setting - H.264 Baseline profile on both sub and main streams - and it is with Flo.** 8 of 9 cameras affected, 40 closures observed. If drops continue after Baseline, something else is at fault and it needs looking at again rather than assuming.

**Open, in rough priority:**
1. Set the cameras to Baseline and confirm the drops stop (Flo; I measure after).
2. Identify `192.168.178.90` - same hardware make as the room PCs, holds an access token, streams pirate-ship.
3. A shift-length soak on the venue PC. 30 minutes cannot separate a plateau from a slow leak, and nothing has been measured on Windows.
4. Replace the guest-TV HDMI extenders with LAN display clients. Confirmed as passive Cat5e/6 point-to-point boxes - not addressable - but **the cable run itself is reusable as an ordinary ethernet drop**. Note the display client is now also the room's audio source.
5. Phase 5 (Tailscale). Its two verifications are the point of the whole architecture and deserve real testing.
6. The leaderboard merge, still gated on whether `localServer.js`, `roomTimer.js` and `clues.js` are stable.

### 2026-09-10 — Claude Code session (first remote operator over Tailscale)

**Done:**
- [x] **First real remote session.** Flo joined a second PC to the `thrillzone.co.nz` tailnet and reached the console from another network. Clues, timer, preview and control all worked — and so did **camera video**, which was the part flagged as uncertain in Phase 5 (WebRTC has to negotiate a media path via ICE, and a tailnet interface is not an ordinary LAN one). It negotiated fine. That risk is now closed by observation, not by argument.
- [x] **Clue edits were unsaveable from any browser — fixed.** The only trigger for a save was the Electron **File → Save** menu item ([menu.js:155](menu.js:155)), which routes through `displayHub.toLocalControl()` — a channel that by design reaches only clients flagged `local=1` on the server PC. A remote operator could add and delete clues all session and never write a byte to disk, with no error to say so. The menu handler's body is now extracted to `saveEverything()` in `clues_section/clues.js` and bound to three triggers: the native menu (unchanged), a new **Save clues** button under "New Section", and Ctrl/Cmd+S in the page. Nothing about the transport changed.

**Verified:** a WebSocket client connected over the tailnet address as a plain `role=control` client — no `local=1` — sent `save-clues` and the server replied `Clues saved successfully!` with the write landing in `data/rooms/pirate-ship/pirate-clues.json`. So the server was always capable of this; the renderer simply had no way to ask. 23/23 tests pass.

**Notes:**
- **This was predicted in writing and not acted on.** Phase 3 recorded "**Not end-to-end tested:** `toLocalControl` routing (music/sound/save-clues-request) is only triggered by native menu actions, which cannot be driven from here… verified by construction only" (line ~153), and Phase 4 noted the same channel was now carrying `save-clues-request` alone. The gap was documented twice and still shipped, because "verified by construction" was allowed to stand in for a test. The remaining `toLocalControl` user is **music/sound playback**, which is still verified by construction only — and that one is correct by design (audio must come from the machine wired to the speakers), so it should stay local. The lesson is narrower than "test more": an untested path that a *remote* client depends on is a defect waiting; one that a remote client must be excluded from is a feature. Sort `toLocalControl`'s callers by that question, not by coverage.
- A save is still all-or-nothing over the whole clue board, and two operators editing at once will overwrite each other silently — acceptable while one person edits at a time, worth revisiting if remote and local editing become simultaneous.

**Open, in rough priority:** unchanged from the previous entry, except Phase 5's camera-over-tailnet question, now answered. The internet-uplink-pull verification is still outstanding.

### 2026-09-10 (later) — clue files were never bound for most rooms

**Done:**
- [x] **Every room now has a clue file, bound server-side.** Flo reported that media uploaded remotely persisted but clues did not, and that no clue JSON existed anywhere. It didn't: `lastOpenedFile` was only ever written by the native **File → Open** menu item, so of four rooms only `pirate-ship` had one. `Room.saveClues()` read `lastOpenedFile`, found nothing, logged, and returned. New `Room.ensureCluesFile()` creates `clues.json` and records it in the room's config, and `roomRegistry.loadRoomFromDisk()`/`createRoom()` call it — so binding happens at discovery, not at first save, and every client that connects afterwards reads and writes the same file. An existing binding is never overwritten (`pirate-ship` keeps `pirate-clues.json`), and a bound-but-missing file is re-created rather than failing the write.
- [x] **Stopped acknowledging writes that never happened.** The `save-clues` handler replied `"Clues saved successfully!"` unconditionally while `saveClues()` swallowed its own errors, so the board flashed green over discarded work — the reason this went unnoticed. `saveClues()` now throws, the handler replies `{ok, message, fileName}`, and the page flashes **red** with a toast on failure. `.flash-red` added to `styles/global.css`.

**Verified:** on restart the three unbound rooms logged `No clue file was set - created and bound clues.json` and all four configs now point at a file that exists. Over the tailnet, a remote `role=control` client saved a clue section to `gold-heist-in-the-gold-rush` (previously unbound), the server replied `{"ok":true,...,"fileName":"clues.json"}`, and **a separate, fresh connection read the same content back** via `get-clues` — the round trip a reload depends on. 23/23 tests pass.

**Notes:**
- **Two independent bugs stacked into silent data loss**, and only the second one made it invisible. A missing binding is recoverable if you're told; a false success is not. The general rule this earns: a handler must never report an outcome it did not observe — `saveClues()` returning `undefined` on both success and failure made the lie easy to write.
- **Same root cause as this morning's fix, one layer down.** Both were state that only the Electron native menu could establish, on a system where the menu is now the exception rather than the norm. Worth auditing the remaining menu items on that basis: anything the menu is the *only* way to set is broken for every non-Electron client. `menu.js`'s Open, Media (Wallpaper/etc.) and translation items are the candidates.
- Uploaded media survived because the upload endpoint writes files directly and derives its path from the room folder — it never depended on config state. That asymmetry is why the failure looked selective.

### 2026-09-10 (later still) — audit: what else only the native menu can do

Prompted by the clue-file bug having the same shape as the morning's save bug. Every `menu.js` item was checked for whether a non-Electron client has any route to the same state. **Method:** for each item, find what it writes, then grep for a WS channel or in-page control that writes the same thing.

| Menu item | What it establishes | Route for a browser? |
| --- | --- | --- |
| New File | `lastOpenedFile` (+ creates file) | **Yes** — `create-clue-file`, wired in `rooms.html:765` |
| Open | `lastOpenedFile` | **Yes** — `assign-clue-file`, wired in `rooms.html:747` |
| Save | writes the clue file | **Yes** — fixed earlier today |
| Cameras → Camera Settings | opens a modal | **Yes** — `#camera-settings-open` in `index.html` |
| Documents → Training / Reset | opens a modal | **Yes** — `#open-documents` in `index.html` |
| Help | a dialog | n/a |
| **Media → Wallpaper** | `config.wallpaper` | **No** |
| **Media → Music** | `config.music` | **No** |
| **Media → Sound** | `config.sound` | **No** |
| **Media → Video** | `config.video` | **No** |
| **Language → Select translation** | *nothing persisted* | **No** |
| **History** | opens `history.txt` in the OS file handler | **No** |
| **Automations → Select HA Links File** | `config.haLinksFile` | **No** |
| Automations → Edit HA Links | opens `haAutomiser.html` | **Reachable but unlinked** |

**Findings, in priority order:**

1. **Media assignment is the clue-file bug again.** A browser can *upload* wallpaper/music/sound/video (admin page, `rooms.html:555`) but cannot *assign* which uploaded file a room actually uses — `control_section/media.js` only switches tabs, and `#file-label-music|sound|video` is a read-only label. Files land in the room folder and nothing points at them. Same asymmetry that made the clue loss look selective: the upload path never depended on config, the assignment path is menu-only. **This is what Flo hits next**, since remote media upload already works.
2. **A loaded translation is never persisted, for anyone.** `Language → Select translation` reads the file and sends it with `displayHub.toControl("translation-loaded", …)`. No config key is written — grep finds no `translationFile` anywhere. So the translation is in renderer memory only and is gone on reload, **on the local PC as much as a remote one**. This is a live defect, not just a remote gap.
3. **`config.haLinksFile` is menu-only**, and while `haAutomiser.html` is served over HTTP, **no page links to it** — a remote operator can only reach the HA linker by hand-typing the URL with `?room=<id>`.
4. **`History` has no remote equivalent.** It `shell.openPath`s `history.txt` on the server PC's desktop. The in-page `#game-history` panel is *different data* — a live log of this game's GM actions, not the per-game `Start | End | Time` lines that `saveDateTimes()` appends. A remote operator cannot see past games at all.

**Note:** the remaining `toLocalControl` callers — music/sound playback, and the Camera Settings / Documents menu items — are all correct as they stand. Audio must come from the machine wired to the speakers, and the modal items deliberately pop only on the console whose menu was used, because both screens have their own in-page button. Being unreachable remotely is a bug for state and a feature for these.

### 2026-09-10 (later still) — game history and translations move to the server

Flo, after running hints from three PCs: clue *state* syncs flawlessly, but the game history does not, and translations should reach remotes and survive a reload.

**Done:**
- [x] **Game history is room state now.** It was a per-page DOM list in `control_section/history.js` — three consoles on one room each kept their own, and none of them saw the others'. `room.gameHistory` holds it, capped at 200; `history-record` and `history-clear` are new event channels (both in `ROOM_LOCKED_CHANNELS` — they describe a live game), and every change broadcasts `history-updated` to every control in the room. A control gets the log on connect, alongside the clock and the clue board. The renderer keeps its delegated listeners — they have the DOM context to classify a click — but now *reports* the event and *renders whatever comes back*, including its own, so there is one drawing path and no way for consoles to drift.
- [x] **The clock stamp comes from the server.** `recordHistory()` stamps with `timerPayload().timeString` rather than reading `#timer` in the renderer, so all three consoles show the same time against the same event.
- [x] **Translations persist and propagate.** `Language → Select translation` wrote nothing anywhere — it pushed parsed contents at the control pages and the choice lived in renderer memory, so it vanished on reload (**on the venue PC too**) and a console connecting later never heard about it. `config.translationFile` now records it, `room.activeTranslation()` reads it back, the menu persists before broadcasting, and a connecting control is sent the translation the same way it is sent the clue state. A configured-but-missing file warns and yields null rather than blocking the room.

**Verified over the tailnet, with three real WebSocket consoles on one room:** console B rendered entries recorded by A without asking; a third console joining mid-game received both entries on connect; Clear on A emptied B. Separately, with `translationFile` set in config, a freshly connecting control received `translation-loaded` with the file's contents. Test fixtures removed afterwards. 23/23 tests pass.

**Notes:**
- **Async recording broke a subtle piece of the old design and would have double-logged.** Remove Hint de-duplicates by snapshotting the entry count before the click and logging only if nothing else did. With the list now filled by a server broadcast, that count no longer changes during the click, so the guard was always true. It counts what *this page reported* (`state.sent`), incremented synchronously, instead. Worth remembering when moving any other renderer state to the server: **a synchronous read that a handler depends on becomes a lie the moment the value round-trips.**
- **Clue *edits* still do not propagate** — `save-clues` replies only to the sender, so another console shows the old board until it reloads. Unlike the history, this one is not a pure win to broadcast: a console with unsaved edits of its own would have them overwritten. Needs a decision (broadcast-and-clobber, or a "clues changed, reload?" prompt) before it is built.
- Remote *selection* of a translation is still menu-only — audit item 2 is half closed. Propagation and persistence are fixed; a picker on the control page is not built.

### 2026-09-10 (end of day) — clue-change prompt, and media URLs were broken by "#"

**Done:**
- [x] **Clue edits now announce themselves, and ask.** A successful `save-clues` broadcasts `clues-changed` (a notice carrying only the file name) to every control in the room **except the saver**, via the new `displayHub.toControlExcept()`. Receiving consoles show an in-page bar — *"Clues were changed on another console"* — with **Reload clues** and **Keep mine**. Deliberately a prompt, not a push of the new board: a console holding unsaved edits of its own must not have them overwritten by someone else's save, and mid-game an unexpected board redraw is worse than a slightly stale one. An in-page bar rather than `confirm()`, for the reason recorded in Phase 4: native dialogs are suppressed in embedded/kiosk contexts and a swallowed `confirm()` returns false silently.
- [x] **Media URLs are percent-encoded per segment.** Flo's intro video failed to load. It was not the upload or the file — `Video set to: …` is in the log and the file is on disk. The URL was built as `/media/<roomId>/<relativePath>` with no encoding, and the filename (a YouTube rip) contains `#`: **the browser cuts the URL at the first `#` and never sends the rest**, so the request was for a file that does not exist. New `server/mediaUrl.js` is the single builder; `displayHub`'s three media senders, `absoluteToMediaUrl`, the upload response and `load-config` all route through it, and `window.mediaUrl` in `webShim.js` encodes the same way for clue images.

**Verified:** the encoded URL fetches the real video — **HTTP 200, 1,717,859 bytes** — where the unencoded one fails outright. With two consoles on one room, a save on A produced `clues-saved` on A and `clues-changed {fileName}` on B, and **A did not receive the notice**. 23/23 tests pass.

**Notes:**
- **The bug was in the URL, not in any of the places it looked like it was.** The upload worked, the config write worked, the broadcast worked; only the string was wrong, and the failure surfaced as a video error three layers away. Worth remembering that `#`, `?` and `%` in a filename are not cosmetic — the browser acts on them before the server ever sees the request.
- The same class of bug was already fixed once, locally, in the upload response (`encodeURIComponent(targetName)`) without the other five builders being checked. **A one-site fix for a shape of bug is a reason to grep for the shape.**
- Filenames like this one also arrive with mojibake (`ð` where an emoji was) from whatever wrote them. Encoding makes them *work*; it does not make them readable. Not worth solving, but it will look odd in the file label.

### 2026-09-10 (end of day) — tablets, and an installable console

Flo tested the console on a tablet: it works but the sizing is wrong, and asked for a PWA. Also reported no prompt appearing when clues change.

**The missing prompt was not a bug.** Verified in a real browser against a live save from a second console: the bar is created, rendered and on-screen (384x70 at a tablet viewport). It fires on **save**, not on edit, and only reaches controls **of the same room** — so adding a clue without pressing Save, or watching a console pointed at a different room, shows nothing. Worth knowing before chasing it again.

**Done:**
- [x] **Tablet layout.** `global.css` pinned the page to `height: 100vh; overflow: hidden; min-width: 750px` — on a portrait tablet that is three problems at once: each panel gets half of ~768px so the custom-clue textarea collapses to a few characters wide, nothing scrolls, and anything under 750px overflows sideways unreachably. Below **1024px** the two panels stack and the page scrolls; the camera wall keeps a definite `clamp(260px, 42dvh, 420px)` so the clue board stays within one short scroll. Below **600px** the console's own two columns stack as well. `dvh` throughout, because `vh` counts a mobile browser's collapsing address bar and leaves a strip of console permanently underneath it. A separate `@media (pointer: coarse)` block gives 44px touch targets — keyed off the pointer, so a touchscreen console gets it at any size and a narrow desktop window does not.
- [x] **`.console-top` is auto-height on tablet, with columns unstretched.** On the desktop layout its definite height is what lands the media strip and Remove Hint on the same bottom edge; at tablet width the command column's own content is taller than the row, and Remove Hint was clipped. The player display takes `aspect-ratio: 16 / 9` instead — which is what the guest screen actually is.
- [x] **Installable console.** `manifest.webmanifest`, a service worker, and icons generated with sharp (192/512/maskable-512/apple-touch). The worker **caches nothing** deliberately: the console is useless without the server — clues, clock and cameras all arrive over the WebSocket — so an offline shell would look alive and control nothing, and a cached `clues.js` would serve yesterday's code on the one machine nobody thinks to hard-refresh. It exists only because installability requires a registered worker with a fetch handler.
- [x] **The install assets are outside the auth gate.** A browser fetches the manifest with credentials omitted *by spec*, and the icons out of band, so behind the gate they 302'd to the login page and no install option ever appeared. `manifest.webmanifest`, `sw.js` and `/assets/icons/` join `login.html` as public; each says no more than login.html already does.

**Verified:** at 768x1024 there is no horizontal overflow (`scrollWidth` 753), the page scrolls vertically, and Remove Hint is no longer clipped. All six install assets return 200 with correct content types **fetched with no cookie**, while `/index.html` still 302s to login. 23/23 tests pass.

**Open — the PWA is only half available today:**
- **iPadOS works now.** "Add to Home Screen" plus the `apple-mobile-web-app-*` meta tags gives a full-screen app with no Safari chrome, over plain HTTP. It does not use the service worker at all.
- **Android/Chrome will not offer "Install" over `http://100.x`.** Service workers require a secure context, so `webShim.js` registers the worker only when `isSecureContext` — a deliberate no-op on the tailnet IP rather than a console error. The fix would be to serve the console over the tailnet's HTTPS name (`https://<machine>.<tailnet>.ts.net`), for which Tailscale issues a real certificate: enable MagicDNS and HTTPS Certificates in the admin console, then `tailscale serve` in front of `:4173`.

  **Decision (Flo, 2026-09-10): not doing this. The venue uses iOS tablets, and the extra setup is not worth it.** The code needs no change if that ever shifts — the worker registration is already gated on `isSecureContext`, so pointing the console at an HTTPS name is the whole job. Revisit only if an Android tablet appears, or if the "not secure" warning starts bothering someone.

### 2026-09-10 (later) — media assignment from a browser (music and video)

Closes the first and largest item from the menu audit, for the two slots Flo asked for. Wallpaper and sound are deliberately untouched — same shape of work, not requested.

**Done:**
- [x] **`list-room-media` and `assign-room-media`.** A browser could already *upload* into a room folder — that path never depended on the menu — but `config.music` / `config.video` were writable only by the Media menu's native file dialog, so a remote operator could put a file on the server and had no way to tell the room to use it. `list-room-media` returns the room's files of that kind plus what is currently selected; `assign-room-media` writes the config and makes the same pair of sends the menu does (`sendMediaToDisplay` so the guest screen plays it, `sendMediaToControl` so every console's label follows). `assign-room-media` is in `ROOM_LOCKED_CHANNELS` — it changes what players see and hear.
- [x] **A picker per slot in the console.** A dropdown of the room's files plus an upload button, on its own full-width line in the media row. Upload and assign are one gesture: the file goes up, the list refreshes, and the newly uploaded file is selected using **the name the server reports back**, since it may have been renamed to avoid clobbering an existing one. The picker follows the *room*, not the click — `syncMediaPicker()` is driven by the same `music-selected` / `video-selected` broadcast the menu produces, so a change made on another console or from the venue PC's menu is reflected here.
- [x] **`existingRoomFileName()`, separate from `safeRoomFileName()`.** See below.
- [x] **`getFileName()` now decodes.** Media URLs became percent-encoded earlier today, so every file-name label was one step away from reading `my%20intro.mp4`.

**Verified:** over the tailnet, `list-room-media` returned the room's videos and refused an unknown kind, a traversal, a wrong extension and a missing file. A control client's assign wrote `config.video` on disk **and the display client received `video-selected`** with a correctly encoded URL. In a real browser, driving the dropdown as a click does moved the selection between both files and back, ending on the long-named one. 23/23 tests pass. The room's own configuration was restored to what it was before testing.

**Notes:**
- **The picker offered a file the assign then refused, and the cause was reusing a validator across a boundary it was not written for.** `safeRoomFileName()` is an *upload* validator: its 120-character cap and Windows-reserved-stem rule exist to stop a client writing a file that is awkward or unusable later. Applied to a file already on disk they protect nothing and simply lock the operator out of it — the room's own intro video, a YouTube rip with a 140-character name, was listed and then rejected. `existingRoomFileName()` keeps what actually matters for a selection (no directory part, right kind, never a system file, and containment re-checked with `containedRealPath`) and drops what only makes sense at creation time. **Reaching for the nearest existing validator is how a create-time rule becomes a read-time bug.**
- Note the same cap still applies to uploads, by design: uploading a file with a name that long is refused. Worth knowing before someone drags one onto the new upload button and reads the refusal as a bug in the picker.

## Phase 6 — two tiers of access, and an approval queue

Flo, after the media pickers landed: *"we probably want to protect it all a little bit more, currently it all can be changed from wherever and whenever as long as your logged in."* Asked for a password-protected admin area on the Rooms page whose password is never saved, raised Google sign-in as an option, and specified that **clue changes and deletions should need admin approval** rather than being refused.

**Decision: local admin password, not Google.** Google OAuth needs an HTTPS redirect URI — the setup Flo declined a few messages earlier — and it needs the internet *at login time*, so a WAN outage would lock the venue out of its own rooms mid-shift, which is precisely what Phase 5's uplink test exists to prevent. A local password has neither problem. Google stays available later if HTTPS is ever turned on for another reason, and the local password would remain as the offline fallback regardless.

**Done:**
- [x] **A second secret with the opposite property to the first.** `ACCESS_TOKEN` says "you may operate a room" and its cookie is deliberately long-lived, so a kiosk display survives a reboot with no keyboard. That is exactly the wrong property for changing what a room *is*, so `ADMIN_PASSWORD` is never stored anywhere: elevation lives in a `Map` in `server/auth.js` keyed to the WebSocket, and ends on reload, on tab close, on server restart, or after **15 minutes** idle. **Loopback does not grant admin** — being sat at the venue PC is not the same as being an admin, unlike `ACCESS_TOKEN` where it is.
- [x] **Refuse, or propose — chosen per action.** `ADMIN_ONLY_CHANNELS` are refused outright (create/activate a room, create or assign a clue file, camera configuration, HA links): there is no sensible half-measure for creating a room. `PROPOSAL_CHANNELS` — **saving a clue board, and every deletion** — are neither refused nor applied: the request is written to the room's `pending/` folder and an admin approves or rejects it on the Rooms page. A Game Master who spots a typo mid-shift keeps their work; it just does not become the room's reality unreviewed.
- [x] **Enforced in the dispatcher, not in handlers.** One check before dispatch, so a channel added later cannot quietly miss it, and a handler never has to know whether it is allowed to run yet. Approving a proposal runs `applyPendingChange()`, which performs the same operation the direct path does — the two cannot drift.
- [x] **Admin area on the Rooms page.** Locked/unlocked state, a count of what is waiting even while locked, room and queue stats (a place for the stats Flo mentioned wanting later), and each proposal shown with its room, size (`1 section, 2 clues`), the address that proposed it and when. Approve applies it; Reject discards it behind a confirmation that says the work cannot be recovered.
- [x] **Prompt-and-retry in one place.** Every call on the Rooms page goes through an `invoke()` wrapper that turns a server-side `needsAdmin` refusal into a password prompt and one retry. Per-handler prompting would mean each new admin action had to remember to ask, and the one that forgot would just fail silently.
- [x] **A third save outcome on the console.** A pending save flashes **amber**, not green — green means "this is the room's clue file now", and a save waiting on an admin is neither success nor failure.
- [x] **Proposals persist, elevation does not.** Deliberately opposite trade-offs: a proposal is *work* and survives a restart, because losing twenty minutes of clue rewriting to a reboot would be indefensible. Elevation is a *key* and must not survive anything.

**Verified over the tailnet with two clients:** an operator was refused `create-room` and `set-active-room` with `needsAdmin`; their clue save left the live file untouched and produced a proposal; they could read the waiting *count* but not the queue. A wrong password was refused; the right one elevated; the queue showed the room, summary, size and requester; approving wrote the board to the live clue file and dropped the count to zero. In a real browser the unlock dialog uses `type=password` with `autocomplete="new-password"`, and after unlocking there was **nothing in localStorage, sessionStorage or cookies**. 23/23 tests pass.

**Notes:**
- **The password was left sitting in the DOM.** The dialog's input kept its value after closing, so the admin password stayed readable in the page for the rest of the session — undoing the entire point of never storing it. `ask()` now blanks the field before resolving. Found by checking rather than assuming: the storage check that turned up three empty stores also turned up the one place it *was* still held.
- **`assign-room-media` is deliberately operator-level**, though it does change what a room is. It was built two messages earlier specifically so a remote operator could set a room's intro video without help, and quietly moving it behind the admin password would have undone that. Worth revisiting if it turns out people change intro videos more often than expected.
- **With no `ADMIN_PASSWORD` set the app behaves exactly as before**, and the admin area says so in words rather than showing a lock that is not locked. The protection is opt-in; an install that never sets it is not silently pretending to be secure.

**Open:**
- Stats in the admin area are two numbers (rooms, waiting). Flo mentioned wanting more "down the line" — game counts and times are already in each room's `history.txt`, so that is where they would come from.
- There is no per-person identity — one shared operator passphrase — so a proposal records the *address* that made it, not a name. If "who changed this" ever needs a real answer, that needs per-user accounts, which is a much bigger change.
- Deleting through the approval queue has had less real use than the clue path; the media-delete case is verified, camera and document deletion by construction.

### 2026-09-10 (later) — gated, but not queued

Flo, on the media pickers: *"something like the video i would like to have gated, but maybe instead of waiting for admin approval it can ask for an admin password to immediately approve it."*

This turns out to be a third policy, and the right one for most things. The queue exists so a second pair of eyes sees *authored content* before players do. "Play this video tonight" is not that: it is small, immediate, and easily judged on the spot, so making someone wait for review is friction with no benefit.

**Done:**
- [x] **`assign-room-media` moved into `ADMIN_ONLY_CHANNELS`.** Refused by the server, then turned into a prompt by the client — the pattern the Rooms page already used, now on the console too.
- [x] **The console can elevate.** `webShim.js` grew an in-page `<dialog>` password prompt (built in JS so every console page has it, including ones added later) and its `invoke()` now turns a `needsAdmin` reply into a prompt and one retry. Not `window.prompt()`: native dialogs are suppressed in embedded and kiosk contexts, and a suppressed prompt returns null — indistinguishable from Cancel, so the action would silently never happen.
- [x] **"Apply now (admin)" after a queued save.** Without it, an admin editing clues at a console proposes to themselves and then has to walk to the Rooms page. The button asks for the password and **approves that specific proposal** rather than re-saving — re-saving would apply the same board twice and leave the original sitting in the queue.
- [x] **Cancel and wrong-password are told apart.** `invoke()` returns `adminPrompt: "cancelled" | "wrong-password"` so the caller can word its own message; previously the caller's generic failure text simply overwrote webShim's.

**Verified in a real browser:** the prompt appears in the console with `type=password` and `autocomplete="new-password"`; cancelling reverts the picker and changes nothing; a wrong password says so and changes nothing; the correct password applies the change **immediately**; a second change in the same session is not prompted again (still elevated). Separately, proposing a clue board and then approving it from the console wrote it to the live file and left **zero** entries in the queue. 23/23 tests pass.

**Notes:**
- **Three tiers now, and the distinction is about review, not risk.** Refuse-and-prompt is for decisions one competent person makes on the spot. Propose-and-queue is for work that should be *looked at* — a rewritten clue board, anything deleted. Ungated is for running a game. When adding a channel, the question is "would someone want to see this before players do?", not "how dangerous is it?".
- `assign-room-media` therefore moved out of the "deliberately operator-level" exception recorded an hour ago. That call was made to avoid undoing a feature Flo had just asked for; the prompt-and-retry path resolves the tension — it is gated *and* still usable from a remote console without anyone's help.

### 2026-09-10 (later) — elevation was quietly bypassing the queue

Flo: *"I have now been able to add and delete hints from a second window and this has gone over to all without showing this as approval in the admin page?"*

**Reproduced exactly.** Unlocking admin to change a room's intro video elevated that *connection* for 15 minutes, and elevation was connection-wide — so every clue save on that connection for the next quarter of an hour went straight to the live file, reached every console, and never appeared in the queue. Nothing leaked and no gate was broken, but the approval queue had quietly stopped being a record of anything.

**The fix is one word in the dispatcher:** proposal channels now trigger on `auth.adminEnabled()` rather than `needsApproval`, so **every content change is proposed, including one made by an already-unlocked admin**. Approval can be instant — one click on the bar the console shows, or on the Rooms page — but it is always a separate, deliberate act. The queue is therefore a complete record of what changed and who approved it, which is the only thing that makes it worth having.

Supporting changes: the console's "Apply now (admin)" checks `admin-status` first and skips the password prompt when already unlocked (asking again would be theatre, and the change is still recorded either way); the Rooms page's delete now reports *queued* rather than claiming a deletion that has not happened.

**Verified:** replaying the exact failing sequence — unlock admin, then save clues on the same connection — now yields `pending: true`, one entry in the queue, and an empty live file until approval. Approving applies it and empties the queue. 23/23 tests pass.

**Notes:**
- **The bug was in the seam between two correct mechanisms.** Elevation-as-a-session and proposals-as-a-record are each defensible; combined without thinking about the overlap, the first silently disabled the second. Worth remembering that "am I allowed to?" and "should this be recorded?" are different questions, and answering the first does not answer the second.
- **It was invisible, which is what made it bad.** The operator saw a normal green save. Had the console shown "admin unlocked" anywhere, this would have been obvious rather than reported as a mystery a day later. The bar after a queued save is now the only feedback path for content changes, so there is no longer a silent variant.

### 2026-09-10 (later) — showing an admin what they are approving

Flo: *"I added a picture and i had to appriove it which is good. however i could not see the picture, it just said which room etc."*

Fair. `Gold Heist: Clue board - 2 sections, 4 clues` describes the *size* of a change, not the change. Approving something you cannot see is a rubber stamp.

**Done:**
- [x] **A Review panel per proposal, showing the clues themselves** — text as text, image clues as pictures. New admin-only `get-pending` returns the full payload; `list-pending` still returns summaries only, because a clue board is a whole document and that list is polled.
- [x] **It is a diff, not a preview.** `get-pending` returns the board the proposal would *replace* alongside it, and each clue is marked `added` / `changed` / `removed` against what is live. Clues the proposal drops are shown struck through — **what would disappear is the half a plain preview hides**, and it is the half worth reviewing. Sections get the same treatment, including whole sections added or removed.
- [x] **Thumbnails, resolved server-side.** One of Flo's clue images is **11.8 MB at 6000px**, rendered into a ~170px box. `get-pending` runs each image through the existing `getOrCreateThumbnail` pipeline and returns a map of path → thumbnail URL, in the one call rather than a round trip per image; the original is used only as a fallback if thumbnailing fails. Measured: **11.8 MB → 1 KB and 4.1 MB → 19 KB.**
- [x] **Badges carry a word, not just a colour** — an approver should not have to learn a colour code, and roughly one man in twelve cannot rely on red/green.

**Verified in a real browser** against a seeded board and a realistic edit (one text clue reworded, one image added, one clue deleted, one whole section added): the panel showed `CHANGED`, the unchanged image, `ADDED` with its picture, `REMOVED` struck through, and `NEW SECTION` — with both images served as thumbnails. 23/23 tests pass; test data restored.

**Notes:**
- **The panel closed itself every few seconds.** `renderPending()` runs on the page's 1s tick (every fifth), and rebuilding the list threw away whatever the admin had open — so a panel could not be read. It now compares a signature of the queue (`id:requestedAt` per entry) and rebuilds only when the queue has actually changed. **A poll that redraws is a poll that interrupts**; anything with expandable state on this page needs the same treatment.

### Credentials (2026-09-10)

Flo set both secrets to memorable values for now: the operator passphrase and the admin password. They live only in `.env`, which is gitignored. Two things follow that are easy to be caught by:
- **Changing `ACCESS_TOKEN` invalidates every existing session cookie**, because the cookie carries `sha256("screengod:" + token)`. Every already-signed-in device - the room PCs, the tablet, the remote console - has to authenticate once with the new passphrase. That is the mechanism working, not a fault.
- These are chosen for memorability, on a server reachable over a tailnet. Worth revisiting before the venue goes live, particularly the operator passphrase, which is the one thing between the network and live control of the rooms.

## Phase 7 — Command centre

Flo, with a sketch: *"The console that is loaded on a different place is only one screen, but sometimes it needs to be able to see multiple rooms... a command centre where i can see the feed of all 3 rooms with cameras at the top, and time screen at the bottom. when a room camera feed gets clicked i want it to go to that screen to give a hint... While a specific room is opened it be nice to still have the other cameras open small somewhere."*

**Done:**
- [x] **`command.html`** — one column per room: a **2x2 camera grid** at the top and that room's **guest display** underneath, with its clock and running/idle state on the header line. Four camera slots always, a grey block standing in for one that is not there, exactly as sketched: a room with three cameras should read as three of four rather than silently reflowing into a different shape.
- [x] **Focus mode embeds the REAL console.** Clicking a camera opens `index.html?room=<id>` in an iframe, with a strip of the **other rooms' cameras** beside it, still live, each clickable to switch focus. Re-implementing the console here would have meant a second console to keep in step with the first; embedding it means every hint, control and preview is the one that already works.
- [x] **`control_section/cameraStream.js`** — the WHEP reader, reconnect backoff, first-frame timeout, stall watchdog and last-frame retention, extracted out of `cameras.js` so both pages share one copy. That behaviour took real measurement to get right, and two copies would have meant fixing the next camera bug twice. `cameras.js` keeps everything that is the console's camera *wall* specifically - grid, PTZ, zoom, expanded view.
- [x] **One WebSocket, not one per room.** Room-scoped reads carry an explicit `room`, which the server already honours for everything that is not a live-game channel; clocks come from polling `list-rooms`, which carries each room's timer. Rebuilding tiles on a tick would restart every reader on the page, so a poll repaints numbers only.

**Verified in a real browser:** four rooms rendered with 16 slots (9 cameras, 7 grey), four guest displays live. Focus mode loaded the right console (`/index.html?room=gold-heist-in-the-gold-rush`), titled it, and showed the other three rooms in the strip. **Four round trips between grid and focus gave a stream count of `6, 9, 6, 9, 6, 9, 6, 9`** - no drift, so no reader is leaked per switch. 23/23 tests pass.

**Notes:**
- **The cameras were unreachable while this was built** - this Mac is on `192.168.178.26` but every camera times out or refuses, so the tiles show Offline. The streams, tiles, reconnect backoff and teardown are all verifiably correct; what could NOT be checked is a picture actually appearing. Worth a look on the venue LAN before trusting it.
- **Three layout bugs, all the same shape: a box with no definite height.** `display: flex/grid` beat the `hidden` attribute so both views drew at once; stacked room panels had their rows squeezed to share a fixed grid height and their contents overlapped; and `max-height` left the display's height indefinite so `aspect-ratio` derived a 4x2px box from a child that is absolutely positioned and contributes no size. **`aspect-ratio` needs a definite length on one axis, and an auto grid row inside a definite-height container is not auto at all.**
- Bandwidth is the open question. Twelve sub-streams at once was ~295 KiB/s on the LAN in the Phase 5 soak; over a tailnet to a laptop that is the thing most likely to make this unusable, and it has not been measured. If it bites, the first lever is showing one camera per room in the grid and all four only in focus.

### 2026-09-12 — choosing which rooms the command centre shows

Flo: *"how can i select which rooms i want in the command centre? as this will always be different so i want it to adjust to the screen size and the amount of rooms are being used."*

**Done:**
- [x] **A "Rooms shown" picker**, with each room's camera count beside it so an operator knows what they are switching on, plus **All** and **Running only** shortcuts. Turning a room off tears down its readers immediately - an unwatched room should cost nothing, and on a tailnet that is the difference between watchable and not.
- [x] **The selection is per DEVICE, in localStorage.** Two operators covering from different places want different rooms up, and one person's view preference is not the server's business. Reads and writes are guarded and the page works with nothing stored; ids for rooms that no longer exist are dropped on load rather than holding a slot forever.
- [x] **The default is rooms that have cameras.** The leftover `default` room from the pre-multi-room migration has none, and starting with it selected would mean every operator's first action is turning something off.
- [x] **The layout derives from both variables at once.** `repeat(auto-fit, minmax(min(100%, 340px), 1fr))` rather than a column count this file knows: two rooms on a laptop get half each, four on a wide monitor get a quarter each, and the same four on a tablet fall to two rows - with no media query being told how many rooms there are. The old `grid-auto-flow: column` breakpoint is gone.
- [x] **The running count covers every room, not just the shown ones** - "3 running" while you are watching two is exactly what an operator needs to notice.

**Verified in a real browser:** a fresh device defaulted to the three camera-equipped rooms and persisted that; unchecking Jackpot took the stream count 9 → 6, the columns 3×520px → 2×785px, and survived a reload; one room selected gave the cameras 1558×632 with the display held to 338×190. At 1440px: three columns, no overflow. At 280px: stacked, no overflow, display inside its panel.

**Notes:**
- **Two more "no definite height/width" bugs, the same family as yesterday's three.** Sizing the display from its HEIGHT (so one room on a wide screen stopped giving itself an 890px-tall display and squeezing the cameras) made the WIDTH derived - and on a 280px screen a 163px height asks for 289px of width inside a 245px panel, which overflowed. `max-width: 100%` hands the constraint back so the aspect ratio drives height from width when the cap binds. **With `aspect-ratio`, constraining one axis is never enough on its own.**
- The header now wraps; its items are fixed-width and a narrow screen has nowhere else to put them.
- Still unverified: that a camera picture actually appears. Every camera has been unreachable from this machine for two days.

### 2026-09-12 — the whole room block opens the room

Flo: *"it only goes to the room if i click on a camera feed, can it be when i click anywhere on that block?"*

Yes, and it should have been that from the start - the grey slot and the guest display are part of "that room" to anyone looking at it, and only the camera tiles being live made the target arbitrary.

**Done:**
- [x] **The click handler moved from each camera tile to the room block**, and to each block in the focus-mode strip. Moved rather than added: a tile that also handled clicks would have called `openRoom` twice for one click, since the tile's event bubbles to the block.
- [x] **A transparent catcher over the guest display.** A click inside an iframe never reaches this document, so the display would have been the one dead patch on an otherwise clickable block. Safe to swallow the click: the preview is a mirror, not a control.
- [x] Hover state on the whole block, since the whole block is now the target.

**Verified in a real browser:** clicking a camera tile, an empty grey slot, the guest display, and the room's name line each opened that room's console, and Back returned to the grid each time.

### 2026-09-12 — the intro video, and the end screen

Flo, after a real start: *"i just pressed start on 1 of the rooms, GH, it started playing the video, but the moment i went back to the command centre i could not see the video on the screen, and the timer started immediately. the timer should only start when the video is done... when the game has ended, stays on the escaped screen indefinitely, this should be reset to an empty room after 5 min like it was in the original project."*

Three faults, two of them mine from this week.

**1. A preview was starting the clock.**
`video-ended` is not a status update - the control panel starts the room's clock when it hears it, so it is a command to start the game. Every copy of the display page could send it, and a preview iframe cannot always autoplay: its `play()` rejected, it reported `video-ended`, and the clock started the instant Start was pressed with the intro still running in the room. **The command centre turned this from occasional into certain** by putting one preview per room on screen. Fixed: only the real display reports it.

This exact lesson is already in PLAN.md from the Phase 4 audio bug - *"a preview is a mirror: it now never reports state... anything added to the display page from here on must ask what the preview copy of this does"*. `video-ended` was never audited against it. **A rule written down after one bug is worth nothing until it is applied to the other cases of the same shape** - the remaining `sendToMain` calls in `secondWindow.js` are worth the same pass.

**2. A preview opened mid-video showed nothing.**
`video-control` is an event, and an event already sent reaches nobody who arrives afterwards - so a command centre opened after Start had blank guest screens. The room now records whether its intro is on screen, and a display or preview connecting mid-video is sent it, the same way the clock and clue board are already replayed. The position is not replayed (the server does not know it), so a late viewer sees the intro from the start: a mirror slightly behind, which beats a blank rectangle.

**3. The end screen never cleared.**
The reset existed - a two-minute `setTimeout` in the control panel's renderer - so it survived exactly as long as that page. Reload the console, close the tab or let the machine sleep, and the room held "ESCAPED!" until somebody noticed. It is room state, so it now lives with the clock in `server/roomTimer.js`, at the **five minutes** Flo asked for, cancelled when a new game starts or the clock is reset. `stopGame()` sends an explicit `game-ended` rather than the server inferring it from a pause.

**Verified:** a preview connecting mid-video received `video-control`; one connecting after `video-ended` did not; `game-ended` logged the five-minute schedule. **Seven new tests** in `server/roomTimer.test.js` pin the interaction that a manual check cannot reasonably hold still - that a pending reset is cancelled by `start` and by `reset`, is NOT cancelled by `pause` (stopGame pauses on its way out, which must not undo the reset it just asked for), never stacks, and is cleared by `stopAll`. 30/30 pass.

### 2026-09-12 — clearing a hint from the command centre

Flo: *"if there is a hint visible i want to have a button that can remove the hint from the screen."*

The one thing worth doing without leaving the overview: the team has read it, and leaving it up covers their screen for the rest of the game.

**Done:**
- [x] **A bar under each room, shown only when that room actually has a hint on screen**, with what it says and a Remove hint button. Hidden otherwise, so it is never a button that does nothing.
- [x] **One control socket per watched room, rather than an exception to the room lock.** `clue-state` is in `ROOM_LOCKED_CHANNELS` precisely so a console for one room cannot reach into another, and the command centre had no business being the reason that lock got a hole in it. It opens a control connection **per room it is watching** and sends each room's command down its own socket - nothing is bypassed. The second benefit is bigger than the first: the server already pushes `clue-state` to control clients, so the bar appears and disappears on its own instead of being polled. Sockets are closed with the panels they belong to.
- [x] **`shownClueIds` is preserved** when the hint is cleared - which hints a team has already had is part of the game, not part of what is on screen. Same payload the console's own Remove Hint sends.
- [x] `stopPropagation` on the button: the whole block opens the room now, and this one control inside it must not do both.

**Verified in a real browser:** with a hint pushed to Pirate Ship only, that room's bar appeared with the hint's text and the other two stayed hidden; clicking Remove hint cleared the bar, **did not open the room**, and left the page on the grid. Server-side, a display connecting afterwards was told `clue: null` while `shownClueIds` still read `[11]`.

**Notes:**
- **`frozen.freeze()` did not exist.** I wrote `command.js` against an API I assumed rather than read - the real one is `live()` / `hold()` / `clear()` / `destroy()` - and because the throw happened inside a stream's state callback it aborted `buildGrid` partway, so the hint bars and room sockets were never created at all. The symptom (a feature simply absent) pointed nowhere near the cause. **Extracting a module for reuse is exactly when its API stops being obvious, and is the moment to read it rather than recall it.** The three-way live/hold/clear choice is now the same in both pages, with the same reasoning.

### 2026-09-12 — the clock waiting for the intro is room state too

Flo, straight after the last fix: *"Now when the video has ended it doesnt start the timer. It also never goes away from the idle state."*

Stopping previews from reporting `video-ended` was right, but it removed a signal the working case had been leaning on by accident, and exposed the real fault underneath.

**The fault:** `startTimerAfterVideo` was a variable in the control panel's renderer. The console pressed Start, armed itself, and waited to hear `video-ended`. **So the clock could only start if that exact page still existed when the intro finished** - and the command centre destroys the console iframe on the way back to the overview, which is precisely what Flo did. Reloading the console between Start and the end of the video did the same thing. Before this week, the console's own preview failed to autoplay and reported `video-ended` within milliseconds, so the flag was consumed while the page was still there and nobody noticed what it depended on.

**Verified the transport first, not the guess:** a real display page dispatching `ended` did reach a control client. The message was fine; the listener was gone.

**Done:**
- [x] **`room.startTimerAfterVideo`, set by an explicit `game-started` event** from `startGame()`, sent after `resetTimer()` because a reset clears it.
- [x] **The server starts the clock** when `video-ended` arrives and the room is armed. `timer.js` no longer starts it - the console only puts the play button back to its resting face, and the running clock reaches it as an ordinary `update-timer` broadcast.
- [x] **`start` and `reset` clear the arming, `pause` does not.** An operator taking the clock in hand settles the question the intro was going to answer; a pause during the intro is not a decision about what happens when it ends.

**Verified with the exact failing sequence:** a console starts a game, the clock stays stopped through the intro, **that console closes**, the real display reports `video-ended`, and the clock starts anyway. Three more tests pin the arming semantics. 33/33 pass.

**Notes:**
- **That is the fourth thing this week that was game state living in a renderer** - the clue board, the game history, the end-screen reset, and now this. The pattern is always the same: it works while one console stays open, and fails the moment there are several, or one reloads. **Anything a room does that outlives a single click belongs on the room.** Remaining candidates worth the same look: `startTime`/`finishTime` in `clues.js` (used for the history line, so a console closed mid-game loses the start time), and `translatedClues`, which is now persisted but still read from a renderer variable.
- The old behaviour depended on a bug. Removing it was correct, but it means **a room with no display client connected will now never start its clock** - nothing reports the intro finishing. That is honest rather than accidental, and the command centre shows the room as idle, but it is worth knowing before a display PC is offline at the wrong moment.

### 2026-09-12 — a room watching its intro is not idle

Flo: *"it now does it correct, however, when the video is playing the state of that room is still on idle in the command centre."*

Literally true - the clock is not running - and exactly the wrong thing to tell an operator. A team is in that room watching their intro.

**Done:**
- [x] **Three states, not two.** `running` when the clock is going, **`intro`** while a started game waits for its video, `video` when the intro is on screen outside a game (an operator checking it plays), and `idle` only when the room really is empty. The room reports `introPlaying` and `videoPlaying` alongside its clock, so the overview is not inferring a state from a stopped timer.
- [x] **A room in its intro counts as running** in the "N running" summary, and keeps the full-strength clock and highlighted border rather than the greyed-out idle treatment. It has a team in it.
- [x] `videoPlaying` is kept distinct from `introPlaying` on purpose: the same video on screen means different things inside and outside a game.

**Verified through a full start:** `idle` → **`intro`** while the video played → `running` the moment it ended → `idle` after a reset. 33/33 tests pass.

### 2026-09-12 — "In play only" keeps a room in its intro

Flo: *"when the room has intro on i want it to be visible with the running only button in the command centre."*

The filter was still asking "is the clock ticking" while the rest of the page had moved on to "is this room in play". A room watching its intro would have vanished off the screen for the minute the video lasts and reappeared on its own moments later - the opposite of what a shortcut for "show me what needs watching" is for.

**Done:**
- [x] The filter now uses the same `roomActivity(room).inPlay` the state label and the running count use, so there is one definition of "in play" rather than three places deciding it separately.
- [x] Renamed to **"In play only"**, because that is what it does and "Running only" would now be a lie.

**Verified in a real browser** with gold-heist mid-intro: the shortcut kept exactly that room and dropped the three idle ones.

## Merging the command centre with the session/analytics work (2026-09-12)

`integrate/multi-room-camera` had moved on by **58 commits** while the command centre was built: a LonHand relay integration, the leaderboard and analytics system, and a game **session service** on "an authoritative clock". Both sides had spent a week on the same thing - where a game's lifecycle lives - and arrived from different directions.

Only `clues_section/clues.js` conflicted textually. The real work was the four places both sides had independently changed how a game starts and ends.

**1. The channel-name collision - the important one.**
I had added `game-started` and `game-stopped` WS event handlers. The session work already owned **both names** (`ipc/sessionHandlers.js`), and its handlers are spread into the table *after* mine, so mine were silently replaced. Not merely broken: sending `game-started` from a test began a real analytics session, and left three junk games in `data/sessions.json`. Two features had independently reached for the obvious name for the same moment.

**Resolved by composing, not renaming.** `withIntroLatch()` wraps the session layer's own `game-started` / `game-stopped` so the room's intro latch rides on them. The moments are identical - a game is starting, a game has stopped - so there should be one message with two consumers, not two messages to keep in step. The latch runs first and synchronously, because the session handlers are fire-and-forget promises and whether the clock waits for an intro must not depend on when one settles. Only the end-screen hold needed a channel of its own, named **`hold-end-screen`** rather than joining the `game-*` family the session layer owns.

**2. Fred's `a4b4360` and my preview guard turned out to be the same bug from two ends,** and both are needed:
- `play()` on a `<video>` with no `src` neither resolves nor rejects in Chromium, so a room with no intro never reported one finishing - and the pending promise, aborted later by Stop's video reset, fired a late "intro finished" that **restarted the clock in front of the guests**. Fred's fix reports immediately when there is no source.
- A *preview* has no source either. Without my guard, every command-centre tile would have announced each room's intro was over the moment a game started. Fred's no-src branch now goes through `reportVideoEnded()`, so the real display still reports it and previews stay silent.
- His disarm-on-Stop is kept, moved to the room: it matters **more** server-side, because the room outlives the console that pressed Stop.

**3. The end-screen reset: their timing, my clock.** The session work had deliberately moved the wait out of `stopGame()` and into `applyGameFinish()`, so the wait is time the players actually spend reading the result and cannot blank the display while the Finish dialog is open. That reasoning is better than mine and is kept exactly. What changed is only where the clock runs - the room, at five minutes, instead of a `setTimeout` that died with the page.

**4. `reset` must not clear the intro latch.** `startGame()` calls `notifyGameStarted()` *before* `resetTimer()` - the session work depends on that order - so my "a reset settles the question" rule would have disarmed the latch the same Start had set one line earlier, and no countdown would ever begin. Removed, with the test inverted to pin the reason. Cancelling a pending **end-screen** reset on `reset` is unaffected and stays.

**Verified against the merged tree:** during the intro the clock holds; the console that pressed Start is closed and the intro then ends - **the clock still starts**; after Stop a late `video-ended` does **not** restart it (Fred's case); the end screen schedules its five minutes. The server log shows both layers cooperating - `Intro finished - starting the clock` beside `[session] Clock frozen … awaiting a result`. Every page still serves, and the command centre renders panels, cameras, displays, hint bars and per-room sockets as before. **450 tests pass.** The three test sessions my probes wrote were cleared from `data/sessions.json`.

**Note:** `exceljs` is a new dependency - `npm install` is required after pulling this.

## Phase 8 — Updating the venue

Flo: *"we will have a server PC that will always run, that one is the one that connects to the individual PCs over LAN. How can we make it so that if we push an update to git that automatically pulls it? i dont want the server to update while rooms are running, so the admin side of the whole application is needed to do the last updates"* and *"for the pc that has the second screen attached, this should also be its own electron app but isnt the server, how could we update this?"*

Nothing in this phase is built yet. It is written down first because the two decisions that matter - where the update comes from, and who is allowed to apply it - are both easy to get wrong in ways that cost a live game.

### The shape: fetch always, apply never on its own

Every update splits into two operations with completely different risk, and they must stay split:

| | When | Who | Touches |
| --- | --- | --- | --- |
| **Fetch / stage** | continuously, unattended | the machine itself | a file in a staging folder. Nothing the running app reads |
| **Apply** | never automatically | an admin, gated on the room state | the exe, and a restart |

Downloading a 200 MB build mid-game is safe - it is a write into a folder nobody is reading. That means the question "is there an update?" can always be answered without anyone asking, and the only thing needing a gate is the swap. Every design below follows from keeping those two apart.

### The rule: no restart without the admin code

Flo, 2026-09-12: *"it should never do a restart without the admin code being used."*

**An update restart requires a live, elevated admin connection at the moment it happens.** Not an admin who unlocked earlier, not a decision recorded an hour ago - the code, typed, for this restart.

This is not extra caution bolted on; it is the only reading consistent with how `server/auth.js` already works. Elevation is deliberately memory-only and dies on reload, on tab close, on server restart, and after 15 minutes idle, *because* an admin authorisation is a key rather than a record. An "apply when convenient" flag that survived for hours would be exactly the long-lived admin authorisation the auth design refuses to hold.

So the arm-and-forget mode described in the first draft of this phase **is gone**. What replaces it:

- **Apply now** - the only way a restart ever happens. Requires elevation, and the gate is re-checked at the instant of applying.
- **Watch for the all-clear** - the server watches, and when every room is clear it *says so*: the Rooms card and every console show "ready to update". Nobody restarts. An admin comes back, unlocks, and applies. The waiting is automated; the decision is not.

**The one exception, and it is not an update:** the launcher restarting an app that **crashed**, and rolling back a build that fails to start three times, stay fully automatic. That is recovery - the venue is already down and nobody is being interrupted. Requiring a password to come back from a crash at 2am would make the rule the reason the venue stays dark. The distinction is whether the app was running when the restart was decided on.

### What actually needs updating (and mostly, nothing does)

`WEB_PREFERENCES` in `main.js` has **no preload**, and [main.js:165](main.js:165) points both windows at `${localServer.origin}/...` over HTTP - the same URL a browser tab uses, with `webShim.js` supplying the API over the WebSocket. The renderer is served, not installed.

So for the overwhelming majority of pushes - clue rendering, timer behaviour, the command centre, the console, the display page - **the room PCs update themselves when the server restarts and they reconnect.** `sw.js` caches nothing (Phase "tablets, and an installable console", deliberately), so a reconnect always fetches current code. Only three things are ever actually installed:

1. The **server exe** on the venue PC.
2. The **display shell exe** on each room PC (see 8b) - a window and a URL, changing maybe twice a year.
3. `node_modules`, which is inside the packaged build and therefore is just (1) and (2).

### Rejected: `git pull` on the venue PC

The venue runs the **packaged portable exe**, not a checkout, so there is no working tree to pull into. Recorded because the question was asked in exactly those terms and the answer is not obvious from the repo: `README.md` describes `npm install && npm start`, which is the *development* story only.

### Rejected: switching to NSIS so electron-updater can do this for us

This is the answer any search will give, and it would destroy the venue's data.

[path.js:13](path.js:13) resolves the data folder from `PORTABLE_EXECUTABLE_DIR` - the folder the portable exe sits in. **Every room, clue file, media file and camera definition lives beside that exe.** Under NSIS, `PORTABLE_EXECUTABLE_DIR` is unset, `app.getPath("exe")` is the install directory, and the data folder relocates *into* the directory the installer replaces on every update. electron-updater also does not support the `portable` target in the first place, so "just add electron-updater" is not on the table without that migration.

Staying portable keeps `data\` and `.env` untouched **by construction**: an update is the replacement of one file in a folder we control. If NSIS is ever wanted for other reasons, moving the data folder to a stable path and migrating the venue's existing data is a prerequisite, not a footnote.

### 8a — The server

**Where builds come from.** CI, not a dev laptop, so what the venue runs is reproducible:

```
push to `release`  ->  GitHub Actions (windows-latest)
                       npm ci && npm run build      (prebuild runs check:vendor)
                   ->  Release tagged v1.2.0, assets:
                         Screen Human-v1.2.0-portable.exe
                         SHA256SUMS
```

`vendor/mediamtx/win-x64/mediamtx.exe` is committed (55 MB, `.gitattributes` marks it binary), so CI builds from a plain checkout with no vendor fetch step - and `npm run prebuild` already refuses to build an unpatched `reader.js`, which is exactly the guard an unattended build needs. `artifactName` already embeds `version`, so **a release is a version bump plus a push to `release`**.

`release` is a deliberate promotion (`git push origin main:release`). The venue must never track a branch still being worked on.

**The venue folder.** The exe keeps a fixed name so the launcher and the data folder never move:

```
C:\ScreenGod\
  ScreenHuman.exe          <- fixed name; the launcher always runs this
  data\                    <- never touched by an update
  .env                     <- never touched
  update\
    staging\               <- downloaded and hash-verified, waiting
    previous\              <- the exe we rolled forward from
    apply.json             <- written by the app: "swap to this, then relaunch"
```

**The launcher owns the swap, because the app cannot replace itself.** It is also the supervisor the venue PC has wanted since the self-closing-app investigation:

```
start.cmd -> launcher
  loop:
    if update\apply.json -> previous\ <- ScreenHuman.exe
                            ScreenHuman.exe <- staging\<verified>.exe
    run ScreenHuman.exe, wait
    exit 42 -> loop                    (the app asked to update and restart)
    exit 0  -> stop
    3 crashes in 2 min -> swap previous\ back, relaunch, flag it in the UI
```

The app's entire role is to write `apply.json` and `app.exit(42)`.

**Work:**
- [x] **`.github/workflows/release.yml`** - builds on a push to `release` (or by hand), runs the tests, builds the portable exe, and publishes it with a `SHA256SUMS` to a Release tagged from `package.json`'s version. **Refuses to publish over a version that already exists**, because a push to `release` without a bump is somebody forgetting, not somebody intending to replace what a venue already has.
- [x] **`server/updater.js`** - polls the Releases API, compares against `app.getVersion()`, exposes status. **Reports only: no download, no write path, no way to restart anything.** Staging is the next slice.
- [ ] Staging - download to `update\staging\`, verify against `SHA256SUMS`, report what is waiting. Still cannot swap a byte.
- [ ] The launcher, with the swap, the exit-42 loop and the 3-crashes rollback.
- [x] **`update-status` and `update-check`** in `ADMIN_ONLY_CHANNELS` (`server/localServer.js`). Reporting only, and still admin-only: the card names the release repo and the exact build this venue runs, and it is read beside the button that will one day restart the place.
- [ ] `update-apply`, `update-arm`, `update-cancel`, `update-rollback` - the acting half. The `needsAdmin` -> prompt -> retry flow already exists, so elevation is free.
- [x] **A card on `rooms.html`** - running version, available version, release notes, per-room blockers, **Check now**. It says in words that it cannot apply anything; a version number with no explanation and no button reads as something broken.
- [x] **`UPDATE_REPO` / `UPDATE_TOKEN` / `UPDATE_POLL_MINUTES` documented in `.env.example`.** Unset means checking is off, reported as its own answer rather than as "up to date".

### The gate - and the timer is the wrong signal

The obvious gate is `timer.isRunning`. It is **not sufficient**, and `roomActivity()` in [control_section/command.js:348](control_section/command.js:348) shows why it was already not sufficient for the command centre: a room whose intro is playing has a team in it and a stopped clock. Two more cases matter here that do not matter there:

- **A paused game reads as idle.** `isRunning` is false during a pause, and the GM may be mid-hint.
- **A stopped-but-unfinalised game reads as idle.** The clock is done; the Finish dialog is open and the session has not been written.

`analytics/gameSessionService.js` answers both authoritatively: **`getActiveSession(roomId)`** (a session exists, running or paused) and **`getPendingFinish(roomId)`** (stopped, awaiting its result). These are the real gate. `introPlaying` and `videoPlaying` are kept as additional blockers - a restart blacks the guest screen either way, and waiting costs nothing.

The consequence of getting this wrong is concrete rather than theoretical: `listOrphanSessions()` exists because a restart mid-session leaves a session nobody finished. An update applied mid-game does not lose the journal, but it does hand somebody an orphan to reconcile in the morning.

- [x] The roll-up lives in `server/updater.js` and is **server-owned**. `roomActivity()` today is renderer code; the gate must not be a client's opinion of whether a room is busy. Rooms are passed IN from `roomRegistry` as the same `toJSON()` the admin page reads, so there is one definition rather than a second that can drift from what an operator is looking at.
- [x] **A room whose state cannot be read counts as BUSY.** Guessing "idle" in the other direction restarts a PC mid-game.
- [ ] The apply handler **re-checks at the instant of applying**, not when the button was drawn. A room can start in the seconds between.

**Applying, under the no-restart-without-the-code rule above:**
- [ ] **Apply now** - the only path to a restart. Requires a live elevated connection; the dialog names the version and any blocking room with its reason; the gate is re-checked at the instant of applying, not when the button was drawn.
- [ ] **Watch for the all-clear** - the server reports "ready to update" on the Rooms card and every console the moment the last room clears, and does nothing else. An admin applies it.
- [ ] A 60-second banner to every console **before** the restart, with **Cancel**. Still wanted even though a human is now pressing the button: the admin may be at a tablet in the office while a GM is mid-reset in a room.

### 8b — The room PCs (the display shell)

The display PC runs its own Electron app, but it is a fullscreen `BrowserWindow` and a URL - `secondWindow.html?room=<id>` on the server, with no preload, exactly as [main.js:406](main.js:406) creates it today. Everything that changes often is served; the shell is kiosk flags, reconnect behaviour and config.

**One binary, two roles.** The same exe, given a role:

```
ScreenHuman.exe                                                        <- server PC
ScreenHuman.exe --role=display --server=http://<ip>:4173 --room=pirate-ship
```

The display role skips `roomRegistry`, the camera service, MediaMTX, the port bind and the data folder (it has no rooms; `getDataFolderPath()` must not create one), and opens one window. A branch near the top of `main.js`, not a second project. Two artifacts would mean two version numbers that can drift, and that drift shows up as a black guest screen mid-game.

**The server serves its own bytes.** It knows where its exe is - `PORTABLE_EXECUTABLE_DIR`, the same value `path.js` already uses - so `GET /display-update/manifest.json` reports its own version and hash and `GET /display-update/ScreenHuman.exe` streams the file it is running. Four things follow:

- Room PCs never touch the internet or GitHub. No release credential on three more machines, and updates work with the venue uplink down.
- **A display cannot be ahead of its server**, because the server *is* the source. Server first, displays after - which is the safe order anyway, since the page they load comes from the server.
- One CI build, one version number, one release train.
- The launcher and staged swap from 8a are reused unchanged. It is the same "replace one file" operation.

The cost is that a room PC downloads a MediaMTX it will never run. Over the LAN, from the machine it is already talking to, that is seconds. A slim display build via a second electron-builder config is the escape hatch if it ever matters - but it buys back a second version number, so not first.

**The gate is better here, not worse.** The display already holds a WebSocket as `role=display` for one specific room, so the server drives it:

```
server updates -> displays reconnect, reload, running new page code
               -> display sees manifest version > its own, stages it (safe any time)
               -> an ADMIN applies, for a room that is clear
               -> server sends `display-update-apply` to that room's display
               -> shell writes apply.json, exits 42, launcher swaps, relaunches
```

A display restart blacks out one guest screen for ~15 seconds and affects **one room**, so unlike the server it does not need the whole venue clear: room 2 can update while rooms 1 and 3 are mid-game. It is still a restart, so it still needs the code - the rule does not get cheaper because the blast radius is smaller. In practice one admin action rolls out to every clear room at once, rather than three separate unlocks.

**Work:**
- [ ] `--role=display` in `main.js`, with the server modules not loaded rather than loaded-and-unused.
- [ ] Room PC config (server address, room id, token) beside the exe, written once at setup. The kiosk `?token=` flow already exists; in Electron the shell can set the cookie on the session directly, which is the same trust level as a kiosk Chrome profile holding it.
- [ ] `/display-update/manifest.json` and the exe endpoint, behind the same auth gate as everything else.
- [ ] `display-update-apply`, sent per room, gated on that room alone.
- [ ] `rooms.html` grows a line per display: room, version, staged/idle/updating, last seen. **A display that is three versions behind must be visible without walking into the room.**
- [ ] A legible *"can't reach ScreenGod - retrying"* screen. A shell that fails silently to black is indistinguishable from a dead PC, and diagnosing it means standing in a locked room.

### What has to be true before this is trusted

- [ ] An update staged during a running game changes nothing observable - clock, hints, cameras, guest screen all unaffected while ~200 MB lands on disk.
- [ ] Apply is **refused** with a named room and reason for each of: clock running, intro playing, game paused, game stopped but not finalised.
- [ ] Armed-apply fires after the last room clears, shows the 60-second banner, and **Cancel** disarms it.
- [ ] A deliberately broken build is rolled back by the launcher after 3 failed starts, and the UI says so rather than looking healthy.
- [ ] `data\`, `.env` and the encrypted camera credentials survive an update and a rollback, verified by checking a room's clues and a camera password after each.
- [ ] A room PC updates itself from the server with the venue's internet disconnected.
- [ ] After a server update, a display still on the old shell keeps working - the shell is thin enough that a version gap is survivable, and that is the property the whole design leans on.

### Open questions

- **Recovery on a room PC needs someone in the room.** The 3-crash rollback matters more here than on the server. Worth deciding whether the shell should also accept a "roll back now" over the WebSocket *before* it fails, while it can still hear one.
- **Audio.** When the display client becomes the room's audio source (open item 4 in the 2026-09-09/10 entry), a display restart cuts room audio too. The idle gate already covers it; noted so it is not rediscovered as a surprise.
- **Code signing** is not in place. Unsigned builds are fine on a LAN kiosk but mean SmartScreen noise on first run and no signature to verify a downloaded exe against beyond the SHA-256 in the Release.
- **`main.js`'s `portInUse` refusal** is per machine, so it does not affect display PCs - but the display role must not bind the port at all, or a display PC and a server on one machine (a test bench) will fight.

### 2026-09-12 — Phase 8 written up

**Done:** This section. No code. The design was worked out against the tree rather than from memory, and two of its four load-bearing points came from reading it: the `PORTABLE_EXECUTABLE_DIR` data-folder trap that rules out NSIS, and `gameSessionService`'s `getActiveSession`/`getPendingFinish` being the honest "in play" signal where the timer is not.

**Next:** `server/updater.js` plus the `rooms.html` card reporting **status only** - detecting and staging a release, with no ability to swap anything. That is the slice that can be watched working before it is allowed to touch a file.

**Notes:**
- The instinct to reach for electron-updater is strong and is wrong here for a reason that is invisible unless `path.js` is read. If a future session finds itself typing `"target": "nsis"`, stop and read the rejection above.
- Splitting fetch from apply is what makes the whole thing safe; any change that lets a download and a swap happen in one step has thrown that away.

### 2026-09-12 (later) — the updater reports, and nothing else

The first Phase 8 slice, deliberately toothless: it can tell you a newer build exists and whether the venue could take it, and it has no code path that writes, downloads or restarts anything. That is what makes it safe to put on the venue PC before the rest exists.

**Done:**
- [x] **`server/updater.js`** - polls the GitHub Releases API (`UPDATE_REPO`, default every 10 min), compares the tag against `app.getVersion()`, and reports. `/releases/latest` is used rather than the releases list because GitHub already excludes drafts and prereleases from it, so a half-finished release cannot reach a venue by being newest.
- [x] **`update-status` / `update-check`**, admin-only, plus a card in the Rooms admin panel: running version, available version, asset name and size, release notes, when it last checked, and the gate.
- [x] **The gate is the session service, not the clock.** `getActiveSession(roomId)` and `getPendingFinish(roomId)` come first, then the clock, the intro and the guest-screen video. One reason per room, most specific first - an admin needs to know which room to wait for, not every way in which it is busy.
- [x] **`UPDATE_*` documented in `.env.example`.**

**Verified against a real release feed** by pointing `UPDATE_REPO` at `git-for-windows/git` (a public repo whose releases carry a real `.exe`): the card showed *Running 1.0.0 / 2.55.0.windows.5 available*, named `Git-2.55.0.5-64-bit.exe - 62.3 MB`, rendered the notes, and reported **No SHA256SUMS published for this release** - the absence, correctly, rather than silently. Starting a room's clock over the WebSocket flipped the gate from *"All rooms are clear - the venue could be restarted now"* to *"Not safe to restart - 1 room is in play: default - the clock is running"*. Restarting with `UPDATE_REPO` unset showed the off state in words. **470 tests pass** (450 before, plus 20 here).

**Notes:**
- **Two things are kept apart in state on purpose, and both matter more than they look.** A failed check records `lastError` beside the last known release rather than clearing it: a venue that loses its uplink must go on showing what it last saw, because reverting to "nothing waiting" is the one wrong answer that looks completely fine. And "not configured" is a distinct answer from "up to date" - the same distinction `server/auth.js` makes between no admin password and locked.
- **A 404 from the Releases API is reported as possibly-a-permission**, because a private repo with no token returns exactly what a repo with no releases does. Left unexplained, that sends someone hunting for a missing release when the answer is a missing token.
- **The version comparison is hand-rolled** rather than using `semver`, which is in the tree only as a build-tool transitive. Ten lines with tests beside them beat a dependency the app does not otherwise have. `1.10.0 > 1.9.0` and "a prerelease never outranks its own release" are the two cases a string compare gets wrong.
- **A tag that is not strictly semver still parses** - `v2.55.0.windows.5` compares as 2.55.0 and is *displayed* verbatim. Our own tags will be clean; being strict here would mean a venue silently ignoring a release.
- **An incidental confirmation:** restarting the app before the old copy had released port 4173 produced the second-copy refusal exactly as designed - `startup refused`, no side effects, MediaMTX untouched.
- **The gate has one honest gap.** A clock driven directly (no session, e.g. `timer-command` from a console) and then *paused* reads as clear, because nothing is running and no session exists. A paused real **game** blocks correctly, via the session. Worth revisiting only if ad-hoc clock use turns out to be common.
- The next slice is staging: download, verify against `SHA256SUMS`, report what is waiting. It still must not be able to swap anything - that belongs to the launcher, which runs when the app does not.

### 2026-09-12 (later still) — the release pipeline, and a rule about restarts

**Done:**
- [x] **`.github/workflows/release.yml`.** Push to `release` -> `npm ci`, `npm test`, `npm run build` on `windows-latest` -> a Release tagged `v<package.json version>` carrying the portable exe and a `SHA256SUMS`. Manual `workflow_dispatch` too, so the pipeline can be exercised without promoting anything.
- [x] **No restart without the admin code** (Flo). Written into Phase 8 above as a rule with its consequence: the arm-and-forget mode is **gone**, replaced by the server watching for the all-clear and *saying* it is ready. Recorded in `server/updater.js`'s header as well, because that is where the next session will be standing when it builds the applying half.

**Notes:**
- **The rule is not extra caution; it is the existing auth model applied honestly.** `server/auth.js` makes elevation memory-only and expires it after 15 minutes idle *because* an admin authorisation is a key, not a record. "Apply whenever the rooms next clear" would have been a long-lived admin authorisation by another name - the exact thing that design refuses to hold. The first draft of this phase had it, and it was wrong before anyone asked.
- **One exception, drawn on a clear line:** the launcher restarting a **crashed** app, and rolling back a build that fails to start three times, stay automatic. That is recovery - the venue is already down and nobody is being interrupted - and requiring a password for it would make the rule the reason the venue stays dark at 2am. The test is whether the app was running when the restart was decided on.
- **The workflow gates on the version, deliberately.** `gh release view` first; an existing tag fails the run with "bump the version in ScreenGod/package.json". The alternative - overwriting - would silently change what a venue downloads under a version number it already trusts.
- **`npm test` runs before the build** for one reason: it is the last cheap moment to notice. A venue finding out is the expensive one.
- **Unverified, and it cannot be verified from here:** no CI run has happened, because that needs a push to `release` on the real repo. Two things are worth watching on the first run - whether electron-builder rebuilds `sharp` for the Electron ABI on a clean Windows runner the way it does on Flo's machine, and whether the 55 MB `vendor/mediamtx/win-x64/mediamtx.exe` checkout behaves. **The first CI-built exe should be smoke-tested on the venue PC before anything is pointed at it**; a build that packages is not yet a build that runs.
- Builds are **unsigned**. SmartScreen will warn on first run, and a staged download can be trusted only as far as the published SHA-256.

### 2026-09-12 (later still) — the first CI run failed, on a real bug in a fixture

The release workflow's first run failed at **Run the tests**: 468 passed, 2 failed, and the build step never ran.

Both failures were `test/startStopFlow.test.js` asserting the auto team name `03/09/2026 22:00 - Gold Heist` while a UTC runner produced `10:00`. The fixture's clock was a **UTC** instant (`Date.parse("2026-09-03T10:00:00.000Z")`) but `autoTeamName()` renders from **local-time** getters - correctly, because it stamps the operator's clock. So the expected string was only ever true in New Zealand. `test/gameSetup.test.js:96` already had this right, writing its fixtures without the `Z`.

**Done:**
- [x] The fixture is a local instant (`"2026-09-03T14:00:00"`, no `Z`), mid-afternoon so that advancing the clock inside a test cannot roll the date over in one timezone and not another. **470 tests pass under local, `UTC`, `America/Los_Angeles` and `Pacific/Auckland`.**

**Notes:**
- **The production code was never wrong** - a venue's game record should be stamped in the venue's time. Only the test's expectation was timezone-bound, which is why it survived every local run.
- **Deliberately not "fixed" by setting `TZ=Pacific/Auckland` in CI.** That would have made the suite pass by making the runner lie about where it is, and hidden this whole class of bug from every future run. A test that only holds in one timezone should say so or stop depending on it.
- **Other suites carry the same latent shape** - `gameSessionService`, `gameFinish`, `gameSetup` and `hintEvents` all base their clocks on UTC instants. They pass today because none of them asserts a locally-rendered string. Left alone: rewriting passing tests on suspicion is how a fixture gets broken for real.
- **The build step is still unproven.** The run failed before it. `npm ci` and the Node setup worked on `windows-latest`; whether electron-builder rebuilds `sharp` for the Electron ABI there, and how the 55 MB vendored MediaMTX behaves, is what the next run answers.

### 2026-09-12 — v1.1.0 built, and the checksum named a file that does not exist

The third run went green: **[v1.1.0](https://github.com/WebTZ-dev/ScreenGod/releases/tag/v1.1.0)** carries the portable exe (101 MB) and a `SHA256SUMS`. The build step is proven on `windows-latest` - electron-builder, `sharp` and the vendored MediaMTX all survive a clean runner, which was the open question.

**A defect found by reading the output rather than trusting the green tick.** `SHA256SUMS` says `Screen Human-v1.1.0-portable.exe`; GitHub publishes the asset as `Screen.Human-v1.1.0-portable.exe`, replacing the space with a dot on upload. The bytes and the hash are right, but `sha256sum -c` fails on the name - and the staging slice was about to be built on top of that.

**Done:**
- [x] **`artifactName` drops the space**: `ScreenHuman-v${version}-portable.exe`. `productName` stays *Screen Human* - it names the app, its windows and its `userData` folder, and only the FILE needed fixing. It also matches the fixed `ScreenHuman.exe` the launcher will swap.

**Notes:**
- **The real lesson is for the staging slice, not the workflow: verify by HASH, not by name.** A checksum file is a mapping from name to hash, and the name is the half a distribution channel is free to rewrite. Comparing the SHA-256 of the downloaded bytes against the published hash is the check that actually means something; `sha256sum -c` adds a filename assertion that is not the property being tested.
- v1.1.0 keeps the old name and is fine to install by hand - the hash matches the bytes. The clean name arrives with the next release.

### 2026-09-12 — where `.env` lives, and the build was packaging it

Flo, holding the first CI-built exe: *"where is the .env file that is supposed to work for the .exe file?"* The honest answer was "it depends", which is the bug.

**Two defects, the second worse than the first.**

**1. `.env` was resolved from `process.cwd()`.** `require("dotenv").config()` with no path looks in the working directory, and for a portable build that is wherever the app was launched from - a double-click, a shortcut with a "Start in" field, a Startup-folder entry and a scheduled task can all give different answers, and the exe unpacks and runs itself from `%TEMP%`. **A missing `.env` was completely silent**, so the failure mode is a venue booting with no `ACCESS_TOKEN` and no `ADMIN_PASSWORD` and looking entirely normal while doing it.

**2. `files: ["**/*"]` had no `!.env`, so a LOCAL build packaged the builder's own `.env` into `app.asar`.** CI builds are clean - the file is gitignored, so a fresh checkout never has one - but every exe built on a machine that has a working `.env` shipped that machine's access token, admin password and camera credentials inside it. The venue's current exe was built that way.

**Done:**
- [x] **`.env` lives beside the exe**, the same rule `path.js` uses for the data folder: a portable app's own folder is the one place that survives an update. The search is explicit - `PORTABLE_EXECUTABLE_DIR`, then `dirname(process.execPath)`, then `__dirname`, then `cwd` last so nothing that worked stops working - and **it logs which file it loaded**.
- [x] **A missing `.env` warns loudly**, naming every folder it looked in.
- [x] **`"!.env"` added to the build's `files`.**

**Verified:** `[env] Loaded …/ScreenGod/.env` on a normal start; with the file moved away, the warning listed the candidates and the app carried on unauthenticated as before. 470 tests pass.

**Notes:**
- **Treat the exe built before this as carrying secrets.** Anyone holding a copy of it holds the venue's `ACCESS_TOKEN`, `ADMIN_PASSWORD` and camera stream password. Rotating them is the safe move, and it is cheap: both are `.env` lines and a restart.
- The same reasoning that put the data folder beside the exe puts `.env` there. Both are per-installation config, and neither belongs anywhere an update can replace.

### 2026-09-12 — the app opens on the room list

Flo: *"can you make it that when the electron app opens it doesnt load into the active room but the rooms page?"*

**Done:**
- [x] **The control window opens on `/rooms.html`.** A machine that is not a fixed room console - the office PC, a laptop, whatever someone happens to open the app on - has no business assuming it should drive whatever room was last made active. The first action is now a choice rather than a room quietly acquiring another controller.
- [x] **The display window is unaffected.** It is the guest-facing screen; a room's TV showing a room chooser would be worse than useless, so it still opens on the active room.
- [x] **`ACTIVE_ROOM` in `.env` still boots straight into its room.** That setting already means "this install always comes up on this room" - it is what the three venue consoles will use - and asking those to pick a room every boot would be the wrong end of the same argument.
- [x] **The window title says "Rooms"** rather than naming a room nobody has chosen.

**The part that was not in the request, and had to be:** the Rooms page's "Open control" / "Open display" links carry `target="_blank"`, which is right in a browser and **dead in Electron** - `window.open` is denied by default, so those links did nothing at all in this window. It did not matter while the app opened straight into a room; opening *on* the room list would have landed on a page whose main action silently failed. A `setWindowOpenHandler` now navigates same-origin links in this window and denies everything else outright - a console that can be talked into opening arbitrary pages is a console with a browser in it.

It also re-adds **`local=1`**, which `loadRoomIntoWindows()` sets and a plain link does not. That flag is what marks a client as being ON the server PC, and it routes room audio and the native Save menu (`displayHub.toLocalControl`). Without it a console opened from the link would have looked correct and silently played no sound.

**Verified:** on restart the windows connect as `control` (no room, not local - the Rooms page's signature) and `display, local` on the active room, and no pinned-room startup was logged. The handler is registered synchronously at window creation, before the deferred startup load, so it cannot miss an early click. 450 tests pass.

### 2026-09-14 — ScreenGOD Kiosk: a browser with no browser around it

Flo: *"currently we would have a browser tab to open the url, but because it is http not https it will keep a pop up its not safe. Could we make a wrapper for the browser? so it is a browser but it has no ui its just the screen. this way we only have to make that once and whenever we update anything on the server it doesnt need a new electron app."*

The real ScreenGOD server was found on the tailnet the same day (`DESKTOP-PFKQ9JK`, `100.116.119.57`, three rooms), so this was built and tested against it.

**Done - `kiosk/`, a separate app with its own build:**
- [x] **A window onto one server and nothing else.** No address bar, menus or tabs, so no "Not secure" chip. Over Tailscale that warning was never true anyway - the tunnel is encrypted - but it was on screen.
- [x] **Built once.** The kiosk knows only the server's address, typed on first launch and kept in `kiosk.json` in its data folder. Pages, features and fixes all come from the server, so a ScreenGOD release reaches every kiosk on its next page load. Nothing about rooms or pages is hard-wired.
- [x] **Setup that forgives how people type addresses.** A bare IP gets port 4173; an explicit port is kept even when it is `:443` or `:80`, which `new URL()` cannot distinguish from no port at all; a whole pasted page address yields both the server and the page, so a guest-screen PC is set up by pasting its display URL. **Test connection** checks the answer is actually ScreenGOD, not just that something answered.
- [x] **Remembers where it was.** Reopens on the last page after a restart or power cut - never the sign-in page or a served file.
- [x] **Never stores a credential.** `token` is stripped from anything it remembers, and so is `local`, since a kiosk is by definition not on the server PC. Sign-in is the server's own page; Electron keeps the cookie.
- [x] **Stays on its server.** Navigation and popups to anywhere else are refused. Same-origin `target=_blank` opens in the window.
- [x] **A message instead of Chromium's error page** when the server is down, retrying every 5 s - and it probes before navigating, so a server that is still down updates the message rather than flashing an error page at whoever is looking. Renderer crashes reload after 2 s.
- [x] **Guest displays open only when a page asks.** Start with no display (`control_section/displayWindow.js`) and Rooms' *Open display* both call `window.open` and, inside Electron, expect a real display window - refusing it would leave Start waiting 15 s and then declining to start the game. Fullscreen on the other monitor if there is one, a normal window if not.
- [x] **Deliberately NOT ScreenGOD's auto guest screen.** The server app puts a guest screen on any second monitor when a console opens. That is right on a room PC and wrong on an operator's laptop plugged into a monitor, because **room audio plays from every guest display of that room** - it would put the room's screen and sound on the operator's desk.
- [x] Permissions limited to what the pages use (fullscreen, clipboard write for Rooms' Copy buttons), for this server only. Fullscreen and keep-awake by default, both switchable. Single instance. Autoplay allowed, since an unattended display has nobody to click.
- [x] `npm run kiosk` (from source), `npm run build:kiosk -- --win --x64` / `--mac`. The Windows portable exe builds from a Mac - electron-builder fetched its own wine for resource editing. The server app's build excludes `kiosk/`, pinned by a test.

**Verified against the real server, driving the kiosk over Chromium's remote-debugging port:** first launch showed setup; **Test connection** refused an empty address, a refused connection and a non-ScreenGOD answer, and accepted `100.116.119.57`; **Save** wrote only `server / startPage / lastPath / fullscreen / keepAwake` and landed on the real server's sign-in page with `next=/command.html`. The kiosk was then signed in by hand in its own window - not by the test driver - and remembered `/rooms.html` from that browsing. On a live, signed-in page, `window.open("https://example.com")` returned null and `location.href = "https://example.com"` was refused - both logged, the page unchanged. The **packaged** Mac app was launched separately with its own data folder and ran correctly from its asar: setup page, bridge present, server test OK. Package contents are exactly the code and pages, no tests. 72 MB portable exe, 95 MB dmg. **551 tests pass** (21 new).

**Not verified, honestly:**
- **The Windows exe has not been run on Windows.** It is a valid PE / NSIS portable, built from a Mac. First run on a venue PC is the real test.
- **The guest-display window and the offline page were not exercised live.** Opening a display on the real server would have joined a real room as a display client - with its audio - and the offline test would have taken the window away while Flo was using it. Both are covered by construction and by the pure-logic tests, not by a run.
- Both builds are **unsigned**: SmartScreen on Windows ("More info → Run anyway") and Gatekeeper on the Mac (right-click → Open) will warn once.

**Correction to the 2026-09-12 entry above.** It says `local=1` "routes room audio and the native Save menu". Only the second half is true. `local=1` feeds `displayHub.toLocalControl`, which today only the native menu items use (save request, camera settings, documents). Room audio goes through `sendToSecondWindow` → `toDisplay`, which reaches **every** non-preview display client of the room wherever it is running. The kiosk's design rests on the corrected version. The same claim survives in comments in `main.js` (`showDisplayWindow`, the window-open handler) and is worth fixing there.

### 2026-09-14 (later) — the kiosk lists the server's rooms

Flo: *"i want when you test the server ip to have an option which rooms control window you want to open. when you click that this room opens."*

**Done:**
- [x] **After a successful Test connection, setup lists the server's rooms** - name, state (idle / intro playing / running, with the clock), a two-line description and the id. Clicking one saves the form and opens that room's console, which becomes the page the screen reopens on. **Reopening setup for a saved server lists them straight away**, since that is the usual way to switch a screen to a different room.
- [x] **Fetched live from the server, never built in.** A room added, renamed or removed on ScreenGOD appears here with no change to the kiosk.
- [x] **How the list is fetched, and why that way.** Rooms are only available over ScreenGOD's WebSocket, behind the operator sign-in, and the kiosk does not hold the passphrase. A WebSocket from the setup page would not carry the kiosk's sign-in cookie either: the page is `file://`, so the request is cross-site and the `SameSite=Lax` cookie is withheld. A hidden window loads the server's public sign-in page and asks from there - same origin, so the cookie is sent as it is for any ScreenGOD page. It connects as a **preview**, the one role that joins nothing it could disturb: not counted as a room's display and never sent room audio. The script run in that window is fixed; nothing typed or received is spliced into it. **No server change.**
- [x] **Signed out:** instead of a list, a *Sign in to see the rooms* button that saves the form and hands over to the server's own sign-in page. The kiosk still never sees the passphrase.
- [x] **Nothing from the network reaches the setup page unchecked.** That page has the kiosk bridge, so every room field is re-typed in `lib/config.js` (`roomChoices`) and rendered with `textContent` only - a room name cannot become markup. Pinned by a test with a hostile name.
- [x] The setup panel scrolls instead of clipping its top once the list makes it taller than the window (`place-items: center` on a grid cuts the top off an overflowing child, unscrollably).

**Verified** on the rebuilt, packaged Mac app against the real server, signed in: setup reopened for the saved server and listed all three rooms by itself with their state and descriptions. Flo then picked POW in that window by hand, and the kiosk saved `/index.html?room=pow-murder-in-the-prince-of-wales-hotel-2` as the page to reopen on - the whole path, end to end, from a real click. **556 tests pass** (5 new).

**Not yet verified:** the signed-out path - that kiosk is signed in, and signing it out to test would have taken the window away mid-use. The two-line description clamp was added after that run and is not in the running build until the next rebuild.

**Follow-up, same day:** Flo - *"the rooms just can be a simple button, not the whole description. the one that uses this kiosk is the game master and they know the whole story."* Each room is now one line: its name, plus a running / intro marker only when it is in play. The description and id are gone, and `roomChoices` no longer carries the description at all. Checked on the rebuilt Mac app: three 48 px buttons.

### 2026-09-14 (later still) — the kiosk runs a room PC's two screens

Flo: *"when i open a rooms console in that kiosk, that will be the PC running the actual room, can you also make sure it opens a second kiosk which is the one for the second display? and for the first time let me drag it to the monitor that is the second display and remember this and remember which is the first display. if the second display is ever different it will remember the first and then sees the other so that is the second."*

This reverses the kiosk's original "never open a guest screen by itself" rule, on purpose and with its reason kept: that rule existed because room audio plays from every guest display, so an operator's laptop with a second monitor would get the room's screen and sound. The safeguard now lives in the first-time question instead.

**Done - kiosk 1.1.0:**
- [x] **Opening a room's console also opens that room's players' screen** on the other monitor, fullscreen and without taking focus. Hooked on the navigation, so setup, Rooms, the command centre and reopening-where-it-was all do it.
- [x] **First time on a two-screen computer: a small window asks.** It appears on the screen the console is not on; the Game Master drags it onto the TV and presses *This is the players' screen*. The answer is read from where the window actually is when pressed - not from the page - and a press while it is still on the console's screen is refused with a message. **Both monitors are remembered**, and the console comes back up on its own monitor at the next start.
- [x] **Recognising a monitor again** (`lib/screens.js`): by id, then by name (only when exactly one monitor has it - two identical TVs share a model name), then by exact position and size. Windows does not promise a monitor keeps its id.
- [x] **Flo's rule for a changed screen:** the console's screen is remembered, and whichever other screen is connected is the players' screen - saved, so it is recognised next time. The mirror case holds too: a recognised TV with an unrecognised console screen makes the console "the other one".
- [x] **The safeguard:** the same window offers *This computer has no players' screen*, remembered, so a laptop with an extra monitor is asked once and never given a guest screen. **One screen:** never, since it would cover the console. **A page that asks** for a display (Start with none connected) always gets one - as an ordinary window when there is no players' screen - or Start waits 15 s and refuses. Closing the question window without answering drops a console's request (asked again next time) but not a page's.
- [x] **A monitor unplugged mid-shift:** Windows moves windows off a disconnected monitor onto one still there, which would put the players' fullscreen screen over the console. A guest window with nowhere left to be is closed, and reopens when its screen returns. Screen events are debounced 1.5 s.
- [x] Setup shows whether a players' screen is remembered, with *Choose the players' screen again*.

**Verified live on this one-screen Mac:** a room console opened with no guest window and no question; a page-requested display (for a room id that does not exist, so no real room was joined) opened as an ordinary window and closed cleanly; setup's section rendered with the reset hidden while nothing is chosen; the question page loaded in the wrong window had both answers refused and saved nothing; the question window was rendered at its real size and enlarged for a Windows title bar. **13 new tests** in `lib/screens.test.js` cover every screen case above - first time, remembered, renumbered TV, replaced TV, replaced console screen, unplugged TV, "no players' screen", two identical TVs, both memories collapsing onto one monitor, and the setup form not forgetting the screens. **569 tests pass.** Both builds rebuilt as 1.1.0; the exe contains the new files.

**Not verified - it needs two screens:** the question window's drag-and-confirm on real monitors, fullscreen placement on the TV, the console returning to its monitor at start, and the unplug/replug handling. All of it rests on the resolution logic that is tested, but none of it has been watched. **The first room PC with its TV connected is the test.**

### 2026-09-14 (evening) — the intro stopped halfway on the players' screen

Flo, on the first room PC: *"it worked and i got the second screen, however, the video stopped about half way, while on the console screen it looks like it still goes?"*

**Not reproduced** - this Mac has one screen, and by the time it was reported the server showed the room reset. The server still treating the intro as playing (the console's preview carried on) points at the players'-screen window on the room PC rather than the server. The guest page's `toggle-play` is a toggle, so anything that repeats it, reloads the page or closes the window stops the intro. Three ways the kiosk itself could do that were found by reading its code, and all three are fixed; none is confirmed as the cause.

**Done - kiosk 1.1.1:**
- [x] **A fullscreen feedback loop on Windows.** `placeOnDisplay` judged "already in place" by exact pixel bounds. With display scaling a fullscreen window's bounds need not match its monitor's exactly, so a correct window was taken out of fullscreen and put back; that shows and hides the taskbar, which Windows reports as `display-metrics-changed` (`workArea`), which ran the placement again. Now judged by *which monitor* the window is on, and work-area-only changes are ignored entirely.
- [x] **Closing on an HDMI blip.** A TV re-syncs when a video starts or its refresh rate changes, and Windows can report that as the monitor being removed and re-added. The players' screen was closed after 1.5 s without it; it now waits **8 s** and checks again, and is kept if the TV came back.
- [x] **Chromium deciding the players' screen is hidden.** A fullscreen window on another monitor, shown without focus, is the kind Chromium can misjudge, and it suspends or pauses media in pages it thinks nobody sees. `--disable-background-media-suspend` everywhere, and Windows' native occlusion tracking (`CalculateNativeWinOcclusion`) off. **Checked that the kiosk's `disable-features` merges with Electron's own defaults rather than replacing them** - a throwaway app's renderer got both.
- [x] **A log file, `kiosk.log`,** with *Show the log file* in setup. It records startup (version, monitors, remembered screens), every players'-screen decision and window event (requested, opening, placing fullscreen, leaving fullscreen, page loaded, closed), what that page reports (warnings and errors; Electron's http:// security notices filtered out), media playing/paused, renderer crashes, failed loads and monitor events with the metrics that changed. Rotates at 1 MB. **The next time the intro stops, this file says why.**

**Found while verifying the log:** the guest page **reloads itself whenever its WebSocket closes** (webShim's reconnect). Opened for a room id the server does not know, it reloaded about every 0.7 s. On a real room, a brief network drop mid-intro would reload the players' screen in the same way - a fourth candidate for this report, on the server side, and one the new log would show as repeated `page loaded` lines.

**Also this session - a mistake of mine, caught before it left this machine.** Checking what the Windows exe contained, I ran `asar extract-file … package.json` from the app folder. It extracts *into the current folder*, so it overwrote the server app's `package.json` with the kiosk's, and my clean-up then deleted it. The next `git add -A` committed the deletion. It surfaced when the test run could not find `package.json`. Restored byte-for-byte from `d3e1b5c` and folded into that commit before it was ever pushed, so the published history never contains it. Extractions now go to the scratchpad. **`git add -A` after running tools in the project folder is how a stray write becomes a commit** - worth a `git status` read first.

**Verified:** the log is written at startup and records a page-requested display end to end; the media switch reaches the page processes; the disable-features merge keeps Electron's defaults; 569 tests pass; both builds are 1.1.1 and the exe contains `lib/log.js` and the new screen code. **Not verified:** whether any of these was the cause. That needs the log from the room PC.

### 2026-09-14 (evening) — the console is windowed; the players' screen stays fullscreen

Flo: *"the screen of the kiosk is windowed and not full screen, just the screen on the second display is not windowed and full screen."*

**Done - kiosk 1.1.2:**
- [x] **The console opens as a normal, maximised window by default.** On a room PC it is the Game Master's own screen - moved, switched away from, looked at beside other things. **The players' screen on the TV is always fullscreen**, independent of this setting. Setup's tick-box is now *Fullscreen console*, with a note saying so; F11 still toggles it.
- [x] **Existing installs are moved to windowed once.** Kiosks 1.0.0-1.1.1 wrote `fullscreen: true` into every config because it was the default, not because anyone chose it, so changing the default alone would have left every PC already set up unchanged. Configs now carry `configVersion`; `migrateConfig()` runs only on what is read from disk, sets windowed once, and stamps version 2 - after which a fullscreen console someone ticks stays fullscreen. It must never run on settings being saved, or ticking the box would be undone; pinned by a test.

**Verified** on this Mac's own kiosk, which was still saved as fullscreen from 1.1.1: the 1.1.2 build logged `settings updated from an older kiosk`, and the file now reads `fullscreen: false`, `configVersion: 2`, with server and last page unchanged. 572 tests pass (3 new). Both builds are 1.1.2.

### 2026-09-14 (evening) — "Not allowed." on a second room PC

Flo, setting up another room PC: *"im trying to log in with a different room pc and it says not allowed?"* - and, same session, the server's venue address: *"the ip is 192.168.178.66"*.

**Cause, found in the kiosk's own code:** "Not allowed." is the kiosk refusing a call from its setup page, not the server. main.js accepted a call only if the sender's `file://` URL started with the pages folder's URL **as Node spelt it**. Windows lets one folder be written several ways, and Node and Chromium need not agree: Chromium's file URLs always say `C:` while the path the app started from can say `c:`; paths are case-insensitive; and a `%TEMP%` of `C:\Users\FLORIA~1\...` is the same folder as the long name. Worked on the Mac and the first room PC; on this one, every setup button was refused. **Not confirmed on that PC** - no access - but it is the only code that says "Not allowed.", and those spellings are exactly the ways it can fail.

**Done - kiosk 1.1.3:**
- [x] **Compare locations, not spellings** (`lib/pagesPath.js`): the URL is turned back into a path, the on-disk part of both sides is resolved through the filesystem (expanding short names; the pages sit inside `app.asar`, a file, so only the part before it), and on Windows the comparison ignores case, as Windows does. Seven tests cover drive-letter case, folder case, an 8.3 short name, a `..` climb out, a sibling folder that merely starts with `pages`, network URLs, and a Mac staying case-sensitive.
- [x] **A refusal now logs both locations** - the sender's URL and the pages folder - so if a PC still refuses, `kiosk.log` names the mismatch. (*Show the log file* is itself behind the same check, so on an affected PC the file is opened by hand: `%APPDATA%\ScreenGOD Kiosk\kiosk.log`.)
- [x] README: at the venue the server is **`192.168.178.66`**; confirmed as ScreenGOD from this Mac.

**Verified** on the packaged 1.1.3 Mac build, where the pages are inside the app bundle: its setup page's calls were accepted, and Test connection reached `http://192.168.178.66:4173`. 579 tests pass. Not verified on Windows.

**Worth knowing:** a sign-in belongs to the address it was made on. This Mac's kiosk, signed in over `100.116.119.57`, reported itself **signed out** on `192.168.178.66` - the same server, but a different origin to the browser. A PC moved from the Tailscale address to the venue one signs in once more.

### 2026-10-21 — Claude Code session (Flicker per light, and brightness limits for the effects)

Flo: *"right now i can not stop the light from doing it's flickering that has been made for the halloween room. I want to be able to turn this on and off per light in the configure page. I also want to be able to set the max brightness and min brightness for the lighting effects"*

**Note:** this log had not been written since 2026-09-14; 3.2.3 and everything before it is recorded only in the commit messages.

**Done:**
- [x] **A Flicker tick-box per light** in the Effects panel's Configure, for lights with no effect button of their own. Unticked (`flicker: false` in `lights.json`, saved only when off) the light is left out of Mine lights everywhere: switch-on, a clue file turning Special effects on, the button, and Cleaning/Reset off. Why it could not be stopped before: switching a bulb by hand released it, but switching it on joined it again.
- [x] **Min / max brightness % per light** (`minBrightnessPct` / `maxBrightnessPct`, saved only when set; min above max refused on the page and in `sanitiseLight`). Mine lights' flicker is squeezed between them, so its blackout lands on the min. Thunder rests at the min and flashes at the max (blank: 45% / 100%; a max below the rest pulls the rest down). HA's own effects (strike/pause) are not affected and show no limit boxes.
- [x] **Saving Configure applies at once** (`lightHandlers.applyLightSettings`, from `afterLightsSaved` in `server/localServer.js`): a bulb unticked mid-flicker stops and goes back to how it was before the flicker; still-flickering bulbs and a running Thunder take the new limits on their next step. A bulb ticked again that is already on joins, on the server PC only.

**Verified:** 1380 tests pass (new: flicker off for the button and switch-on, unticking mid-flicker, limits on the flicker and on Thunder, unchanged behaviour with no limits, saving and refusing limits). Configure rendered with stubbed lights in the browser; the min-above-max message and the saved shape were checked against a stubbed save. **Not verified on real bulbs** - this Mac has no lights configured and no HA.

**Notes:** `node_modules` here was missing `yazl`, which failed 30 backup/recording tests before any change; `npm install` fixed it (its `package-lock.json` churn was reverted).
