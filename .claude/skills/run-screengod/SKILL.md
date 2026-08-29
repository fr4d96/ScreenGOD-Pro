---
name: run-screengod
description: "Run the ScreenGod Electron app and serve it on localhost so it can be previewed in a browser tab / Browser pane. Use whenever the user asks to run, start, launch, preview, or test the ScreenGod app, or open it in a browser."
license: MIT
---

# Run ScreenGod

ScreenGod is an Electron app (project root: `ScreenGod/`, relative to the repo root). It opens two
native windows (control panel `mainWindow` + guest display `secondWindow`) **and** — since Phase 1 of
`ScreenGod/PLAN.md` — starts a local HTTP+WebSocket server that serves the exact same UI as plain web
pages on `http://localhost:4173` (port configurable via `LOCAL_SERVER_PORT` in `.env`). Both transports
stay in sync live via `server/displayHub.js`, so testing through the browser pages is just as valid as
testing the native windows, and much easier to screenshot/automate.

## 1. Install dependencies (first run only)

```bash
cd ScreenGod
npm install
```

Check whether Electron's actual binary got downloaded — on some setups (npm 11's `allowScripts` gate,
or a sandboxed environment) the postinstall step silently no-ops and only a license file ends up in
`node_modules/electron/dist/`:

```bash
ls node_modules/electron/dist/
```

If that only shows `LICENSES.chromium.html` (no `Electron.app` on macOS / no `electron.exe` on
Windows / no `electron` binary on Linux), the binary needs to be fetched manually:

```bash
npm approve-scripts --allow-scripts-pending
npm rebuild electron sharp
node node_modules/electron/install.js
ls node_modules/electron/dist/
```

If it's *still* missing after that (seen once in a sandboxed macOS environment where the postinstall
ran but silently failed to extract), check for an already-downloaded zip in the Electron cache and
extract it by hand:

```bash
find ~/Library/Caches/electron ~/.cache/electron -iname "electron-v*.zip" 2>/dev/null
```

If a matching zip exists (matching the version in `node_modules/electron/package.json`), extract it and
fix `path.txt` (which must contain the *relative path to the binary inside dist/*, not the version
string — this is what `node_modules/electron/index.js` reads to resolve `require('electron')`):

```bash
cd node_modules/electron
unzip -o -q <path-to-cached-zip> -d dist
# macOS:
printf 'Electron.app/Contents/MacOS/Electron' > path.txt
# Windows: printf 'electron.exe' > path.txt
# Linux:   printf 'electron' > path.txt
cd ../..
```

Sharp (used for clue-image thumbnails, `thumbnailLoader.js`) needs its own native binary too — confirm
`node_modules/sharp/` isn't just source files with no prebuilt binary before trusting thumbnails to work;
`npm rebuild sharp` (already run above) normally handles it.

## 2. Start the app

Run it in the background so you can keep working while it's up (it stays running until stopped):

```bash
cd ScreenGod
npm start > /tmp/screengod.log 2>&1 &
```

Wait a few seconds, then confirm it came up:

```bash
sleep 5 && cat /tmp/screengod.log
```

Look for `[localServer] Listening on http://localhost:4173` — that confirms both the native windows and
the web server are live. Ignore these lines, they're expected and non-blocking:
- `Failed to connect to Home Assistant: ... ENOTFOUND homeassistant.local` — only happens without a real
  `.env` (copy `.env.example` → `.env` and fill in `HA_HOST`/`HA_TOKEN` to actually connect); the app
  keeps retrying in the background regardless (see `automation/homeAssistantClient.js`'s indefinite
  reconnect).
- `Request Autofill.enable failed` — a harmless Electron DevTools protocol quirk.
- `No clue file loaded.` — expected on a fresh/empty `data/` folder; open or create a clue file from the
  app's **File** menu (or point `data/config.json`'s `lastOpenedFile` at an existing clue JSON).

## 3. Preview it

Use the Browser tool to open the served pages (works even in headless/sandboxed environments where the
native Electron windows can't be screenshotted directly):

- Control panel: `http://localhost:4173/index.html`
- Guest display: `http://localhost:4173/secondWindow.html`

Open both in separate tabs to see live sync end-to-end — sending a clue or starting the timer on the
control tab should update the display tab immediately (via `displayHub.toDisplay`/`toControl`).
`dialog:openImage` (native file picker) does **not** work over this web transport — it's a known Phase 1
gap (see `PLAN.md`), logs a warning and returns `null` instead of crashing.

## 4. Stop it

```bash
pkill -f "node_modules/electron/dist/Electron.app"   # macOS
# or: pkill -f "node_modules/electron/dist/electron"  # Linux/Windows path shapes vary
```

There's no dedicated stop script — the app's own `before-quit` handler (`main.js`) cleanly disconnects
Home Assistant and stops `localServer` on shutdown, so killing the process is safe.

## Notes

- `LOCAL_SERVER_PORT` (default `4173`) and Home Assistant settings live in `ScreenGod/.env` — see
  `ScreenGod/.env.example`.
- The data folder (`ScreenGod/data/`) holds clue JSON, media, thumbnails, and `config.json`
  (`lastOpenedFile`, `wallpaper`, `music`, `sound`, `video`, volumes). It's auto-created empty on first
  run — see `path.js`/`fileManager.js`.
- This is a single-room app today (Phase 2's multi-room `Room` abstraction isn't built yet — see
  `PLAN.md`). If room subfolders exist under `data/` (e.g. `data/<RoomName>/data/`), the app won't pick
  them up automatically; a room's contents need to be copied up into `ScreenGod/data/` directly to test it.
