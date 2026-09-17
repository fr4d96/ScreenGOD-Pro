// Which room a guest display window is showing.
//
// A small copy from the server app's displayPlacement.js rather than a shared
// import: this app is built and shipped on its own, and must not depend on
// where files sit in the ScreenGOD repository. Which MONITOR a guest display
// goes on is lib/screens.js.

"use strict";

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

module.exports = { displayRoom };
