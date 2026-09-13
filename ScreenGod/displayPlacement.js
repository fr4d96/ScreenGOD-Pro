// Where the guest display window goes, and when to open it.
//
// Opening a room's console brings that room's guest screen up on the second
// monitor, fullscreen, ready for the players. With no second monitor nothing
// pops up - on a single-screen machine a fullscreen guest window would cover
// the console it was opened from.
//
// The decisions live here, away from BrowserWindow, so they can be tested
// without Electron. main.js does the moving.

// The monitor the guest screen belongs on: the first one that is not the
// primary. The primary is where the console is, so it never qualifies - which
// is also how "no second monitor" comes out as null.
function guestDisplay(displays, primaryId) {
  return (displays || []).find((display) => display.id !== primaryId) || null;
}

// The room a console URL is for, or null when the URL is not a console.
//
// Only this server's /index.html counts. A console without ?room= drives the
// active room, so that comes back as "" and the caller supplies the id.
function consoleRoom(url, origin) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.origin !== origin || parsed.pathname !== "/index.html") return null;
  return parsed.searchParams.get("room") || "";
}

// The room a guest window is currently showing, or null if it is showing
// nothing yet.
function displayRoom(url) {
  try {
    const parsed = new URL(url);
    if (parsed.pathname !== "/secondWindow.html") return null;
    return parsed.searchParams.get("room");
  } catch {
    return null;
  }
}

// True when a window already covers `display` exactly. Used to leave a guest
// screen that is already in place alone - re-applying fullscreen makes it
// flicker in front of the players.
function coversDisplay(bounds, display) {
  if (!bounds || !display) return false;
  const target = display.bounds;
  return (
    bounds.x === target.x &&
    bounds.y === target.y &&
    bounds.width === target.width &&
    bounds.height === target.height
  );
}

module.exports = { guestDisplay, consoleRoom, displayRoom, coversDisplay };
