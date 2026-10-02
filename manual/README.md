# ScreenGOD Game Master Manual

`ScreenGOD-Manual.pdf` is built from `manual.html` using the Electron already in `../ScreenGod`.

Rebuild the PDF (run from `ScreenGod/`):

    MANUAL_SRC=../manual/manual.html MANUAL_OUT=../manual/ScreenGOD-Manual.pdf npx electron ../manual/build-pdf.js

Refresh the screenshots in `img/` with `capture.js`. It needs a local server on 127.0.0.1:4173 with `REQUIRE_AUTH_ON_LOOPBACK=false` set in that process's environment only, and it only opens panels, so it changes no data. Convert its PNGs to 1600px JPEGs in `img/`.

Written for ScreenGOD 2.2.4 (September 2026). Button labels and messages are quoted from the source, so re-check them after UI changes.
