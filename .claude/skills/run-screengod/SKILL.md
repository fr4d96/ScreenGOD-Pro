---
name: run-screengod
description: "Run the ScreenGod Electron app and serve it on localhost so it can be previewed in a browser tab / Browser pane. Use whenever the user asks to run, start, launch, preview, or test the ScreenGod app, or open it in a browser."
license: MIT
---

# Run ScreenGod

ScreenGod is an Electron app (project root: `ScreenGod/`, relative to the repo root) that starts a local
HTTP+WebSocket server on `http://localhost:4173` (port configurable via `LOCAL_SERVER_PORT` in `.env`).
Its native windows are ordinary clients of that server — they load the same pages over the same socket
(`main.js` `loadURL`, `server/displayHub.js`) — so a browser tab exercises exactly what the windows run,
and is much easier to screenshot/automate.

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

If that only shows `LICENSES.chromium.html` (no Electron binary for this OS), the postinstall step
was skipped and the binary has to be fetched by hand — follow `reference/electron-binary.md`.

Sharp (used for clue-image thumbnails, `thumbnailLoader.js`) needs its own native binary too — confirm
`node_modules/sharp/` isn't just source files with no prebuilt binary before trusting thumbnails to work;
`npm rebuild sharp` normally handles it.

## 2. Start the app

Run it in the background so you can keep working while it's up (it stays running until stopped):

```bash
cd ScreenGod
npm start > /tmp/screengod.log 2>&1 &
```

Wait a few seconds, then confirm it came up:

```bash
sleep 5 && grep "Listening on" /tmp/screengod.log
```

The line reads `[localServer] Listening on http://127.0.0.1:4173 - ...` — the host is the bind address,
not `localhost`, so match on `Listening on`. Ignore these lines, they're expected and non-blocking:
- `Failed to connect to Home Assistant: ... ENOTFOUND <host>` — Home Assistant is unreachable from this
  machine: no `HA_HOST`/`HA_TOKEN` in `.env` (copy `.env.example` → `.env`), or the venue's Tailscale
  host while this machine is off the tailnet. The app keeps retrying in the background
  regardless (see `automation/homeAssistantClient.js`'s indefinite reconnect).
- `Request Autofill.enable failed` — a harmless Electron DevTools protocol quirk.
- `No clue file loaded.` — expected on a fresh/empty `data/` folder; open or create a clue file from the
  app's **File** menu (or point `data/config.json`'s `lastOpenedFile` at an existing clue JSON).

## 3. Preview it

Use the Browser tool to open the served pages (works even in headless/sandboxed environments where the
native Electron windows can't be screenshotted directly):

- Rooms page (what the app opens on): `http://localhost:4173/rooms.html`
- A room's console: `http://localhost:4173/index.html?room=<id>`
- That room's guest display: `http://localhost:4173/secondWindow.html?room=<id>`

Open a console and its display in separate tabs to see live sync end-to-end — sending a clue or starting
the timer on the console should update the display immediately (via `displayHub.toDisplay`/`toControl`).
In a browser tab, choosing an image opens the browser's own file picker and uploads the file
(`webShim.js` `pickAndUploadImage`); the native `dialog:openImage` channel is refused over the web
transport by design.

## 4. Stop it

```bash
pkill -f "node_modules/electron/dist/Electron.app"   # macOS
# or: pkill -f "node_modules/electron/dist/electron"  # Linux/Windows path shapes vary
```

There's no dedicated stop script — the app's own `before-quit` handler (`main.js`) cleanly disconnects
Home Assistant and stops `localServer` on shutdown, so killing the process is safe.

To restart, wait about 6 seconds after the kill before `npm start`. The port is released a moment after
the process exits, and `main.js` refuses to boot while it is still held ("Port 4173 is already in use -
ScreenGod is probably already running").

## Notes

- `LOCAL_SERVER_PORT` (default `4173`) and Home Assistant settings live in `ScreenGod/.env` — see
  `ScreenGod/.env.example`.
- The data folder (`ScreenGod/data/`) holds clue JSON, media, thumbnails, and `config.json`
  (`lastOpenedFile`, `wallpaper`, `music`, `sound`, `video`, volumes). It's auto-created empty on first
  run — see `path.js`/`fileManager.js`.
- The app runs several rooms at once (`server/roomRegistry.js`). The Rooms page lists them and opens each
  room's console with `?room=<id>`; a page opened without `?room=` falls back to the active room.
