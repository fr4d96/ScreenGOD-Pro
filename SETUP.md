# Setting up ScreenGOD: new server and room PCs

A checklist to work through, top to bottom. It covers a brand-new venue and moving an
existing venue to a new server PC. Steps that apply only to a move are marked **(move)**.

The background for each step is in the documents linked from it; this page only puts them
in order.

---

## Before you start

- [ ] The latest `ScreenGOD-server.exe` and `ScreenGOD-room.exe` from the GitHub release
      (the `release` branch builds them).
- [ ] The passphrases you will set: an **operator passphrase** (`ACCESS_TOKEN`) and an
      **admin password** (`ADMIN_PASSWORD`). Generate long ones and put them in the venue's
      password manager first.
- [ ] **(move)** The old server still running, so you can copy from it and read its settings.
- [ ] **(move)** Every camera, relay and Home Assistant password at hand. They do **not**
      come across with the data (see [step 3](#3-bring-the-rooms-across-move)).

---

## 1. The server PC

- [ ] **Fixed IP.** Give it a DHCP reservation on the router. Room PCs are pointed at this
      address once and remember it.
  - **(move)** Easiest: move the old server's reservation (`192.168.178.66`) to the new PC's
    MAC address, and every room PC carries on without being touched. If the address changes,
    see [step 6](#6-room-pcs).
- [ ] **Its own folder**, e.g. `C:\ScreenGOD\`, holding `ScreenGOD-server.exe`. `.env` and
      `data/` live beside the exe and survive updates.
- [ ] **One copy per PC.** The portable build unpacks to a fixed `%TEMP%\ScreenGOD`, and a
      second copy would delete the first one's files
      ([`ScreenGod/README.md`](ScreenGod/README.md)).
- [ ] **Tailscale** (for remote operators): install it and sign in to the venue's tailnet.
      Note the new Tailscale address. **(move)** It will not be the old server's
      `100.116.119.57`.

## 2. First start and `.env`

- [ ] **Start the exe once.** With no `.env` it **generates** one beside the exe, with a fresh
      admin password shown **once**, on this PC only. Press **Copy**, store it, then
      **I have saved this**.
- [ ] **Allow it through Windows Firewall** when asked, and allow **MediaMTX** (the camera
      streamer) too: it asks separately. One *Allow* covers every later version.
- [ ] **Quit** from the tray icon (**Quit ScreenGOD**), then edit `.env` beside the exe.
      [`ScreenGod/.env.example`](ScreenGod/.env.example) explains every line.
      **(move)** Start from the old server's `.env`, but re-check each line below.

  | Setting | Value | Why |
  |---|---|---|
  | `ACCESS_TOKEN` | the operator passphrase | Required before the server will listen on the LAN |
  | `LOCAL_SERVER_HOST` | `0.0.0.0` | So room PCs can reach it (default is this PC only) |
  | `ADMIN_PASSWORD` | the admin password | Protects room configuration. Replaces the generated one if you set your own |
  | `CAMERA_STREAM_LAN` | `true` | So room PCs see the cameras; loopback-only otherwise |
  | `CAMERA_STREAM_USER` / `CAMERA_STREAM_PASSWORD` | a user and long password | Required when `CAMERA_STREAM_LAN=true`; the app refuses without |
  | `HA_HOST` / `HA_PORT` / `HA_TOKEN` / `HA_SSL` | Home Assistant's address and a long-lived token | Cameras streamed from HA, presence, the Linker |
  | `UPDATE_REPO` / `UPDATE_TOKEN` | `WebTZ-dev/ScreenGod` and a read-only token | So the Rooms page reports new releases |
  | `START_IN_TRAY` | `true` | **Server PC only.** Boots to the tray, no window |
  | `BOOKING_SHEET_ID` / `BOOKING_SHEET_TAB` | optional | Booking dropdown; see [`BOOKING_SHEET_SETUP.md`](ScreenGod/BOOKING_SHEET_SETUP.md) |

- [ ] **Check the `.env` traps:**
  - Set `HTTPS_CERT` and `HTTPS_KEY` **both or neither**, and only to files that exist. A
    certificate path that isn't there makes the app quit at start.
  - The file is CRLF and some lines start with a space. A stray quote breaks a value
    without warning. Edit it in Notepad, not by pasting from chat.
  - **(move)** Delete any `HTTP_CERT`/`HTTP_KEY` lines copied from an old file.
- [ ] **Start on boot.** Put a shortcut to the exe in the Startup folder
      (Win+R → `shell:startup`).
- [ ] **Start it again** and check it comes up in the tray. **Click the tray icon** to open
      the console. Don't open the exe a second time.

## 3. Bring the rooms across (move)

Skip this for a brand-new venue and create rooms on the Rooms page instead.

- [ ] **Quit ScreenGOD on both PCs** (tray → **Quit ScreenGOD**), so nothing is mid-write.
- [ ] **Copy the whole `data/` folder** from beside the old exe to beside the new one. It
      holds every room (`data/rooms/<id>/`: clues, config, relay map, camera list,
      languages, history), the to-do list, the leaderboard and room settings such as
      volumes and speaker delay.
  - If the venue syncs the ScreenGOD folder to Google Drive, wait for the sync to finish, or
    copy straight from the old PC rather than from Drive.
- [ ] **Start the new server.** Each room is there, but its secrets are not:

  | What | Where it lived | What you see |
  |---|---|---|
  | Camera passwords | `%APPDATA%\Screen Human\camera\credentials.json` | Cameras defined but **needing passwords** |
  | Relay board passwords | `%APPDATA%\Screen Human\relay\credentials.json` | Relay board not connecting |
  | Secrets saved in Admin → Settings | `%APPDATA%\Screen Human\settings\app-settings.json` | **Needs re-entering**; the `.env` value is used meanwhile |
  | Booking sheet key | the same folder | No booking dropdown in Start Game |

  The folder keeps the product's old name, `Screen Human`, on purpose. These are encrypted
  with a key bound to the old PC's Windows account, so copying the files across still
  leaves them unreadable. That is deliberate. **Re-enter them** in each room's camera and
  relay settings, in Admin → Settings, and for the booking sheet.

## 4. Check each room from the server

For every room, from the console on the server PC:

- [ ] **Cameras**: every tile shows a picture, and pan/tilt moves the right camera. A Foscam
      whose IP matches but shows nothing: test its port, not just a ping. The newer models
      put RTSP on 554, older ones on 88.
- [ ] **Relays**: the relay strip shows the board connected and the locks and doors in the
      state they really are in. Switch one lock and back.
- [ ] **Clue file**: the right one is assigned on the Rooms page (seasonal files change the
      theme, video and sound).
- [ ] **Sound**: volumes and speaker delay are as they were. **(move)** They came across in
      `data/`. **(new)** Set them once per room.

## 5. Backups

- [ ] The daily backup runs at **03:00** by itself. Check the next morning that
      the Rooms admin area lists one.
- [ ] **Media is not in that backup.** Set up the Google Drive sync of the whole ScreenGOD
      folder on the new PC. **(move)** Then turn it off on the old one, so the two don't
      overwrite each other.

## 6. Room PCs

Each room PC runs `ScreenGOD-room.exe`, the kiosk. It only stores the server's address: pages,
fixes and room settings all come from the server, so a room PC holds nothing to lose and
never needs updating when ScreenGOD does. Full detail:
[`ScreenGod/kiosk/README.md`](ScreenGod/kiosk/README.md).

**(move) If the server kept `192.168.178.66`**, room PCs need nothing. Check one, then go to
[step 7](#7-final-checks).

**(move) If the server's address changed**, on every room PC press **Ctrl+Shift+K**, type the
new address and save. Sign in again: a sign-in belongs to the address it was made on.

**A new room PC:**

- [ ] Copy `ScreenGOD-room.exe` onto it (no install). SmartScreen warns because it is
      unsigned: **More info → Run anyway**.
- [ ] **Server address**: type just the IP (`192.168.178.66` at the venue). Port 4173 is
      added for you.
- [ ] **Pick the room**, then **Save and open**, and sign in with the **operator
      passphrase** (`ACCESS_TOKEN`). It stays signed in across restarts.
- [ ] **Which screen do the players see?** Drag the small window onto the TV and press
      **This is the players' screen**. On an office PC or laptop with a spare monitor and
      no TV, press **This computer has no players' screen** instead, or the room's screen
      and sound open on the desk.
- [ ] **Start on boot**: shortcut to the exe in `shell:startup`.
- [ ] Leave `START_IN_TRAY` **off** everywhere except the server.

**Tablets (iPad):** open the server's address in Safari → Share → *Add to Home Screen*.

## 7. Final checks

- [ ] **Reboot the server** and check it comes back to the tray on its own and every room PC
      reconnects. A kiosk shows *ScreenGOD is not answering* and retries every 5 seconds
      while the server is down.
- [ ] **Run a test game in each room**: start, send a hint (it reaches the TV, with sound
      the first time), pause, finish. Check it appears on the leaderboard.
- [ ] **Remote access**: from a laptop on the tailnet, open the console through the new
      Tailscale address.
- [ ] **(move)** Update the server address in the docs: the Tailscale address in
      [`ScreenGod/kiosk/README.md`](ScreenGod/kiosk/README.md) and the venue address in the
      manual (Chapter 15), if either changed.
- [ ] **(move)** Retire the old server: quit it, and remove its Startup shortcut so it can't
      come back as a second server on the network.

---

## Another store (Auckland)

A second store is a **brand-new venue** with its own server: work through steps 1-7 above
on the Auckland server PC, skipping everything marked **(move)**. Nothing is shared with
Queenstown except the exe and its updates. The rooms, hardware, secrets and data stay at
each store. What is different for a second store:

- [ ] **Same release, same updates.** Install the same `ScreenGOD-server.exe` and
      `ScreenGOD-room.exe`, and set the same `UPDATE_REPO`, so both stores are offered
      each release. A promotion to `release` now reaches both stores' servers, so promote
      only when both can take it.
- [ ] **Its own `.env`, written fresh.** Do not copy Queenstown's. Let the first start
      generate one, then fill in Auckland's own values:
  - New `ACCESS_TOKEN`, `ADMIN_PASSWORD` and `CAMERA_STREAM_PASSWORD`, kept in the password
    manager under Auckland. A Queenstown passphrase must not open Auckland's rooms.
  - Auckland's own Home Assistant: `HA_HOST`/`HA_TOKEN` point at the HA box **in
    Auckland**, with a token made there.
  - A certificate made for the Auckland server's own LAN IP (`HTTPS_CERT`/`HTTPS_KEY`), and
    the mkcert root from **that** PC installed on Auckland's room PCs.
  - Booking sheet: Auckland's own sign-in sheet in `BOOKING_SHEET_ID`, shared with the
    service account ([`BOOKING_SHEET_SETUP.md`](ScreenGod/BOOKING_SHEET_SETUP.md)).
- [ ] **Network addresses are Auckland's.** The IPs in this document (`192.168.178.66`
      for the server, the Foscam and relay addresses) are Queenstown's. Write Auckland's
      down as you go: server, each camera, each relay board.
- [ ] **Tailscale**: add the Auckland server to the tailnet, and name the machine with the
      store in it (e.g. `screengod-auckland`), so remote operators pick the right one.
- [ ] **Create the rooms from scratch** on the Rooms page (step 3 does not apply). Auckland
      runs different games, so each room needs its own clue file, video, music and
      poster, plus its cameras, relay board (channels named and signed off on the bench),
      Home Assistant links, lights and plugs.
  - The exe carries Queenstown's puzzle solutions. In Auckland they match no room and
    are skipped, so a `[solutions] … not found, skipped` line in the log is expected.
- [ ] **Room settings**: set volumes and speaker delay once per room (they never ship),
      and the Thunder delay if a room uses light effects.
- [ ] **Backups**: point Auckland's backup folder and Google Drive sync at a folder of its
      own, never Queenstown's. Two servers writing to one synced folder overwrite each
      other.

---

## If something goes wrong

| Symptom | Look at |
|---|---|
| App quits straight after starting | `HTTPS_CERT`/`HTTPS_KEY` pointing at missing files; quote or CRLF damage in `.env` |
| *Port in use* after a restart | The old process hasn't let go yet; wait ~6 seconds and start again |
| Room PCs can't connect | `LOCAL_SERVER_HOST=0.0.0.0`, `ACCESS_TOKEN` set, firewall *Allow* given |
| Cameras black on room PCs only | `CAMERA_STREAM_LAN=true` and its password; the MediaMTX firewall prompt |
| Cameras "need password" | Expected after a move: re-enter them (step 3) |
| Players' screen on the wrong monitor | Kiosk setup (Ctrl+Shift+K) → **Choose the players' screen again** |
| Anything odd on a room PC | Setup → **Show the log file**: `%APPDATA%\ScreenGOD Kiosk\kiosk.log` |

Deleting `%APPDATA%\ScreenGOD Kiosk\kiosk.json` resets a kiosk to first-time setup.
