// control_section/startButton.js
//
// The Start button is unusable while a game is running.
//
// WHY THIS IS A FILE AND NOT A BOOLEAN
//   The obvious implementation - set a flag when Start is pressed, clear it
//   when the game finishes - is wrong in this app for two reasons that have
//   nothing to do with each other:
//
//     1. A control page can be OPENED OR RELOADED MID-GAME. A GM whose console
//        crashed and came back would see an enabled Start button over a room
//        that is halfway through a game, and pressing it would abort that game
//        (gameSessionService's supersede path). A fresh page has no flag to
//        consult; it has to ask.
//     2. THERE CAN BE TWO CONTROL CLIENTS - the Electron console and a browser
//        tab at localhost:4173 - and a flag in one of them says nothing about
//        the other. Two clients disagreeing about whether a game is running is
//        exactly the class of bug the main process owning the session exists
//        to prevent.
//
//   So the only thing that decides is `get-active-session`, which already
//   exists and already answers precisely this question, in the process that
//   owns the live session.
//
// HOW IT STAYS IN STEP
//   Two mechanisms, deliberately overlapping:
//
//     - EVENTS for this client. clues_section/clues.js fires
//       `screengod:session-changed` when it starts, stops or resumes a game,
//       and control_section/gameFinish.js fires it after a result is saved.
//       These make the local button react instantly.
//     - A POLL for everyone else. Nothing pushes session state to a control
//       client today, so a game started or finished in the OTHER client is
//       only discoverable by asking. Five seconds is far below the time it
//       takes a GM to walk to the console and reach for Start, and the call
//       reads an in-memory object - it touches no disk.
//
//   Plus a refresh whenever the page becomes visible again, which covers the
//   backgrounded-tab case without waiting out a poll interval.
//
// THIS IS A COURTESY, NOT A GUARD. The duplicate-Start guard that actually
// matters lives in analytics/gameSessionService.js, because a second control
// client can fire `game-started` whether or not this button is greyed out.

(function () {
  "use strict";

  const POLL_MS = 5000;

  const state = {
    button: null,
    // The last state actually applied, so a poll that changes nothing does not
    // rewrite the DOM twice a second.
    disabled: null,
    inFlight: false,
    // Set once a refresh is requested while another is in flight, so the
    // answer that comes back cannot be the stale one.
    again: false,
  };

  const ENABLED_TITLE = "Play video and timer";
  const DISABLED_TITLE =
    "A game is already running - press Stop to finish it first";

  function apply(disabled) {
    if (!state.button || state.disabled === disabled) return;
    state.disabled = disabled;
    state.button.disabled = disabled;
    state.button.title = disabled ? DISABLED_TITLE : ENABLED_TITLE;
  }

  async function refresh() {
    if (!state.button) return;
    if (state.inFlight) {
      state.again = true;
      return;
    }
    state.inFlight = true;
    try {
      let active = null;
      try {
        active = await window.gameSession.getActiveSession();
      } catch (error) {
        console.error("[startButton] Could not read the active session:", error);
        // An unreadable session is not a reason to lock the GM out of starting
        // a game. Fail OPEN: the main process still refuses a real duplicate.
        active = null;
      }
      apply(Boolean(active));
    } finally {
      state.inFlight = false;
    }

    if (state.again) {
      state.again = false;
      refresh();
    }
  }

  function init() {
    const container = document.getElementById("btns-start-stop-id");
    if (!container) return; // a page without the game controls
    state.button = container.querySelector(".btn-start");
    if (!state.button) return;

    if (!window.gameSession) {
      console.error(
        "[startButton] control_section/gameSession.js must load before this file."
      );
      return;
    }

    document.addEventListener("screengod:session-changed", refresh);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) refresh();
    });
    window.addEventListener("focus", refresh);
    setInterval(refresh, POLL_MS);

    // The load-time read is the one that covers a page opened or reloaded
    // mid-game - the case a local flag can never get right.
    refresh();

    window.startButtonState = {
      refresh,
      isDisabled: () => state.disabled === true,
    };
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
