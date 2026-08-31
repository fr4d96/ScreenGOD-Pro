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
// WHAT IT IS NOT
//   Not persisted. This is a live scratchpad for the game in progress, cleared
//   by Start (a new game) or by the Clear button. The permanent record of a
//   game is still the start/finish/duration written by clues.js's stopGame()
//   through electronAPI.saveTimes().

(function () {
  "use strict";

  // Enough to cover a long game without letting a stuck button grow the DOM
  // without limit.
  const MAX_ENTRIES = 200;
  // How much of a hint's text to keep on one line.
  const MAX_TEXT = 70;

  const state = { list: null, entries: 0, entriesBeforeClick: 0 };

  // The game clock as it reads right now. Every entry is stamped with it -
  // "at 42:15 they took hint 3" is the useful fact, not the wall-clock time.
  function gameClock() {
    const timer = document.getElementById("timer");
    return timer ? timer.textContent.trim() : "";
  }

  function truncate(text) {
    const clean = String(text || "").replace(/\s+/g, " ").trim();
    if (clean.length <= MAX_TEXT) return clean;
    return `${clean.slice(0, MAX_TEXT - 1)}…`;
  }

  // `kind` only colours the entry; it carries no behaviour.
  function record(kind, label, detail) {
    if (!state.list) return;

    const entry = document.createElement("li");
    entry.className = `history-entry history-${kind}`;

    const clock = document.createElement("span");
    clock.className = "history-clock";
    clock.textContent = gameClock();
    entry.appendChild(clock);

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

    // Newest first: the operator should never have to scroll to see what just
    // happened.
    state.list.insertBefore(entry, state.list.firstChild);
    state.entries += 1;

    while (state.list.children.length > MAX_ENTRIES) {
      state.list.removeChild(state.list.lastChild);
    }
  }

  function clear() {
    if (!state.list) return;
    state.list.innerHTML = "";
    state.entries = 0;
  }

  function init() {
    state.list = document.getElementById("game-history-list");
    if (!state.list) return; // a page without the history panel

    const clearBtn = document.getElementById("game-history-clear");
    if (clearBtn) clearBtn.addEventListener("click", clear);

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
    // Rather than guess which case is in play, take a snapshot of the entry
    // count BEFORE anything handles the click - a capture-phase listener on
    // the document runs ahead of every handler on the button - and log here
    // only if nothing else did. That covers the custom-hint case (no clue box
    // exists to re-click, so nothing else logs) without needing to know how
    // clues.js decides between the two.
    const removeHint = document.getElementById("remove-hint-btn-id");
    if (removeHint) {
      document.addEventListener(
        "click",
        (event) => {
          if (event.target === removeHint) state.entriesBeforeClick = state.entries;
        },
        true
      );

      removeHint.addEventListener("click", () => {
        if (state.entries === state.entriesBeforeClick) {
          record("hint-off", "Hint removed");
        }
      });
    }
  }

  // Read-only, for checking behaviour without clicking through a whole game.
  window.__screengodHistory = {
    record,
    clear,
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
