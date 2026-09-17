// Which monitor is the room console's, and which is the players' guest screen.
//
// A room PC has two screens: the Game Master's console and the TV in the room.
// The first time a console opens, the kiosk asks - the Game Master drags a small
// window onto the TV and presses a button - and remembers BOTH monitors.
//
// WHY MORE THAN THE MONITOR ID
//   Windows does not promise a monitor keeps its id. A TV power-cycled, an HDMI
//   cable moved to another port, or a reboot can each hand the same screen a new
//   one (PLAN.md Phase 4 records the same instability for ScreenGOD itself). So a
//   remembered monitor is matched by id first, then by its name, then by its
//   exact position and size.
//
// WHEN A SCREEN IS NOT RECOGNISED
//   Flo's rule: remember the console's screen, and whichever other screen is
//   there is the guest screen. A replaced TV, or the same TV under a new id,
//   just works. The same holds the other way round.
//
// Pure functions, no Electron: main.js passes in screen.getAllDisplays().

"use strict";

// What is kept about a monitor. Enough to recognise it again, nothing more.
function displayRef(display) {
  if (!display || display.id === undefined || display.id === null) return null;
  const b = display.bounds || {};
  return {
    id: display.id,
    label: typeof display.label === "string" ? display.label : "",
    bounds: { x: b.x | 0, y: b.y | 0, width: b.width | 0, height: b.height | 0 },
  };
}

function sameBounds(a, b) {
  return !!a && !!b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

// The current monitor a remembered one corresponds to, or null.
//
// A name only counts when exactly one monitor has it: two identical TVs share a
// model name, and guessing between them would be worse than not recognising
// either.
function findDisplay(ref, displays) {
  if (!ref || !Array.isArray(displays) || !displays.length) return null;

  const byId = displays.find((d) => String(d.id) === String(ref.id));
  if (byId) return byId;

  if (ref.label) {
    const byLabel = displays.filter((d) => d.label === ref.label);
    if (byLabel.length === 1) return byLabel[0];
  }

  return displays.find((d) => sameBounds(d.bounds, ref.bounds)) || null;
}

function firstOther(displays, notThis) {
  return displays.find((d) => !notThis || d.id !== notThis.id) || null;
}

/**
 * Works out where the console and the guest screen go right now.
 *
 * @param saved       sanitizeScreens() output
 * @param displays    screen.getAllDisplays()
 * @param primaryId   screen.getPrimaryDisplay().id
 * @returns {{console, guest, needsChoice, suggestion, changed}}
 *   console      the monitor the console belongs on
 *   guest        the monitor the guest screen belongs on, or null for none
 *   needsChoice  true when nobody has said which screen is the guest screen yet
 *   suggestion   where to put the "drag me" window when needsChoice
 *   changed      true when a remembered screen was not recognised and another
 *                was used instead - the caller saves the result
 */
function resolveScreens(saved, displays, primaryId) {
  const list = Array.isArray(displays) ? displays : [];
  const screens = saved || sanitizeScreens(null);
  const primary = list.find((d) => d.id === primaryId) || list[0] || null;

  let consoleDisplay = findDisplay(screens.console, list);
  let guestDisplay = findDisplay(screens.guest, list);
  let changed = false;

  // Both remembered screens now resolving to one monitor means something moved;
  // trust the console's match, and treat the guest as unrecognised.
  if (consoleDisplay && guestDisplay && consoleDisplay.id === guestDisplay.id) guestDisplay = null;

  if (!consoleDisplay) {
    // The guest screen is still known: the console is the other one.
    consoleDisplay = guestDisplay ? firstOther(list, guestDisplay) : primary;
    if (screens.console) changed = true;
  }

  const result = { console: consoleDisplay, guest: null, needsChoice: false, suggestion: null, changed };

  // One monitor: there is nowhere to put a guest screen that would not cover the
  // console. A computer that has said it has no guest screen gets none either.
  if (list.length < 2 || screens.noGuestScreen) return result;

  if (guestDisplay) {
    result.guest = guestDisplay;
    return result;
  }

  if (screens.guest) {
    // Chosen before, not recognised now: "the other" screen is the guest screen.
    result.guest = firstOther(list, consoleDisplay);
    result.changed = true;
    return result;
  }

  // Never chosen: ask, suggesting the screen the console is not on.
  result.needsChoice = true;
  result.suggestion = firstOther(list, consoleDisplay);
  return result;
}

// What resolveScreens() found, in the form to save.
function rememberScreens(saved, resolved) {
  const screens = saved || sanitizeScreens(null);
  return sanitizeScreens({
    console: displayRef(resolved.console) || screens.console,
    guest: resolved.guest ? displayRef(resolved.guest) : screens.guest,
    noGuestScreen: screens.noGuestScreen,
  });
}

function sanitizeRef(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw.id !== "number" && typeof raw.id !== "string") return null;
  const b = raw.bounds && typeof raw.bounds === "object" ? raw.bounds : {};
  return {
    id: raw.id,
    label: typeof raw.label === "string" ? raw.label.slice(0, 200) : "",
    bounds: {
      x: Number.isFinite(b.x) ? b.x : 0,
      y: Number.isFinite(b.y) ? b.y : 0,
      width: Number.isFinite(b.width) ? b.width : 0,
      height: Number.isFinite(b.height) ? b.height : 0,
    },
  };
}

function sanitizeScreens(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  return {
    console: sanitizeRef(source.console),
    guest: sanitizeRef(source.guest),
    noGuestScreen: source.noGuestScreen === true,
  };
}

// The room a URL is the console for: the id, "" for a console with no ?room=
// (it drives the server's active room), or null when the URL is not a console.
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

// The guest screen page for a room. No `local`, for the reason lib/config.js
// gives: a kiosk is never the server PC.
function guestScreenUrl(origin, roomId) {
  const url = new URL("/secondWindow.html", origin);
  if (roomId) url.searchParams.set("room", roomId);
  return url.toString();
}

module.exports = {
  displayRef,
  findDisplay,
  resolveScreens,
  rememberScreens,
  sanitizeScreens,
  consoleRoom,
  guestScreenUrl,
};
