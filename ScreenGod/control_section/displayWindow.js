// control_section/displayWindow.js
//
// Start does not begin a game with no guest display to show it on.
//
// The intro video and the clock both run on the display (secondWindow.html):
// the console only sends commands. With no display connected, Start used to
// "work" - the session opened, the console's clock sat at 60:00 waiting for an
// intro that nothing was playing - and nobody could tell why. Since ScreenGod
// stopped opening a display window at startup on single-monitor machines, that
// became the default state of a fresh launch.
//
// So Start now checks. The server tells this console how many displays its
// room has (display-status, sent on connect and whenever one comes or goes -
// see server/displayHub.js). With at least one, Start is unchanged. With none,
// it opens one and starts the game once it has connected.
//
// WHY THE COUNT IS PUSHED, NOT ASKED FOR ON CLICK. Opening a window is only
// allowed while the click is still being handled; a browser blocks
// window.open() that happens after an await. The decision to open has to be
// made synchronously, so the answer has to be here already.
//
// In Electron the window.open() below reaches main.js's window-open handler,
// which opens a real display window (fullscreen on a second monitor, a small
// window otherwise). In a browser it is a popup window, or a tab on an iPad.

(function () {
  "use strict";

  // Long enough for a cold Electron window to load its page and connect; short
  // enough that a GM is not left wondering whether Start did anything.
  const CONNECT_TIMEOUT_MS = 15000;

  const roomId = new URLSearchParams(location.search).get("room");

  // null until the server says - treated as "none", so the first Start after
  // a page load cannot slip through before the status arrives.
  let displays = null;
  let waiting = null; // { resolve, timer } while Start waits for a display

  function setDisplays(count) {
    displays = Number(count) || 0;
    if (displays > 0 && waiting) {
      clearTimeout(waiting.timer);
      const { resolve } = waiting;
      waiting = null;
      resolve(true);
    }
  }

  window.electronAPI.onFromMain("display-status", (status) => {
    setDisplays(status && status.displays);
  });

  // Also ASK, once, on load. The server pushes display-status the moment this
  // console connects - which can be before this script has loaded and put its
  // listener up, and an event with no listener is simply dropped. Without
  // this, a console whose first status went missing would believe the room had
  // no display for as long as none came or went, and open a window on every
  // Start. list-rooms already carries the count; invokes wait for the socket.
  function refresh() {
    if (typeof window.electronAPI.listRooms !== "function") return;
    window.electronAPI
      .listRooms()
      .then(({ rooms, activeRoomId }) => {
        const room = (rooms || []).find((r) => r.id === (roomId || activeRoomId));
        if (room) setDisplays(room.displayClients);
      })
      .catch(() => {
        /* the pushed status still applies */
      });
  }
  refresh();

  function displayUrl() {
    const url = new URL("/secondWindow.html", location.origin);
    if (roomId) url.searchParams.set("room", roomId);
    return url.toString();
  }

  function toast(message, kind) {
    if (typeof window.showRoomToast === "function") window.showRoomToast(message, kind);
    else console.warn(`[displayWindow] ${message}`);
  }

  // Opens this room's display in its own small window. Named per room, so a
  // second press re-uses the window instead of stacking another.
  function open() {
    return window.open(
      displayUrl(),
      `screengod-display-${roomId || "default"}`,
      "popup,width=800,height=450"
    );
  }

  /**
   * Runs `start` once this room has a guest display, opening one if needed.
   * Must be called from inside the click handler - see the note above.
   *
   * @param {() => void} start
   */
  function whenDisplayReady(start) {
    if (displays > 0) {
      start();
      return;
    }

    // Already waiting from an earlier press: do not open a second window or
    // queue a second game.
    if (waiting) return;

    const handle = open();
    // Electron always reports null (main.js denies the page's own window and
    // opens one itself), so null only means "blocked" in a browser.
    if (!handle && !window.navigator.userAgent.includes("Electron")) {
      toast(
        "The guest display could not be opened - allow pop-ups for this page, " +
          "or open the display yourself. The game has not started.",
        "error"
      );
      return;
    }

    toast("Opening the guest display - the game starts as soon as it is up.");

    new Promise((resolve) => {
      waiting = {
        resolve,
        timer: setTimeout(() => {
          waiting = null;
          resolve(false);
        }, CONNECT_TIMEOUT_MS),
      };
    }).then((connected) => {
      if (connected) {
        start();
        return;
      }
      toast(
        "The guest display did not connect, so the game has not started. " +
          "Check the display window, then press Start again.",
        "error"
      );
    });
  }

  window.displayWindow = {
    open,
    whenDisplayReady,
    // Read-only, for a smoke test.
    count: () => displays,
  };
})();
