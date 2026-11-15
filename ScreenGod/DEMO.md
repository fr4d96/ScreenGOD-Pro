# ScreenGOD demo mode

A hosted copy that a prospective buyer can try in a browser, with no venue hardware.
Three invented sample rooms, a simulated camera feed, pretend lights and relay boards,
and about fifteen made-up finished games for the leaderboard and the workbook export.

## Start it

Run it from `ScreenGod/`. `DEMO_EXPIRES` is required, as `YYYY-MM-DD`:

```
# macOS / Linux
DEMO_EXPIRES=2026-12-31 npm run demo

# Windows (PowerShell)
$env:DEMO_EXPIRES = "2026-12-31"; npm run demo
```

`npm run demo` sets `DEMO_MODE=1` and starts the app. To serve other people, also set
`LOCAL_SERVER_HOST=0.0.0.0` and `ACCESS_TOKEN=<passphrase>` (the server refuses to listen
on the network without a token). Send the link as `https://<host>:4173/rooms.html?token=<passphrase>`.
If the real ScreenGOD runs on the same PC, give the demo its own `LOCAL_SERVER_PORT`.

Demo mode does not read `.env` (so no Home Assistant, camera or relay settings are ever loaded)
and never writes one. Port, host and token come from the real environment.

The first start builds `demo-data/` from the committed seed in `seed/demo/`. It never touches
`data/`. `demo-data/` is not committed.

## Expiry

`DEMO_EXPIRES` is the last day the demo works, in the server's local time.

- Missing, malformed or already in the past: the server refuses to start and says why.
- The date passes while it is running: every web page and WebSocket connection is refused
  with a "This demo has expired" page, and open sessions are closed within a few seconds.
- Extend it by setting a later date and restarting.

## Reset

```
npm run demo:reset
```

Stop the demo first. This deletes `demo-data/` and rebuilds it from the seed, so sessions,
history and anything a visitor changed are gone. Sample game dates are moved forward on each
build so the newest is always recent. The script refuses any folder not named `demo-data`.

To change the sample content, edit `demo/demoCatalog.js` and run `node demo/buildSeed.js`
(needs ffmpeg for the intro videos), then `npm run demo:reset`.

## Guided tour

Demo mode adds a click-through tour to the real pages (rooms, game console, command centre,
leaderboard). It has 20 steps in five chapters: Rooms (2), Run a game (10), Cameras and relays (4),
Command centre (2), Leaderboard and export (2). Each step has a large card next to the control it is
about, with the rest of the page dimmed and a pulsing yellow ring on the target. The visitor does the
real action (Start, send a hint, release a lock) and the tour moves on; steps that only explain use Next.
Nothing is auto-clicked, and Export is described, not pressed.

- It starts by itself on a visitor's first page. **Skip tour** stops it and remembers. The yellow
  **Guided tour** tab under the DEMO badge resumes it (or restarts it once finished).
- `?tour=1` on any page restarts it; `?tour=0` turns it off.
- Progress is kept in the browser (`localStorage`, key `screengod.demoTour.v1`), so it carries across
  pages. On a page the step does not belong to, the card offers a button that goes there.
- Start opens the guest display as a pop-up. A step before Start tells the visitor to allow pop-ups
  and offers an **Open the guest display** button. If the browser blocks the pop-up the card says how to
  allow it and offers the same button.
- How it is served: `demo/tour.js` (script and styles in one file) is added by a tag that
  `demoMode.injectTour` puts in beside the DEMO badge, and is served from the demo-only route
  `/demo-tour.js`. No page is edited. It is never added to the guest display or a `?preview=1`
  page, and it does nothing inside an iframe. With `DEMO_MODE` unset none of this exists.
- If a page's controls change, update the selectors in the `STEPS` list at the top of `demo/tour.js`;
  `demo/tour.test.js` checks the list's shape.

## What is fake

Swapped for in-memory fakes where `main.js` builds them, so no request can leave for a venue:

- Home Assistant: pretend lights and plugs. Switching, dimming, colours and effects work and are logged.
- Relay boards: the real relay service, driving pretend boards. Locks and doors toggle and report state.
- Cameras: no MediaMTX, no Foscam. Every camera shows an animated "Simulated camera" picture
  drawn in the browser. PTZ and presets succeed; recordings count time but save nothing.

As a backstop, the server also refuses any outbound network connection that is not to this machine.

## What is locked

Refused by the server with a message shown in the page:

- Saving, importing or uploading clue files, translations, media and documents.
- Creating rooms or editing a room's description.
- Updates ("Restart & update") and update checks.
- Backups and restore.
- Editing camera, relay, lights, plugs, Home Assistant links or any connection setting, and the AI assistant.

Everything for running a game works: the clock, hints to the guest display, intro, the
escaped and failed screens, relays, lights and effects, session records, the leaderboard and
the `.xlsx` export. The native app menu (file dialogs) is removed.

## Not covered

The demo has no admin password and is not a security boundary: host it behind `ACCESS_TOKEN`
and an expiry date, and treat anything a visitor does inside the demo as public.
