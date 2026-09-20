// control_section/resumeBar.js
//
// The undo for a Stop pressed by mistake, now that Stop no longer opens the
// Finish Game dialog (see clues_section/clues.js's stopGame() and
// control_section/gameFinish.js's header).
//
// WHY A BAR AND NOT A DIALOG
//   Stop used to open a popup every single time, and Resume Session lived
//   inside it - one click to take an accidental Stop back, but only after the
//   GM had already been stopped in their tracks by a modal nobody asked for.
//   The venue's complaint was about exactly that: Stop should save the game
//   as Escaped and get out of the way, not interrupt with a question. But
//   "get out of the way" cannot mean "no way back" - reaching for Stop by
//   mistake is a real failure mode, mid-game, with players watching. So the
//   undo survives, just inline: a quiet strip under the Start/Stop buttons
//   instead of another popup to read and dismiss.
//
// WHY THE UNDO IS TIME-BOUNDED IN PRACTICE
//   This file does not decide when Resume Session stops working - the server
//   does, in analytics/gameSessionService.js's resumeSession(). It refuses a
//   session once the LIVE state behind it is gone: after the app restarts, or
//   once a new game has been started in the same room. Both come back as an
//   ordinary refusal (`{ok: false, error}`), never thrown, and this file just
//   shows whatever reason the server gives. clues.js separately hides this
//   bar the moment a new game starts (see startGame()) so the offer
//   disappears before the server would even have to refuse it.
//
//   The third ending is the one this file listens for itself: five minutes
//   after Stop, server/roomTimer.js's end reset clears the board and puts the
//   clock back to 60:00 - the room is now waiting for the next group. That is
//   the end of the undo, and it is enforced in BOTH places, on purpose:
//
//     - The server drops the resume handle as the reset fires
//       (gameSessionService.js's endResumeWindow()), so a resume attempted
//       after it is refused rather than granted. Without that the button
//       would still WORK - the live session does not otherwise expire - and
//       would restore the stopped game onto a room that has visibly moved on,
//       billing the five minutes of nobody playing to the previous group as
//       pause time.
//     - This file hides the bar on `room-reset` (control clients only), so
//       the offer is withdrawn while it is still true instead of standing
//       there until someone presses it and is told no.
//
//   The two are not redundant. The event is what makes the console honest;
//   the server refusal is what makes it correct, and it holds for a console
//   that never got the event - one that connected a moment later, or the
//   Finish dialog's own Resume button in gameFinish.js.
//
// WHY THIS DOES NOT CALL gameFinish.js's resume()
//   That function is written against control_section/gameFinish.js's OWN
//   dialog state - specifically state.sessionId, which is only ever set when
//   openForStop() has read getPendingFinish() for that dialog. Stop no longer
//   opens it, so that id is never populated, and there is nothing safe to
//   call into. Instead this file makes the same two calls resume() makes, in
//   the same order, with the same refusal handling -
//   window.gameSession.resumeSession(), then window.resumeGameAfterStop()
//   from clues.js on success - relying on the fact that resumeSession() does
//   not actually require a session id: called with none, the main process
//   resumes whichever session is pending for THIS room. See gameFinish.js's
//   header comment for the longer version of why the id is not threaded
//   through here.
//
// TRANSPORT
//   window.gameSession -> window.sessionAPI, exactly as gameFinish.js uses -
//   preload.js in Electron, webShim.js over the WebSocket in a served tab.

(function () {
  "use strict";

  const state = {
    els: null,
    busy: false,
  };

  // The markup's own initial text (index.html). Restored on every show(), so
  // a bar left showing a stale refusal from a previous Stop never greets the
  // next one.
  const DEFAULT_TEXT = "Game saved as Escaped.";

  function setText(text) {
    if (state.els.text) state.els.text.textContent = text;
  }

  function setBusy(busy) {
    state.busy = busy;
    if (state.els.button) state.els.button.disabled = busy;
  }

  /**
   * Reveal the bar for a game that was just stopped. Called by
   * clues_section/clues.js's stopGame(), right after applyGameFinish() - this
   * file has no way of knowing a Stop happened on its own.
   */
  function show() {
    if (!state.els) return;
    setBusy(false);
    setText(DEFAULT_TEXT);
    state.els.bar.classList.toggle("hidden", false);
  }

  /**
   * Conceal the bar. Called by clues.js whenever there is nothing left to
   * undo: the game was resumed, or a new one started over the top of it.
   */
  function hide() {
    if (!state.els) return;
    state.els.bar.classList.toggle("hidden", true);
  }

  /**
   * The button. Mirrors gameFinish.js's resume() step for step (see the file
   * header above for why this is a parallel implementation and not a shared
   * call): resumeSession() first, and only once that succeeds does the
   * countdown actually restart, via clues.js's resumeGameAfterStop().
   */
  async function handleClick() {
    if (state.busy) return;
    setBusy(true);
    // In-flight status text, not a label - the ellipsis matches the house
    // convention (workbookStatus.js's "Exporting…", history.js's "Reading
    // the journal…").
    setText("Resuming…");

    let outcome;
    try {
      outcome = await window.gameSession.resumeSession({});
    } catch (error) {
      // Should be unreachable in the normal case - gameSession.resumeSession()
      // resolves an {ok:false} envelope rather than rejecting, even when the
      // bridge is missing. Caught anyway for the one case that contract
      // cannot cover: window.gameSession itself absent, which throws on the
      // property read before resumeSession() is ever reached.
      console.error("[resumeBar] Could not resume the session:", error);
      outcome = { ok: false, error: "The game could not be resumed." };
    }

    if (outcome && outcome.ok) {
      // Only now - the main process has restored the live session and
      // already recorded the stopped interval as a pause, so the
      // `timer-resumed` this fires finds no open pause and is correctly
      // ignored. Same ordering gameFinish.js's resume() uses, same reason.
      if (typeof window.resumeGameAfterStop === "function") {
        window.resumeGameAfterStop();
      } else {
        console.error(
          "[resumeBar] clues.js's resumeGameAfterStop() is not available."
        );
      }
      hide();
      return;
    }

    // Refused, or the bridge was missing. Left up rather than hidden - the GM
    // still has an accidental Stop to undo, or at least a reason to know why
    // they currently cannot.
    setBusy(false);
    setText((outcome && outcome.error) || "The game could not be resumed.");
  }

  function init() {
    const bar = document.getElementById("resume-bar");
    if (!bar) return; // a page without the bar - the guest display, the kiosk

    state.els = {
      bar,
      text: document.getElementById("resume-bar-text"),
      button: document.getElementById("resume-bar-btn"),
    };

    if (state.els.button) {
      state.els.button.addEventListener("click", handleClick);
    }

    // The only thing this file learns on its own; every other show()/hide()
    // comes from clues.js. Safe to take at face value - the server scopes
    // `room-reset` to this room's control clients - and safe to call blind,
    // because hide() on an already-hidden bar is a no-op, which is the normal
    // case: most games end at the Finish dialog with no Stop to undo.
    if (window.electronAPI && typeof window.electronAPI.onFromMain === "function") {
      window.electronAPI.onFromMain("room-reset", () => hide());
    }
  }

  window.resumeBar = { show, hide };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
