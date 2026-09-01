// control_section/workbookStatus.js
//
// Stage 7 (LEADERBOARD_PLAN.md): the one place the console knows whether
// `data/ScreenGOD_Data.xlsx` is up to date, and the one place that says so.
//
// ---------------------------------------------------------------------------
// WHY THIS FILE EXISTS AT ALL
// ---------------------------------------------------------------------------
//
// The plan's storage model is built on one promise: a locked workbook is a
// RECOVERABLE EXPORT FAILURE, NEVER DATA LOSS. The journals are authoritative
// and already hold everything; the workbook is derived and disposable.
//
// That promise has two halves, and the second is the one software usually
// gets wrong. The first half - "nothing is lost" - is structural, and Stage 1
// delivered it. The second half is that the GM has to FIND OUT, because a
// silently stale spreadsheet is worse than a loud failure: it looks correct,
// and the day someone opens it to settle an argument about a record, the last
// three games are missing and nobody knows why.
//
// So an export failure has to reach a human. But it must reach them WITHOUT
// interrupting anything, because the failure is not urgent: the game is
// recorded, the leaderboard is right, and the only thing wrong is a derived
// file that will fix itself the moment Excel is closed and Export is pressed.
//
// ---------------------------------------------------------------------------
// WHAT IT DOES, AND WHAT IT DELIBERATELY DOES NOT DO
// ---------------------------------------------------------------------------
//
// It shows a dismissible strip at the top of the console when the last export
// failed, and hides it when one succeeds. That is all.
//
// It is NOT a modal and does not steal focus, because it must be able to
// appear a second after a game is finished, while the GM is talking to a team
// in the doorway. It does not block Start, Stop, the timer, or the player
// screen. It never appears on success - a GM who has to dismiss a green
// "exported!" box after every game will stop reading the box, and then the red
// one does not work either.
//
// A FINALIZE-TRIGGERED FAILURE AND A BUTTON-TRIGGERED ONE DIFFER ON PURPOSE:
//
//   - Button-triggered (the modal's Export): the GM asked, so the answer goes
//     back where they asked - inline in the modal, success as well as failure.
//     The strip still appears on failure, so closing the modal does not close
//     the warning.
//   - Finalize-triggered: the GM did NOT ask. Success is silent; there is
//     nothing to tell them and the Finish dialog must keep closing cleanly, so
//     nobody is left wondering whether the result saved. Failure raises the
//     strip, and only the strip - the Finish dialog still reports the result as
//     saved, because it was.
//
// Retrying is one click on the strip, and it is the same call the Export
// button makes. The workbook is rebuilt whole from the journal every time, so
// there is no partial state to reconcile and no difference between the first
// attempt and the fifth.

(function () {
  "use strict";

  const state = {
    els: null,
    // The last export outcome this client has seen, or null before any export
    // has been attempted. NOT persisted: it describes what this console
    // observed, and after a reload the honest answer is "nothing yet" rather
    // than a warning about a failure that may since have been fixed.
    last: null,
    busy: false,
    // Dismissed by hand. Reset by the next failure, so dismissing means "I
    // have read this one", not "stop telling me".
    dismissed: false,
    listeners: [],
  };

  function show(element, visible) {
    if (element) element.classList.toggle("hidden", !visible);
  }

  function emit() {
    state.listeners.forEach((callback) => {
      try {
        callback(state.last);
      } catch (error) {
        console.error("[workbookStatus] listener failed:", error);
      }
    });
  }

  /**
   * One sentence describing an outcome, used verbatim by the strip and by the
   * leaderboard modal so the two cannot word the same event differently.
   *
   * WORKBOOK_LOCKED already carries the plan's §23.2 text as its message, so
   * it is passed through rather than re-written here; the codes exist so the
   * UI can add the ONE thing the error itself cannot know, which is what the
   * GM should do next.
   */
  function describe(outcome) {
    if (!outcome) return "";

    if (outcome.ok) {
      const backup = outcome.backupPath
        ? " A backup of the previous workbook was taken first."
        : "";
      return (
        `Workbook updated: ${outcome.sessionCount} game` +
        `${outcome.sessionCount === 1 ? "" : "s"}, ` +
        `${outcome.hintEventCount} hint` +
        `${outcome.hintEventCount === 1 ? "" : "s"}.${backup}`
      );
    }

    if (outcome.code === "WORKBOOK_LOCKED") {
      // The plan's own wording, then the reassurance that makes it a nuisance
      // rather than an emergency.
      return (
        `${outcome.error} Every game is still safely recorded - only the ` +
        `spreadsheet is out of date.`
      );
    }

    if (outcome.code === "JOURNAL_CORRUPT") {
      return (
        `The workbook was NOT updated because a journal file could not be ` +
        `read${outcome.filePath ? ` (${outcome.filePath})` : ""}. That file ` +
        `has not been modified - recover or remove it, then export again. ` +
        `Nothing was overwritten.`
      );
    }

    return (
      `The workbook could not be updated: ${outcome.error || "unknown error"}. ` +
      `Every game is still safely recorded in the journal.`
    );
  }

  function render() {
    const els = state.els;
    if (!els) return;

    const failed = Boolean(state.last && !state.last.ok);
    show(els.bar, failed && !state.dismissed);
    if (!failed) return;

    els.text.textContent = describe(state.last);
    els.retry.disabled = state.busy;
    els.retry.textContent = state.busy ? "Exporting…" : "Retry Export";
  }

  /**
   * Record an outcome that somebody else obtained (today: gameFinish.js, from
   * the `export` field the finalize reply carries).
   */
  function record(outcome) {
    if (!outcome) return;
    state.last = outcome;
    // A new failure un-dismisses: this is a different failure from the one
    // that was read and dismissed, and it deserves to be seen.
    if (!outcome.ok) state.dismissed = false;
    render();
    emit();
  }

  /**
   * Run an export and record the result. Never rejects - window.gameSession's
   * exportWorkbook() resolves an `{ok: false}` envelope on every failure path,
   * including a missing bridge.
   *
   * @returns {Promise<object>} the outcome.
   */
  async function exportNow() {
    if (state.busy) return state.last;
    state.busy = true;
    render();
    emit();

    let outcome;
    try {
      outcome = await window.gameSession.exportWorkbook();
    } catch (error) {
      // Should be unreachable; the bridge resolves rather than rejects.
      console.error("[workbookStatus] The export request failed:", error);
      outcome = {
        ok: false,
        code: "EXPORT_FAILED",
        error: error.message,
        dataSafe: true,
      };
    }

    state.busy = false;
    record(outcome);
    return outcome;
  }

  function dismiss() {
    state.dismissed = true;
    render();
  }

  function init() {
    const bar = document.getElementById("workbook-status");
    if (!bar) return; // a page without the strip

    state.els = {
      bar,
      text: document.getElementById("workbook-status-text"),
      retry: document.getElementById("workbook-status-retry"),
      dismiss: document.getElementById("workbook-status-dismiss"),
    };

    state.els.retry.addEventListener("click", () => exportNow());
    state.els.dismiss.addEventListener("click", dismiss);
    render();
  }

  window.workbookStatus = {
    record,
    exportNow,
    describe,
    dismiss,
    /** The last outcome this console saw, or null. */
    last: () => state.last,
    isBusy: () => state.busy,
    /** Called whenever the outcome or the busy flag changes. */
    onChange(callback) {
      if (typeof callback === "function") state.listeners.push(callback);
    },
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
