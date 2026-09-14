# ScreenGOD Kiosk

A window onto a ScreenGOD server with no address bar, tabs or menus — just the page. It replaces a browser tab (and its "Not secure" warning) on any machine that shows ScreenGOD: an operator's laptop, a room console, a guest-screen PC.

**It never needs updating when ScreenGOD changes.** The kiosk only knows the server's address; every page and fix comes from the server. Install it once per machine.

## Installing

| Machine | File | First run |
|---|---|---|
| Windows | `ScreenGOD-Kiosk-v1.0.0-portable.exe` | No install. SmartScreen may warn because the exe is unsigned: **More info → Run anyway**. |
| Mac (Apple silicon) | `ScreenGOD-Kiosk-v1.0.0-mac-arm64.dmg` | Drag to Applications. It is unsigned, so the first time **right-click → Open**. |
| iPad | Not needed | Safari → Share → **Add to Home Screen** already gives a full-screen app. |

## First launch

1. Type the server's address, e.g. `100.116.119.57` (port 4173 is added for you). You can also paste a whole page address — a room's guest display, say — and the kiosk will open that page.
2. Choose where it opens: where it was last, Rooms, or the Command centre.
3. **Save and open**, then sign in with the operator passphrase on the server's own sign-in page. It stays signed in across restarts. The kiosk never stores the passphrase itself.

From then on it reopens on the same page, even after a power cut.

**Guest-screen PC:** open that room's display once (Rooms → Open display, or paste its address in setup) and leave it — the kiosk comes back to it on every start. To start it with Windows, put a shortcut to the exe in `shell:startup`.

## Keys

| | Windows | Mac |
|---|---|---|
| Setup (change server) | Ctrl+Shift+K | Cmd+Shift+K |
| Fullscreen on/off | F11 | F11 |
| Reload | Ctrl+R / F5 | Cmd+R |
| Quit | Ctrl+Q | Cmd+Q |

## What it does and does not do

- **Stays on the one server.** Links or scripts that try to go anywhere else are refused.
- **Retries by itself** when the server is unreachable, with a message instead of a browser error page.
- **Opens a guest display only when a page asks** (Start with no display, or Open display). It never opens one on its own — a room's audio plays from every guest display, so one popping up on an operator's second monitor would put the room's sound on their desk.
- Keeps the screen awake (can be turned off in setup).

## Building

From the ScreenGOD folder (the build lives alongside the server app but is packaged on its own):

```bash
npm run build:kiosk -- --win --x64
npm run build:kiosk -- --mac
```

Output goes to `kiosk/dist/`. `npm run kiosk` runs it from source. The Windows build works from a Mac — electron-builder fetches what it needs.

Settings live in `kiosk.json` in the app's data folder (`%APPDATA%\ScreenGOD Kiosk` on Windows, `~/Library/Application Support/ScreenGOD Kiosk` on a Mac). Deleting it returns the kiosk to first-run setup.
