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

- [ ] Replace the singletons (`mainWindow`, `secondWindow`, `dataFolderPath`) with a `Room` class: own `data/rooms/<id>/` (config.json, clue file, ha-links.json, history.txt), own WS client sets (control + display).
- [ ] `global.haLinks` becomes per-room; HA event dispatch resolves target room(s) instead of broadcasting.
- [ ] Add a room registry/admin surface (new room, list rooms, assign clue files).
- [ ] WS envelope gains a `room` field; `server/localServer.js` routes by room.

## Phase 3 — Full cutover to the web server

- [ ] Electron's own windows switch from `loadFile()`+IPC to `loadURL('http://localhost:PORT/...')`+`webShim.js`, same as any other client.
- [ ] `preload.js`/`ipcMain` retired in favor of the WS router exclusively.

## Phase 4 — LAN display rollout

- [ ] Additional on-site PCs (browser/kiosk) point at `http://<server-lan-ip>:PORT/secondWindow.html?room=<id>`, replacing second-monitor cabling.
- [ ] Server binds the LAN interface (not just localhost).
- [ ] Add basic control-role authentication (shared token/passphrase minimum) — required before this phase ships, not optional.

## Phase 5 — Tailscale remote access

- [ ] Server also binds its tailnet interface; remote operator devices join the same tailnet and hit the server exactly like a LAN client.
- [ ] Verify: disconnecting the server's internet entirely does not affect on-site LAN control/display.
- [ ] Verify: a remote control session never touches, mirrors, or disrupts any in-room display PC or the server's own physical output.

---

## Critical files

- `main.js`, `menu.js`, `preload.js` — current singleton/IPC structure being generalized.
- `automation/homeAssistantClient.js` — reconnect fix.
- `clues_section/clues.js`, `clues_section/popup.js` — the one media-URL edit in Phase 1.
- `path.js`, `fileManager.js` — data-folder resolution, referenced by the new `/media/*` route.
- New (created across Phases 0-1): `fileHelpers.js`, `ipc/clueHandlers.js`, `ipc/mediaHandlers.js`, `ipc/haHandlers.js`, `server/localServer.js`, `server/displayHub.js`, `webShim.js`.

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
