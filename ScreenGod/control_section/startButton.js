// control_section/startButton.js
//
// The Start button is unusable while a game is running, and the Stop button is
// unusable while one is not.
//
// Stop with no game used to be pressable, and it was not harmless: it still
// reset the guest display's video, paused the clock and opened the Finish
// dialog for a game that did not exist. Both buttons are driven by the same
// answer, so they can never both be enabled or both be disabled.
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
    stopButton: null,
    // The last state actually applied, so a poll that changes nothing does not
    // rewrite the DOM twice a second.
    disabled: null,
    inFlight: false,
    // Set once a refresh is requested while another is in flight, so the
    // answer that comes back cannot be the stale one.
    again: false,
    // The stale-Start guard: this client's best current belief about which
    // session (if any) is live, from the same get-active-session read that
    // drives the button's own disabled state. A Start tap rides this along so
    // the main process can tell a Start that agrees with what actually
    // happened from one that was typed against a world that has since moved
    // on (see gameSessionService.startGame's stale-Start check). Null, never
    // undefined, when no session is believed live - undefined is reserved for
    // "this client has no opinion at all", which is not the case here.
    knownSessionId: null,
  };

  const ENABLED_TITLE = "Play video and timer";
  const DISABLED_TITLE =
    "A game is already running - press Stop to finish it first";
  const STOP_ENABLED_TITLE = "End game";
  const STOP_DISABLED_TITLE = "No game is running - press Start to begin one";

  // `disabled` is Start's state; Stop is always the opposite.
  //
  // One exception: when the session could not be read at all (`failOpen`),
  // BOTH are enabled. Start fails open for the reason given in refresh(), and
  // Stop must too - locking the GM out of ending a game that may well be
  // running, because a read failed, is the worse mistake.
  function apply(disabled, failOpen = false) {
    const key = failOpen ? "fail-open" : disabled;
    if (!state.button || state.disabled === key) return;
    state.disabled = key;

    state.button.disabled = failOpen ? false : disabled;
    state.button.title = disabled && !failOpen ? DISABLED_TITLE : ENABLED_TITLE;

    if (state.stopButton) {
      const stopDisabled = failOpen ? false : !disabled;
      state.stopButton.disabled = stopDisabled;
      state.stopButton.title = stopDisabled ? STOP_DISABLED_TITLE : STOP_ENABLED_TITLE;
    }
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
      let failed = false;
      try {
        active = await window.gameSession.getActiveSession();
      } catch (error) {
        console.error("[startButton] Could not read the active session:", error);
        // An unreadable session is not a reason to lock the GM out of starting
        // a game. Fail OPEN: the main process still refuses a real duplicate.
        active = null;
        failed = true;
      }
      // A failed read gets the same treatment as failOpen above: this client
      // has no reliable opinion about what is live, so knownSessionId says so
      // (null) rather than carrying a stale id forward on the next Start.
      state.knownSessionId = failed ? null : (active && active.sessionId) || null;
      apply(Boolean(active), failed);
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
    state.stopButton = container.querySelector(".btn-stop");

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
      // The stale-Start guard: read by clues_section/clues.js's startGame()
      // to attach `knownSessionId` to every Start it sends.
      getKnownSessionId: () => state.knownSessionId,
    };
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
