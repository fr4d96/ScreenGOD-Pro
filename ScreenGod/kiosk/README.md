# ScreenGOD Kiosk

A window onto a ScreenGOD server with no address bar, tabs or menus — just the page. It replaces a browser tab (and its "Not secure" warning) on any machine that shows ScreenGOD: an operator's laptop, a room console, a guest-screen PC.

**It never needs updating when ScreenGOD changes.** The kiosk only knows the server's address; every page and fix comes from the server. Install it once per machine.

## Installing

| Machine | File | First run |
|---|---|---|
| Windows | `ScreenGOD-room.exe` | No install. SmartScreen may warn because the exe is unsigned: **More info → Run anyway**. |
| Mac (Apple silicon) | `ScreenGOD-room-mac-arm64.dmg` | Drag to Applications. It is unsigned, so the first time **right-click → Open**. |
| iPad | Not needed | Safari → Share → **Add to Home Screen** already gives a full-screen app. |

## First launch

1. Type the server's address (port 4173 is added for you). **At the venue use `192.168.178.66`**, the server on the local network; from elsewhere, its Tailscale address `100.116.119.57`. A sign-in belongs to the address it was made on, so a PC that switches address signs in once more. You can also paste a whole page address — a room's guest display, say — and the kiosk will open that page.
2. Choose where it opens: where it was last, Rooms, or the Command centre. The console opens as a normal window; tick **Fullscreen console** if you want it fullscreen. The players' screen on the TV is always fullscreen.
3. **Save and open**, then sign in with the operator passphrase on the server's own sign-in page. It stays signed in across restarts. The kiosk never stores the passphrase itself.

From then on it reopens on the same page, even after a power cut.

**Room PC (console + the players' TV):** pick the room in setup. Its console opens, and so does the room's players' screen on the other monitor. The first time, a small window asks which screen the players see: drag it onto the TV and press **This is the players' screen**. Both screens are remembered — if the TV is replaced or Windows renumbers the monitors, the console's screen is kept and whichever other screen is connected becomes the players' screen. Setup has **Choose the players' screen again** to redo it.

**Laptop or office PC with an extra monitor:** press **This computer has no players' screen** the first time it asks. Otherwise the room's screen, and its sound, would open on your desk.

**A computer with one screen** never opens a players' screen by itself.

To start the kiosk with Windows, put a shortcut to the exe in `shell:startup`. The exe's file name does not change between releases, so that shortcut keeps pointing at the right file through every update. The version it is running is still there - right-click the exe, **Properties → Details**.

## Keys

| | Windows | Mac |
|---|---|---|
| Setup (change server) | Ctrl+Shift+K | Cmd+Shift+K |
| Console fullscreen on/off | F11 | F11 |
| Reload | Ctrl+R / F5 | Cmd+R |
| Quit | Ctrl+Q | Cmd+Q |

## What it does and does not do

- **Stays on the one server.** Links or scripts that try to go anywhere else are refused.
- **Retries by itself** when the server is unreachable, with a message instead of a browser error page.
- **Opens a room's players' screen with its console** on a computer with two screens, on the monitor chosen the first time. A page asking for a display (Start with none connected) always gets one, as an ordinary window if there is no players' screen.
- **Closes the players' screen if its monitor is unplugged**, rather than letting Windows move it over the console, and brings it back when the monitor returns.
- Keeps the screen awake (can be turned off in setup).

## Building

From the ScreenGOD folder (the build lives alongside the server app but is packaged on its own):

```bash
npm run build:kiosk -- --win --x64
npm run build:kiosk -- --mac
```

Output goes to `kiosk/dist/`. `npm run kiosk` runs it from source. The Windows build works from a Mac — electron-builder fetches what it needs.

**If something goes wrong on a screen** - the intro stopping, the players' screen closing - open setup (Ctrl+Shift+K) and press **Show the log file**, and send `kiosk.log`. It records what the kiosk did and what the players' screen reported, with times.

Settings live in `kiosk.json` in the app's data folder (`%APPDATA%\ScreenGOD Kiosk` on Windows, `~/Library/Application Support/ScreenGOD Kiosk` on a Mac). Deleting it returns the kiosk to first-run setup.
