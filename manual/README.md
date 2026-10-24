# ScreenGOD Game Master Manual

`ScreenGOD-Manual.pdf` is built from `manual.html` using the Electron already in `../ScreenGod`.

Rebuild the PDF (run from `ScreenGod/`):

    MANUAL_SRC=../manual/manual.html MANUAL_OUT=../manual/ScreenGOD-Manual.pdf npx electron ../manual/build-pdf.js

## New Starter Guide

`ScreenGOD-New-Starter-Guide.pdf` is a cut-down version for new game masters, built from `new-starter.html`. It covers the features and how to run and end games, and leaves out admin settings and room setup. It shares the screenshots in `img/`. Its CSS is a copy of `manual.html`'s, so restyle both together.

    MANUAL_SRC=../manual/new-starter.html MANUAL_OUT=../manual/ScreenGOD-New-Starter-Guide.pdf MANUAL_FOOTER='New Starter Guide' npx electron ../manual/build-pdf.js

Written for ScreenGOD 2.8.2 (October 2026); updated for 3.0.0 (the to-do list, the Rules briefing, a shorter start-of-shift checklist, and the relay strip only), and for 3.2.4 (October 2026: the solution button, the time bar and players-screen clock, silent hints, Special effects and lights, and the dock icons). Chapter 14, "What that message means", is a staff-safe copy of the full manual's chapter 18: admin-only messages (Test connection results, the server PC) are left out, and fixes that need a manager say "tell your manager" instead. Update both when a message changes. It leaves out the Rooms page and Command centre screenshots on purpose: `rooms.jpg` and `command.jpg` show the layouts from before 2.8.0 and 2.8.2.

## Setup Checklist

`ScreenGOD-Setup-Checklist.pdf` is the repo's `SETUP.md` (a new server or moving to one, and every room PC) printed in the manual's style. `SETUP.md` is the source: `build-setup-html.js` turns it into `setup.html`, taking the CSS from `manual.html` and the version from `ScreenGod/package.json`, so never edit `setup.html` by hand. It only reads the Markdown that `SETUP.md` uses, and links to repo files print as their names. Rebuild after any change to `SETUP.md` (run from `ScreenGod/`):

    node ../manual/build-setup-html.js
    MANUAL_SRC=../manual/setup.html MANUAL_OUT=../manual/ScreenGOD-Setup-Checklist.pdf MANUAL_FOOTER='Setup checklist' npx electron ../manual/build-pdf.js

## Screenshots

Refresh the screenshots in `img/` with `capture.js`. It needs a local server on 127.0.0.1:4173 with `REQUIRE_AUTH_ON_LOOPBACK=false` set in that process's environment only, and it only opens panels, so it changes no data. Convert its PNGs to 1600px JPEGs in `img/`.

Written for ScreenGOD 2.2.4 (September 2026); updated for 2.7.2 (October 2026) - the 3-day learning plan and its quizzes were removed, as the manual now showcases ScreenGOD and how to set it up for a new venue. Updated for 3.0.0 (October 2026): camera recording and the Recordings panel, issues, the to-do list, the Rules briefing, the current Command centre and Rooms page, clue files with their themes and media, installing updates, and the server living in the tray. Updated for 3.2.4 (October 2026): the solution button, the time bar and players-screen clock, silent hint arrivals, Special effects, Mine lights and the Effects panel, the new clue file settings, Reset lights, and the dock icons. The Game Master manual no longer uses `rooms.jpg` or `command.jpg` either. Button labels and messages are quoted from the source, so re-check them after UI changes.
