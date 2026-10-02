// Game history: a running log of what the Game Master did during this game.
//
// Lives in the right half of the strip under the camera wall. Answers the
// question an operator actually asks after a game - "how much time did I give
// them, and how many hints did they take?" - without them having to remember.
//
// HOW IT LISTENS
//   Every entry comes from a DELEGATED listener on an element that already
//   exists, so not one line of timer.js or clues.js had to change. That matters
//   for more than tidiness: those two files own the game's real state, and a
//   log that edits them is a log that can break a game.
//
//   The ordering this depends on is registration order. index.html loads this
//   file AFTER clues.js and timer.js, so for any element they both listen on,
//   their handler runs first and this one observes the DOM they just updated.
//   That is what lets a clue-box click be classified as shown-or-cleared here
//   rather than duplicating clues.js's toggle logic: by the time this handler
//   runs, the box already carries (or has lost) its `clicked` class.
//
// WHERE IT LIVES
//   On the SERVER, in room.gameHistory - not in this page. Three consoles can
//   drive one room (plus a remote operator over the tailnet), and a log kept
//   in one renderer is a log the other two never see. So this file now does
//   two jobs and neither of them is bookkeeping:
//     - it CLASSIFIES what just happened, which needs the DOM context above,
//       and reports it with historyAPI.record()
//     - it RENDERS whatever the server sends back on history-updated
//   The console that acted renders from the same broadcast as the ones that
//   watched, so there is exactly one drawing path and no way for them to drift.
//
// WHAT IT IS NOT
//   Not written to disk. It is a live scratchpad for the game in progress,
//   cleared by Start (a new game) or by the Clear button, and it does not
//   survive a server restart - the same trade-off gameState makes. The
//   permanent record of a game is still the start/finish/duration written by
//   clues.js's stopGame() through electronAPI.saveTimes().

(function () {
  "use strict";

  // Enough to cover a long game without letting a stuck button grow the DOM
  // without limit.
  const MAX_ENTRIES = 200;
  // Backstop for the hint badge. It is normally refreshed by history-updated,
  // which every hint produces on every console; this catches a hint that
  // reached the server without a log entry.
  const HINT_POLL_MS = 3000;
  // How much of a hint's text to keep on one line.
  const MAX_TEXT = 70;

  // `sent` counts what THIS page reported, incremented synchronously. The
  // Remove Hint de-duplication below depends on that: `entries` now only
  // changes when the server's broadcast comes back, which is after the click
  // handlers have all run, so comparing it would always look unchanged.
  const state = { list: null, entries: 0, sent: 0, sentBeforeClick: 0 };

  function truncate(text) {
    const clean = String(text || "").replace(/\s+/g, " ").trim();
    if (clean.length <= MAX_TEXT) return clean;
    return `${clean.slice(0, MAX_TEXT - 1)}…`;
  }

  // `kind` only colours the entry; it carries no behaviour.
  //
  // Reports the event and returns. Nothing is drawn here - the entry appears
  // when the server broadcasts it back, so this console and every other one
  // render from the same message. The clock stamp comes from the server too,
  // which is what stops two consoles disagreeing about when a hint went out.
  function record(kind, label, detail) {
    if (!window.historyAPI) return;
    state.sent += 1;
    window.historyAPI.record({ kind, label, detail: detail ? String(detail) : null });
  }

  function clear() {
    if (!window.historyAPI) return;
    window.historyAPI.clear();
  }

  function buildEntry({ kind, label, detail, clock }) {
    const entry = document.createElement("li");
    entry.className = `history-entry history-${kind || "game"}`;

    const clockEl = document.createElement("span");
    clockEl.className = "history-clock";
    clockEl.textContent = clock || "";
    entry.appendChild(clockEl);

    const text = document.createElement("span");
    text.className = "history-label";
    text.textContent = label;
    entry.appendChild(text);

    if (detail) {
      const extra = document.createElement("span");
      extra.className = "history-detail";
      extra.textContent = truncate(detail);
      extra.title = String(detail).trim();
      entry.appendChild(extra);
    }
    return entry;
  }

  // The whole log, newest first: the operator should never have to scroll to
  // see what just happened. Redrawing all of it (rather than appending the one
  // new entry) is what keeps a console that reconnected mid-game correct.
  function render(entries) {
    if (!state.list) return;
    const list = Array.isArray(entries) ? entries : [];

    state.list.innerHTML = "";
    for (let i = list.length - 1; i >= 0 && state.list.children.length < MAX_ENTRIES; i -= 1) {
      state.list.appendChild(buildEntry(list[i]));
    }
    state.entries = list.length;
  }

  // The hints-this-game badge. Read from the live session rather than counted
  // from the log: the session's hintCount is what the finished record and the
  // leaderboard carry, and a cleared log would otherwise reset the badge
  // mid-game. No game, no badge.
  let hintsReading = false;
  async function refreshHints() {
    const badge = document.getElementById("game-history-hints");
    if (!badge || !window.gameSession || hintsReading) return;
    hintsReading = true;
    let active = null;
    try {
      active = await window.gameSession.getActiveSession();
    } catch (error) {
      active = null;
    }
    hintsReading = false;
    if (!active) {
      badge.hidden = true;
      return;
    }
    const count = Number(active.hintCount) || 0;
    badge.textContent = `${count} ${count === 1 ? "hint" : "hints"}`;
    badge.hidden = false;
  }

  function init() {
    state.list = document.getElementById("game-history-list");
    if (!state.list) return; // a page without the history panel

    const clearBtn = document.getElementById("game-history-clear");
    if (clearBtn) clearBtn.addEventListener("click", clear);

    // The server sends the current log on connect and after every change.
    // Every hint shown or sent logs an entry, so the same message is the cue
    // to re-read the hint count - on this console and every other one.
    if (window.historyAPI) {
      window.historyAPI.onUpdated((entries) => {
        render(entries);
        refreshHints();
      });
    }
    refreshHints();
    setInterval(refreshHints, HINT_POLL_MS);

    // --- timer -------------------------------------------------------------
    // timer.js delegates from #timer-section; this listens on the same element
    // and runs second, so gameClock() already reads the NEW value.
    const timerSection = document.getElementById("timer-section");
    if (timerSection) {
      timerSection.addEventListener("click", (event) => {
        switch (event.target.id) {
          case "add":
            record("time-add", "Time added", "+1:00");
            break;
          case "subtract":
            record("time-sub", "Time removed", "−1:00");
            break;
          case "playPause":
            // timer.js has already flipped the button's face.
            record(
              "timer",
              event.target.textContent.trim() === "⏸️" ? "Timer started" : "Timer paused"
            );
            break;
          case "reset":
            record("timer", "Timer reset");
            break;
          default:
            break;
        }
      });
    }

    // --- start / stop ------------------------------------------------------
    //
    // Stop is still a delegated click, because pressing it IS stopping the
    // game. Start no longer is: since Stage 3 the button opens the Start Game
    // dialog, and a cancelled dialog must not clear the panel for a game that
    // never happened. clues.js's startGame() announces itself instead, at the
    // point it has actually started a game.
    document.addEventListener("screengod:game-started", () => {
      // A new game starts from a blank sheet.
      clear();
      record("game", "Game started");
    });

    const startStop = document.getElementById("btns-start-stop-id");
    if (startStop) {
      startStop.addEventListener("click", (event) => {
        if (event.target.classList.contains("btn-stop")) {
          record("game", "Game stopped");
        }
      });
    }

    // --- hints from the clue grid -----------------------------------------
    const clueSection = document.getElementById("clue-section-id");
    if (clueSection) {
      clueSection.addEventListener("click", (event) => {
        const box = event.target.closest(".clue-box");
        if (!box || !clueSection.contains(box)) return;

        // clues.js has already run its toggle, so the class tells us which way
        // it went - no need to reimplement (or stay in step with) that logic.
        const showing = box.classList.contains("clicked");
        const image = box.querySelector("img");
        const description = image
          ? image.getAttribute("alt") || "image hint"
          : box.textContent;

        if (showing) record("hint", "Hint shown", description);
        else record("hint-off", "Hint cleared", description);
      });
    }

    // --- custom hint -------------------------------------------------------
    const customHint = document.getElementById("custom-hint-id");
    if (customHint) {
      customHint.addEventListener("click", (event) => {
        if (!event.target.classList.contains("send-hint")) return;
        const input = document.getElementById("custom-clue-input");
        const text = input ? input.value.trim() : "";
        // Match clues.js: an empty box sends nothing, so it logs nothing.
        if (text) record("hint", "Custom hint sent", text);
      });
    }

    // --- remove hint -------------------------------------------------------
    //
    // Remove Hint does its work by re-clicking the active clue box, and that
    // synthetic click runs the clue-grid listener above, which logs "Hint
    // cleared". Logging here as well would double up.
    //
    // Rather than guess which case is in play, take a snapshot of the count
    // of events THIS page has reported, BEFORE anything handles the click - a capture-phase listener on
    // the document runs ahead of every handler on the button - and log here
    // only if nothing else did. That covers the custom-hint case (no clue box
    // exists to re-click, so nothing else logs) without needing to know how
    // clues.js decides between the two.
    const removeHint = document.getElementById("remove-hint-btn-id");
    if (removeHint) {
      document.addEventListener(
        "click",
        (event) => {
          if (event.target === removeHint) state.sentBeforeClick = state.sent;
        },
        true
      );

      removeHint.addEventListener("click", () => {
        if (state.sent === state.sentBeforeClick) {
          record("hint-off", "Hint removed");
        }
      });
    }
  }

  // Read-only, for checking behaviour without clicking through a whole game.
  window.__screengodHistory = {
    record,
    clear,
    render,
    count: () => state.entries,
    entries: () =>
      Array.from(state.list ? state.list.children : [], (li) => li.textContent),
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
