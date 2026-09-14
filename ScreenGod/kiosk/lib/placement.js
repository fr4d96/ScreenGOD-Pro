// Where a guest display window goes when a page asks for one.
//
// A small copy of the server app's displayPlacement.js rather than a shared
// import: this app is built and shipped on its own, and must not depend on
// where files sit in the ScreenGOD repository.
//
// One deliberate difference. ScreenGOD's own console treats the PRIMARY monitor
// as "where the console is". A kiosk can be dragged anywhere, so the console is
// whichever monitor the kiosk window is actually on.

"use strict";

// The monitor a guest display belongs on: the first that is not the console's.
// Null when there is only one, which means "a normal window, not fullscreen" -
// a fullscreen guest screen on the only monitor would cover the console that
// asked for it.
function guestDisplay(displays, consoleDisplayId) {
  return (displays || []).find((display) => display.id !== consoleDisplayId) || null;
}

// The room a display URL is showing, or null.
function displayRoom(url) {
  try {
    const parsed = new URL(url);
    if (parsed.pathname !== "/secondWindow.html") return null;
    return parsed.searchParams.get("room");
  } catch {
    return null;
  }
}

module.exports = { guestDisplay, displayRoom };
