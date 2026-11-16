<p align="center">
  <img src=".github/screengod-icon.png" alt="" width="128">
</p>

<h1 align="center">ScreenGOD</h1>

<p align="center">
  <strong>Game-master control software for multi-room escape venues.</strong>
</p>

<p align="center">
  <a href="https://exquisite-melba-457f8b.netlify.app"><strong>Website</strong></a>
  &nbsp;·&nbsp;
  <a href="https://exquisite-melba-457f8b.netlify.app/demo/"><strong>Interactive demo</strong></a>
  &nbsp;·&nbsp;
  <a href="manual/ScreenGOD-Manual.pdf">Game Master manual</a>
  &nbsp;·&nbsp;
  <a href="SETUP.md">Setup checklist</a>
  &nbsp;·&nbsp;
  <a href="#getting-started">Getting started</a>
</p>

<p align="center">
  <a href="https://exquisite-melba-457f8b.netlify.app">
    <img src=".github/website-hero.png" alt="The ScreenGOD website: a live miniature console beside the headline Every room. Every clock. One screen." width="860">
  </a>
</p>

One server PC runs every room at once — clocks, hints, guest screens, camera walls,
maglocks and doors — and every console, display and tablet in the building is a client
of it.

ScreenGOD replaces the usual pile of per-room tooling (a local app on each console, a
browser tab for the cameras, a vendor utility for the relay boards, a spreadsheet for
results) with a single authoritative server and a set of thin clients that all speak the
same protocol.

| | |
|---|---|
| **Server + console** | Electron 34 · Node 22 · `ScreenGod/` (v3.2.9) |
| **Room PC client** | Electron kiosk · `ScreenGod/kiosk/` (v1.1.3, versioned separately) |
| **Transport** | HTTP + WebSocket, LAN or Tailscale — no remote desktop, ever |
| **Video** | Home Assistant WebRTC, or Foscam RTSP → bundled MediaMTX → WebRTC/WHEP |
| **Ships as** | Unsigned Windows portable `.exe`, published by GitHub Actions |

> [!NOTE]
> **Running a room?** The Game Master manual is
> [`manual/ScreenGOD-Manual.pdf`](manual/ScreenGOD-Manual.pdf): running a game, hints,
> cameras and recordings, locks and doors, issues and to-dos, inventory, clue files and backups, with screenshots. New game masters start
> with the shorter [`manual/ScreenGOD-New-Starter-Guide.pdf`](manual/ScreenGOD-New-Starter-Guide.pdf).
> This README is for the people who build and maintain ScreenGOD.

---

## Contents

- [What it does](#what-it-does)
- [Website and demos](#website-and-demos)
- [Design constraints](#design-constraints)
- [Architecture](#architecture)
- [The three things you install](#the-three-things-you-install)
- [Subsystems](#subsystems)
- [Access control](#access-control)
- [Getting started](#getting-started)
- [Running at a venue](#running-at-a-venue)
- [Repository layout](#repository-layout)
- [Testing](#testing)
- [Releasing](#releasing)
- [Documentation map](#documentation-map)

---

## What it does

A game master sits at a console — on the server PC, on a room PC, on a laptop across town,
or on an iPad — and from that one page can:

- **Brief the team** from the console's **Rules** button: the escape room rules, read out before they go in.
- **Run the clock** for a room: start, pause, add or remove time, and finish a game.
- **Send hints** to the players' screen, from a per-room clue board with images, text and audio,
  with each puzzle's solution one **i** button away.
- **Watch and steer the cameras**, up to four per room, with pan/tilt/zoom, and record any of
  them to the server PC on demand.
- **Fire the relays**: release a maglock, open an egress door, with the safety rules that
  distinguish the two — up to two relay boards per room.
- **Set the mood**: sound effects, Thunder, Mine lights and a Cleaning light from the console's
  Special Effects page, driving the room's Home Assistant bulbs and smart plugs.
- **Drive the guest display**: intro video, background music, volumes, the escaped/failed screen.
- **Record the game**: team, staff, result, true active-play duration, every hint that actually
  reached the players — as a durable session record, a leaderboard, and a styled `.xlsx` workbook.
- **Watch every room at once** from the command centre: a camera grid plus a live guest-display
  preview per room, click any room to drop into its real console.
- **Run seasonal versions of a room**: assign a clue file such as `Jackpot Halloween.json` and the
  room switches its hints, intro video, sound, music, console theme, colour, the figure walking
  the console's time bar, and whether its special effects run, in one step.
- **Keep the venue running**: report and resolve room faults, keep a to-do list per room and
  venue-wide, count each room's spare parts, and back everything up nightly.

## Website and demos

There are three ways to show ScreenGOD to someone who has never seen it, from "send a
link" to "let them drive the real thing". None of them touches a venue.

| | What it is | Where | Needs a server? |
|---|---|---|---|
| **Website** | The public product page | [exquisite-melba-457f8b.netlify.app](https://exquisite-melba-457f8b.netlify.app) · [`website/`](website/) | No, static files |
| **Interactive demo** | A simulation of the console, embedded in the website | [`/demo/`](https://exquisite-melba-457f8b.netlify.app/demo/) · [`website/demo/`](website/demo/) | No, runs in the browser |
| **Hosted demo mode** | The real ScreenGOD with simulated hardware | `npm run demo` · [`DEMO.md`](ScreenGod/DEMO.md) | Yes, a PC you run |

<p align="center">
  <a href="https://exquisite-melba-457f8b.netlify.app/demo/">
    <img src=".github/demo-console.png" alt="The interactive demo: the game console for a sample room, with a running clock, a hint on the guest display and the relay bar" width="860">
  </a>
</p>

### The website

[`website/`](website/) is a single static page with no build step and no dependencies: open
`website/index.html`, or serve the folder from any static host. It makes no network
requests; the only outside link is the customer's Google Maps page.

- **What it says** is limited to what this README supports. No pricing, statistics or
  testimonials.
- **The contact button** is built from one constant, `CONTACT_EMAIL`, at the top of
  [`website/site.js`](website/site.js).
- **Motion** switches off for visitors who ask their browser for reduced motion.

### The interactive demo

[`website/demo/`](website/demo/) rebuilds the Rooms page, the game console, the command
centre and the leaderboard from the product's own markup and stylesheets, so it looks like
ScreenGOD, but it loads none of the product's scripts. Behaviour is a small simulation in
[`demo.js`](website/demo/demo.js) over three invented sample rooms.

- A **guided tour** (19 steps) starts only when the visitor presses **Start guided tour**,
  and can be stopped and resumed.
- A visitor's own game appears on the leaderboard but is left out of the summary figures.
- Controls outside the demo's scope show "Not part of this demo".

When the product's styling changes, copy the changed files from `ScreenGod/styles/` into
`website/demo/styles/` to keep the two in step.

### Publishing the website

The site is hosted on Netlify by drag and drop. To update it, open the project's
**Deploys** page and drag the **`website` folder** onto it.

> [!CAUTION]
> Drag `website/`, never the repository folder. A drag uploads everything inside it,
> including files Git ignores: the product's source and `ScreenGod/data/` (real sessions,
> staff and clue files with puzzle solutions) would become public.

### Hosted demo mode

`DEMO_MODE=1` starts the real server with three sample rooms and in-memory stand-ins for
Home Assistant, the relay boards and the cameras. It reads no `.env`, keeps its data in
its own `demo-data/` folder, and refuses any outbound connection that is not to the
machine itself.

```bash
cd ScreenGod
DEMO_EXPIRES=2026-12-31 npm run demo     # required: the last day the demo works
npm run demo:reset                       # restore the sample data between visitors
```

Every page carries a DEMO badge, and the venue's name and logo are swapped for ScreenGOD's.
The rooms, console, command centre and leaderboard pages also load a 20-step guided tour. Clue and media saves, uploads, room edits, updates, backups
and hardware settings are refused. [`DEMO.md`](ScreenGod/DEMO.md) covers expiry, serving
it to someone outside the building, and what is locked.

## Design constraints

Three decisions shape everything else, and they are worth stating up front because most of
the codebase follows from them.

**1. Remote access must never be able to disturb a running game.** Remote desktop tooling
(RDP, VNC, AnyDesk) is structurally disqualified: that class of tool is known to blank or
redirect a machine's physical monitor the moment someone connects, which would kill the
in-room screen exactly when it matters. ScreenGOD instead makes remote control a *web page*
talking the same WebSocket protocol as a LAN client. The guest display is never in the
remote operator's data path, so it cannot be hijacked.

**2. On-site operation has zero internet dependency.** The LAN path is the primary path;
Tailscale remote access is strictly additive. Internet downtime cannot stop a game.

**3. The guest screen is state-synced, not streamed.** A countdown with text and an image
does not need video encoding. The display page receives events over a WebSocket and renders
locally — sharp, cheap, and low-latency, where a video stream would be none of those. A
consequence that recurs throughout the code: *a preview is a mirror*. Preview copies of the
display page never report state back, or a preview would start the clock.

## Architecture

```mermaid
flowchart TB
  subgraph SERVER["Server PC — ScreenGOD-server.exe"]
    MAIN["Electron main process<br/>main.js"]
    SRV["HTTP + WebSocket server<br/>server/localServer.js"]
    ROOMS[("data/rooms/&lt;id&gt;/<br/>clues · config · relay · cameras · history")]
    MTX["MediaMTX<br/>RTSP → WebRTC"]
    MAIN --> SRV
    SRV <--> ROOMS
    MAIN --> MTX
  end

  subgraph CLIENTS["Clients — all equal, all over HTTP/WS"]
    CON["Game console<br/>index.html"]
    DISP["Guest display<br/>secondWindow.html"]
    CMD["Command centre<br/>command.html"]
    ADMIN["Rooms admin<br/>rooms.html"]
  end

  subgraph HW["Room hardware"]
    CAM["Foscam cameras<br/>RTSP :554"]
    REL["LonHand relay boards<br/>TCP :8899 / HTTP :80"]
    HA["Home Assistant"]
  end

  SRV <--> CON
  SRV <--> DISP
  SRV <--> CMD
  SRV <--> ADMIN
  CAM --> MTX
  MTX -.WHEP.-> CON
  MTX -.WHEP.-> CMD
  HA -.WebRTC.-> CON
  MAIN <--> REL
  MAIN <--> HA
```

The Electron main process is a **host**, not a privileged client. Since the cutover to the
web server there is no `preload.js` and no Electron IPC path: the app's own windows load
`index.html` over HTTP and talk WebSocket exactly like a browser on another machine
(`webShim.js` builds the client-side API objects). One code path serves local and remote,
so a bug fixed for one is fixed for both.

**Rooms are isolated by construction.** Every request and every socket is scoped to a room
id. Media URLs are `/media/<roomId>/<path>` and resolve only inside that room's folder; a
room's entire state lives in `data/rooms/<id>/` and is copyable to another machine as a
self-contained unit. The static file server is an explicit allow-list, not a directory
mount — `node_modules`, `package.json` and `.env` are not reachable.

## The three things you install

| | File | Where | Notes |
|---|---|---|---|
| **Server** | `ScreenGOD-server.exe` | One venue PC | Portable, no install. Runs the server, the rooms, MediaMTX and the local console. |
| **Room client** | `ScreenGOD-room.exe` | Room PCs, display PCs, operator laptops | A kiosk window onto the server — no address bar, no tabs, no browser warnings. Also `.dmg` for Apple silicon. |
| **Tablet** | — | iPad | Safari → Share → *Add to Home Screen*. No app needed. |

The kiosk **never needs updating when ScreenGOD changes**: it only knows the server's
address, and every page and fix arrives from the server. That is why it carries its own
version, and why most releases ship a byte-identical `ScreenGOD-room.exe`. See
[`ScreenGod/kiosk/README.md`](ScreenGod/kiosk/README.md) for setup, keyboard shortcuts and
players'-screen assignment.

## Subsystems

### Rooms
Each room owns its clue board, config, relay map, camera list, language files and history.
One machine's local Electron windows follow an **active room** (`ACTIVE_ROOM`, or the last
one chosen on the Rooms admin page) while the server continues to serve every other room to
the network.

### Clue files, seasons and themes
A room can hold several clue files — `Jackpot.json` and `Jackpot Halloween.json` — and plays
the one assigned on the Rooms page. A clue file may carry a **settings record** beside its
hints:

```json
{
  "settings": { "theme": "halloween", "accent": "#ff7f1f",
                "video": "...Halloween...Video.mp4", "sound": "HalloweenSound.mp3" },
  "containers": [ "...the hints..." ]
}
```

Assigning the file applies the record — console theme, theme colour, intro video, sound effect,
music, the time bar's walking figure and the Special effects switch — and assigning a file
without one puts back what the room had. A plain list of
hints is still a valid clue file; only `server/room.js` opens clue files, and it reads both
shapes. The Rooms page edits all of it without touching JSON: **Settings** picks the record's
values from the files actually in the room folder, **New file** can start as a copy of another
clue file's hints, and **Edit hints** opens `hints.html` — the console's own clue board, not
live, on any clue file of the room.

**Solutions.** Each clue section has an **i** button showing that puzzle's solution, so a new
game master can check an answer mid-game. `data/` never ships, so the GH, JP and POW solutions
travel in the exe as `seed/puzzle-solutions.json` and are added once per room at boot — never
over a solution already written, and one staff delete on purpose stays deleted.

**Themes** (`styles/seasonal.css`, decorations in `styles/<theme>/`) are code: a name in
`ROOM_THEMES` in `server/room.js` plus a block of token overrides. **The theme colour** is
data: one `#rrggbb` from which `control_section/accentColor.js` derives the accent shades,
button text, panel backgrounds, borders and hint cards, with contrast tested for every preset.

### Cameras
Up to four Foscams per room. Identity (name, address, ports) lives in the room folder with
no secrets, so a room copies cleanly; **passwords live separately**, encrypted with
`safeStorage` (Keychain / DPAPI) under the user-data folder, because those keys are bound to
one machine and account. A copied room therefore arrives with its cameras *defined and
needing passwords* — visible and fixable — rather than silently failing to authenticate.

Passwords are decrypted only in the main process, only when the MediaMTX config is
generated; the assembled RTSP URL is never stored. Streams are **loopback-only by default** —
this carries live video and microphone audio of people locked in a room, so exposing it to
the LAN requires a password, and the app refuses to write a network-bound config without one.

A camera can instead **stream from Home Assistant** — how Tapo cameras join, with pan/tilt
and a presence badge discovered from HA — so not every picture goes through this machine's
MediaMTX. At the venue every camera now streams this way, over WebRTC negotiated through HA's
websocket. Each tile asks HA about its own entity only and the answer is cached for a minute,
shared by tiles starting together; a tile HA could not answer for retries on a 5 → 30 s
backoff instead of sitting on Error, and the console's **↻** button reconnects the whole wall. Any tile can be rotated 90/180/270° (the pan/tilt pad follows the rotation), and
every disconnect is written to `data/camera-disconnects.log` with when, why and for how long.
A picture only counts as frozen when no new frames arrive, not merely when the playback clock
stops.

### Relays
LonHand boards, one per room with an optional **second board**, driven directly so nobody alt-tabs to a vendor utility
mid-game. Every channel is typed `lock` or `door`, and that type is enforced, not decorative:
a `door` channel — an egress a person walks through — is gated by an explicit safety check,
and a channel whose id starts `door.` may not be re-typed as a lock. On startup each board is
asserted to its configured resting state, so a restart leaves the rooms in a known
configuration rather than wherever the last power cut left them.

### Sessions, leaderboard and analytics
Every game produces one structured record: team, staff, result, accurate active-play
duration, overtime, and the ordered list of hints that actually reached the players. Surfaced
as a leaderboard and analytics view in the console, and exported to `data/ScreenGOD_Data.xlsx`
on the server PC — after every finished game, and on demand from the leaderboard's Export
button. The workbook opens on a **Summary** sheet (the leaderboard's stat tiles and a by-room
table), then the raw Game Sessions, Hint Events and Staff, the Leaderboard, Analytics and
**Most Used Clues** (every clue, ranked within its room). It is styled in ScreenGOD's dark and
gold (`storage/workbookStyle.js`), but no value, header or row number moves for the styling —
a GM's VLOOKUPs point at them. The first export of each day keeps the previous workbook as
`ScreenGOD_Data_YYYY-MM-DD.xlsx`.

### Languages
A room's translation is a **code** (`nl`), not a file path — so the console can show
"Nederlands", list what a room actually has, and let a remote operator switch language
mid-shift without browsing a folder of photos and MP3s. **+ Add** beside the language dropdown
adds one, either from a translation file or typed hint by hint in an editor that keeps a draft.

### Issues, to-dos and inventory
Game masters **report room faults** from the console and resolve them with a note of what was
fixed; the Rooms page shows each room's open count. A **to-do list** (`todoPanel.js`,
`todoRoomsPanel.js`) holds jobs per room and venue-wide, with optional deadlines; any GM can
add, tick and delete, deleted items are kept, and the lists live in `data/todos.json`. **Inventory** (`inventory.html`) tracks
props, spares and equipment per room, with low-stock alerts and a venue-wide "last reviewed"
date that reminds when the next review is due.

### Lights and special effects
A room's Home Assistant bulbs and smart plugs are switched and dimmed from the console's
**Lights** panel, where **Configure** (admin) picks which ones belong to the room. The Game
history box flips to a **Special Effects** page:

- **Sounds** — creepy laugh, ghost moan, knocking, scratching — looping through the room's
  speakers at its sound-effects volume.
- **Thunder** plays the room's `Thunder.mp3` and flashes the light strip on each clap; it rests
  in storm blue.
- **Mine lights** flicker the room's bulbs, each with its own on/off and min/max brightness.
- **Cleaning** turns every light on full for a reset; **Reset lights** puts them back to normal.
- **Stop all** ends every sound and effect at once.

A clue file's **Special effects** switch turns the room's effects on or off with the season,
and switching it on starts Mine lights on the bulbs that are lit. Only the server PC starts
Mine lights by itself, so a second copy of ScreenGOD (a dev laptop, say) does not fight the
venue's over the same bulbs. Sounds and Thunder play through the players' screen, so the room
PC has to be running.

The **AI Assist** drawer (the Base44 support agent) is **hidden since 2.9.0**: its handlers and
saved settings are untouched, and it comes back by removing `style="display: none"` from its
console button in `index.html` and `hidden` from its settings group in `rooms.html`.

### Backups
A **daily** local backup of room state at 03:00, with restore from the Rooms admin area
(`backup/`). Media is not backed up by ScreenGOD - the venue syncs the whole ScreenGOD folder to
Google Drive. A restore relaunches the app so it comes up
on the restored data.

### Bookings
Optional: ScreenGOD reads the day's bookings from a Google Sheet via a service account, so
the Start Game dialog offers a dropdown instead of the GM typing a team name. The sheet stays
private — the robot account sees only that one sheet. See
[`ScreenGod/BOOKING_SHEET_SETUP.md`](ScreenGod/BOOKING_SHEET_SETUP.md).

### Updates
The server PC checks GitHub Releases and reports a newer version on the Rooms admin page's
**Update** tab. Installing it is an admin action, refused while any room has a game running:
the new `ScreenGOD-server.exe` is downloaded and checked against `SHA256SUMS`, then
**Restart & update** quits ScreenGOD and hands the swap to a small PowerShell script
(`server/applyUpdate.js`), because Windows will not overwrite a running exe. The old exe is
moved to `data/backup/`, never deleted, and a failed swap starts it again; everything is
logged to `data/update/apply-update.log`. Room PCs are not touched — they load every page from
the server. With no update repo configured, the tab says update checking is off rather than
"up to date", which would be a claim nothing had checked.

### Settings
The Rooms admin page's **Settings** tab holds what used to mean editing `.env` on the server
PC: Home Assistant's address and token, camera streaming, the update repo and token, backups
and startup. Each value falls back to `.env` field by field, so an install that never opens
the tab behaves as before, and secrets are stored encrypted with `safeStorage`. The server's
port, host, access token and certificates stay in `.env` only, because a wrong value set from
the page would lock you out of the page that fixes it.

## Access control

Two secrets with deliberately opposite properties, plus an approval queue.

| | `ACCESS_TOKEN` | `ADMIN_PASSWORD` |
|---|---|---|
| **Means** | "You may operate a room" | "You may change what a room *is*" |
| **Stored?** | Long-lived cookie — a kiosk survives a reboot | **Never.** No cookie, no storage, no file |
| **Lives in** | The browser | Server memory, keyed to one WebSocket |
| **Ends when** | You sign out | Reload, tab close, server restart, or 15 idle minutes |
| **Loopback** | Trusted by default | **Not** trusted — being on the server PC grants nothing |

The server refuses to bind anything other than loopback unless `ACCESS_TOKEN` is set: the
token also gates the media upload endpoint, which is a remote file write if left open. Before
signing in, a browser can reach only the sign-in page, its theme stylesheet and fonts, the
icons and the PWA manifest (`isPublicAsset` in `server/localServer.js`).

Admin actions split into two kinds:

- **Asks for the password, then proceeds** — create a room, set its music or video, assign a
  clue file or edit its settings, save Home Assistant links. The server refuses, the UI turns that refusal into a
  prompt and retries the same call. Small immediate decisions ("play this video tonight")
  gain nothing from a queue.
- **Goes through approval** — saving an edited clue board, and every deletion. An operator's
  work is saved as a **proposal** in the room's `pending/` folder for an admin to approve or
  reject. A GM fixing a typo mid-shift keeps their work; it just doesn't become the room's
  reality unreviewed. This holds even for someone already unlocked, so the queue stays a
  complete record of what changed. A queued clue board records **which clue file** it was made
  for, and approving it writes there — not to whatever file the room is playing by then.

Everything that *runs* a game — timer, hints, clue state, cameras, PTZ, history, documents,
volumes — is unaffected by admin.

**HTTPS** is supported and recommended for LAN use (`HTTPS_CERT` + `HTTPS_KEY`, typically via
`mkcert`). Set both or neither: with only one set, ScreenGOD refuses to start rather than
quietly serving plain HTTP.

## Getting started

Requires **Node 22** (developed on v22.18.0).

```bash
cd ScreenGod
npm install
npm start
```

Copy `ScreenGod/.env.example` to `ScreenGod/.env` and fill in what you need — it is the
reference for every setting and explains the reasoning behind each one. On a packaged build
with no `.env` anywhere, one is **generated** beside the exe with a fresh admin password,
shown once on that run; a fresh install that silently had no protection at all was the worse
alternative.

Useful scripts, all from `ScreenGod/`:

```bash
npm start              # run the server + console
npm run kiosk          # run the room-PC kiosk from source
npm test               # the full suite (node --test)
npm run build          # ScreenGOD-server.exe   (electron-builder)
npm run build:kiosk -- --win --x64   # ScreenGOD-room.exe
```

## Running at a venue

1. Give the server PC a **fixed IP** (a DHCP reservation).
2. Put `ScreenGOD-server.exe` in its own folder; `.env` and `data/` live beside it and
   survive updates.
3. Set `ACCESS_TOKEN` and `LOCAL_SERVER_HOST=0.0.0.0` so room PCs can reach it, and
   `ADMIN_PASSWORD` to protect configuration.
4. Install `ScreenGOD-room.exe` on each room PC and display PC, point it at the server once.
5. Allow the app through **Windows Firewall** on first launch. The portable build
   deliberately unpacks to a fixed `%TEMP%\ScreenGOD` so that one *Allow* keeps working
   across launches and versions — see [`ScreenGod/README.md`](ScreenGod/README.md) for why,
   and for the one-copy-per-PC rule that follows from it.
6. Set `START_IN_TRAY=true` in the **server PC's** `.env` only, and put a shortcut to the exe
   in its Startup folder (Win+R → `shell:startup`). ScreenGOD then boots with no window, just
   its icon in the tray by the clock.

**The server lives in the tray.** Closing the console with X hides it; the server keeps
running. **Click the tray icon** to bring the console back; **Quit ScreenGOD** on the tray icon
is the only way to stop it. Don't open the exe a second time to get the console back: the app
hands a second launch over to the running copy, but the portable launcher has already emptied
`%TEMP%\ScreenGOD` by then (see [`ScreenGod/README.md`](ScreenGod/README.md)).
Leave `START_IN_TRAY` off on the office PC and laptops, where someone opening the app expects
to see it.

Remote operators join the venue's tailnet; on-site clients always use the LAN address
directly and never touch the internet.

## Repository layout

```
ScreenGod/
├── main.js                  Electron host: windows, env bootstrap, hardware services
├── tray.js                  Tray icon: Open Console / Quit ScreenGOD
├── webShim.js               Client-side API over the WebSocket (the only transport)
├── index.html               Game master console
├── rooms.html               Rooms admin: create, activate, approve, update, issues, clue files
├── hints.html               Edit hints: one clue file's board, not live
├── command.html             Command centre: every room at once
├── secondWindow.html        Guest-facing display
├── inventory.html           Per-room props, spares and equipment
├── leaderboard.html         Every room's leaderboard at once
│
├── server/                  HTTP+WS server, rooms, auth, timers, updater, TLS
├── backup/                  Daily local and weekly Drive backups, restore
├── control_section/         Console UI modules (timer, cameras, relay, leaderboard, …)
├── clues_section/           Clue board model and rendering
├── styles/                  theme.css tokens, seasonal.css themes, per-theme decorations
├── camera/                  Foscam PTZ, MediaMTX config and process supervision
├── relay/                   LonHand protocol, TCP + HTTP drivers, config, startup assert
├── ipc/                     Request handlers shared by every transport
├── analytics/               Sessions, staff, analytics
├── storage/                 Session store, Excel export and its styling
├── settings/                Settings-tab values, with .env as the fallback
├── seed/                    Puzzle solutions added once at boot; seed/demo/ holds the demo rooms
├── demo/                    Hosted demo mode: fakes, network guard, badge, guided tour
├── automation/              Home Assistant client and UI
├── kiosk/                   The room-PC app — its own Electron project and version
├── scripts/                 Soak tests, benchmarks, vendor checks
├── test/                    Cross-cutting tests (unit tests sit beside their modules)
└── data/rooms/<id>/         Per-room state: clues, config, cameras, relay, history

manual/                      Game Master manual and New Starter Guide (HTML → PDF)

website/
├── index.html               The public product page (site.css, site.js beside it)
├── assets/                  Site-only artwork
└── demo/                    The interactive demo: a simulation built on the product's styles
    ├── index.html           Rooms, console, command centre and leaderboard in one page
    ├── demo.js              The simulation and the guided tour
    ├── demo-data.js         Three invented sample rooms
    └── styles/              A copy of ScreenGod/styles/, scoped to the demo
```

## Testing

```bash
cd ScreenGod && npm test
```

96 test files (about 1,450 tests) run under `node --test`, most sitting directly beside the module they cover.

> **Test on Windows.** CI runs the suite on `windows-latest` — and only on a push to
> `release`; pushing `main` or a branch runs nothing. The venue is a Windows venue. A green run on macOS is encouraging, not proof — path handling, `safeStorage` and
> the packaging tests are exactly where the two diverge.

A release will not publish a failing suite: the workflow runs `npm test` before it builds.

## Releasing

Work flows **branch → `main` → `release`**. `main` is the integration branch; `release` is a
deliberate promotion, not a train that leaves on every commit — the venue must never track a
branch that is still being worked on.

1. Merge the feature branch into `main`.
2. Bump `version` in `ScreenGod/package.json` and commit it as **`ScreenGOD: X.Y.Z`**.
3. `git push origin main:release`.

The version is the gate: the tag comes from `package.json`, and pushing to `release` without
a bump **fails the build loudly** rather than silently replacing what a venue already has.
[`.github/workflows/release.yml`](.github/workflows/release.yml) then runs the tests, builds
both exes on Windows, and publishes `ScreenGOD-server.exe`, `ScreenGOD-room.exe` and a
`SHA256SUMS` in `sha256sum`'s own format so a staged download verifies with standard tools.
When nothing under `kiosk/` changed, the previous release's `ScreenGOD-room.exe` is reused
byte for byte. Write the release notes for the venue, not for developers: what changed, what
staff will notice, and anything they must do first — `.claude/skills/release-notes` has the
house style. A green build is not proof the exe starts: open the new server exe once before
updating the room PCs.

Both exes are **unsigned**: SmartScreen warns on Windows (*More info → Run anyway*), and
macOS needs *right-click → Open* the first time.

## Documentation map

The planning documents are written as reasoning, not changelogs — they record why each
decision was taken and what was measured. Read the relevant one before changing a subsystem.

| Document | Covers |
|---|---|
| [`SETUP.md`](SETUP.md) | **Setup checklist**: a new server (or moving to one) and every room PC |
| [`PLAN.md`](ScreenGod/PLAN.md) | **Source of truth.** Multi-room architecture, phases 0–8, progress log |
| [`CAMERA_PLAN.md`](ScreenGod/CAMERA_PLAN.md) | Camera pipeline, MediaMTX, credential split |
| [`RELAY_PLAN.md`](ScreenGod/RELAY_PLAN.md) | LonHand boards, protocol, channel safety model |
| [`LEADERBOARD_PLAN.md`](ScreenGod/LEADERBOARD_PLAN.md) | Sessions, analytics, leaderboard design |
| [`LEADERBOARD_INTEGRATION.md`](ScreenGod/LEADERBOARD_INTEGRATION.md) | How it landed in the console |
| [`BREAK-TEST-FINDINGS.md`](ScreenGod/BREAK-TEST-FINDINGS.md) | Adversarial testing and what it proved sound |
| [`BOOKING_SHEET_SETUP.md`](ScreenGod/BOOKING_SHEET_SETUP.md) | Google service account, step by step |
| [`DEMO.md`](ScreenGod/DEMO.md) | Hosted demo mode: starting it, expiry, reset, what is simulated and locked |
| [`ScreenGOD-Manual.pdf`](manual/ScreenGOD-Manual.pdf) | **The Game Master manual** — how to run a room, for staff |
| [`ScreenGOD-New-Starter-Guide.pdf`](manual/ScreenGOD-New-Starter-Guide.pdf) | The cut-down manual for a new game master's first shifts |
| [`manual/README.md`](manual/README.md) | How both manuals are built and how to rebuild the PDFs |
| [`kiosk/README.md`](ScreenGod/kiosk/README.md) | Room-PC app: install, setup, shortcuts, logs |
| [`ScreenGod/README.md`](ScreenGod/README.md) | Dev setup and the Windows firewall / portable-path story |

---

<sub>Private venue software. Not licensed for redistribution.</sub>
