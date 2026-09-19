// control_section/gameFinish.js
//
// Stage 5 (LEADERBOARD_PLAN.md): the Finish Game dialog, and the startup
// prompt for games that were never finished.
//
// WHAT THIS FILE IS FOR
//   Until now, pressing Stop meant "the team escaped" - that was hardcoded,
//   both on the player screen and in the record. This dialog is where a real
//   result comes from, so the leaderboard Stage 6 builds ranks games that
//   actually were escapes and excludes the ones that were not.
//
// IT NO LONGER INTERPOSES ON STOP
//   It used to: clues.js's stopGame() opened this dialog as its last act, and
//   the GM picked Escaped / Failed / Aborted before a result was written
//   anywhere. The venue asked for that popup gone from the Stop path - Stop
//   should save the game as Escaped and get out of the way, not stop and ask
//   a question first. So stopGame() now calls applyGameFinish({result:
//   "ESCAPED"}) itself, unconditionally, and this dialog's openForStop() is
//   simply never invoked from there any more.
//
//   The record follows the same shape it always did, just without a human in
//   the loop: the clock is still frozen the instant Stop is pressed (still
//   notifyGameStopped() first, in clues.js, before the timer pause and
//   history.txt), and the server now writes ESCAPED to the journal itself off
//   that same `game-stopped` event, instead of waiting on this dialog's Save
//   button to tell it what happened. A game that was not really an escape is
//   corrected afterwards from the leaderboard.
//
//   The Resume Session undo did not go away with the dialog - a Stop pressed
//   by mistake still needs a way back. It moved to
//   control_section/resumeBar.js, an inline bar on the control page rather
//   than a button inside this popup (the GM asked for a button, not another
//   dialog on every Stop). resumeBar.js follows the SAME sequence as resume()
//   below - window.gameSession.resumeSession(), then window.
//   resumeGameAfterStop() on success, the same ok:false handling on refusal -
//   but as its own small function rather than a call into this one. resume()
//   here is written against state.sessionId, which only exists once
//   openForStop() has read getPendingFinish() for THIS dialog; since Stop no
//   longer opens this dialog, that id is never populated, and there is
//   nothing safe to export. resumeSession() itself does not actually need a
//   sessionId - passed none, it resumes whatever session is pending for the
//   room (analytics/gameSessionService.js resumeSession()) - which is what
//   lets resumeBar.js make the identical call with no dialog state to draw on.
//
//   What this file is STILL for: the ORPHAN prompt below, unchanged. Read on.
//
// ORPHANS
//   A session is IN_PROGRESS in the journal until a result is recorded. If the
//   app is killed mid-game - or with this dialog still open - the record stays
//   that way, and the scan at the bottom of this file offers it back to the GM
//   on the next launch. NOTHING is auto-discarded and nothing is guessed: the
//   same dialog opens, with the same three results, pre-filled for the common
//   case ("App closed during game").
//
// TRANSPORT
//   Everything goes through window.gameSession -> window.sessionAPI, which is
//   preload.js in Electron and webShim.js over the WebSocket in a served tab.
//   All three channels exist in both places (the three-place rule).

(function () {
  "use strict";

  const rules = window.gameResults; // control_section/gameResults.js

  const state = {
    els: null,
    open: false,
    busy: false,
    // The session this dialog is about to write to, or null when Stop was
    // pressed with nothing being recorded.
    sessionId: null,
    // Orphan mode: the game is long over, so no player-screen message is sent
    // when it is saved.
    orphan: false,
    // Remaining orphans to offer after this one.
    queue: [],
    // Was the clock actually stopped on this session? False only for a game
    // the app died in the middle of, whose completion time is unknown.
    clockFrozen: true,
    // Can this Stop be taken back? True only while the main process still
    // holds the live session behind the frozen record - i.e. the app has not
    // restarted and no new game has started since. Reported by
    // get-pending-finish; never assumed here.
    resumable: false,
  };

  // -------------------------------------------------------------------------
  // Small helpers - the same shapes gameSetup.js uses
  // -------------------------------------------------------------------------

  function show(element, visible) {
    if (element) element.classList.toggle("hidden", !visible);
  }

  function setMessage(text, kind) {
    const element = state.els.message;
    if (!element) return;
    element.textContent = text || "";
    element.classList.toggle("is-error", kind === "error");
    element.classList.toggle("is-success", kind === "success");
  }

  function setBusy(busy) {
    state.busy = busy;
    [state.els.save, state.els.later, state.els.close, state.els.resume].forEach(
      (button) => {
        if (button) button.disabled = busy;
      }
    );
  }

  function selectedResult() {
    const checked = state.els.results.find((input) => input.checked);
    return checked ? checked.value : "";
  }

  /**
   * Everything that follows from the chosen result: whether the abort reason
   * is asked for, and what the eligibility checkbox defaults to.
   *
   * The checkbox is reset to the default on EVERY result change, including
   * over a manual tick. That is the less surprising of the two options: the
   * checkbox reads as "this result's default, unless you say otherwise", and a
   * GM who switches ESCAPED -> ABORTED and does not look again must not
   * silently leave an abort on the leaderboard.
   */
  function applyResultRules() {
    const result = selectedResult();
    const wantsReason = rules.requiresAbortReason(result);

    show(state.els.abortRow, wantsReason);
    state.els.eligible.checked = result
      ? rules.defaultEligibility(result)
      : false;

    // A game whose clock was never stopped has no trustworthy completion time,
    // so the main process forces it ineligible whatever this box says. Show
    // that rather than letting the GM tick a box that will be ignored.
    if (state.orphan && !state.clockFrozen) {
      state.els.eligible.checked = false;
      state.els.eligible.disabled = true;
    } else {
      state.els.eligible.disabled = false;
    }

    if (wantsReason && !state.els.abortReason.value && state.orphan) {
      state.els.abortReason.value = rules.DEFAULT_ORPHAN_ABORT_REASON;
    }
  }

  function clearFieldErrors() {
    state.els.abortReason.classList.remove("error");
    state.els.resultGroup.classList.remove("error");
  }

  // -------------------------------------------------------------------------
  // The read-only context block
  // -------------------------------------------------------------------------

  function renderContext(record) {
    const els = state.els;
    const has = Boolean(record);

    els.team.textContent = has
      ? `${record.teamName || "Unnamed Team"}${
          record.teamSize ? ` (${record.teamSize})` : ""
        }`
      : "-";
    els.session.textContent = has ? record.sessionId || "(not recorded)" : "-";
    els.time.textContent =
      has && record.gameEndedAt
        ? rules.formatClock(record.completionSeconds)
        : "unknown";
    els.hints.textContent = has ? String(record.hintCount || 0) : "-";

    const overtime = has ? Number(record.overtimeSeconds) || 0 : 0;
    els.overtime.textContent =
      has && record.gameEndedAt
        ? overtime > 0
          ? `+${rules.formatClock(overtime)}`
          : "none"
        : "unknown";
    els.overtime.classList.toggle("is-over", overtime > 0);
  }

  function renderNotice() {
    const els = state.els;

    if (state.orphan) {
      const remaining = state.queue.length
        ? ` ${state.queue.length} more to review after this one.`
        : "";
      const timing = state.clockFrozen
        ? "Its clock was stopped, so the time above is real."
        : "The app closed before its clock was stopped, so its playing time is " +
          "unknown and it cannot go on the leaderboard.";
      els.notice.textContent =
        `This game was never finished - it was still in progress when the app ` +
        `last closed. Record what happened, or mark it aborted. ${timing}${remaining}`;
      show(els.notice, true);
      return;
    }

    if (!state.sessionId) {
      els.notice.textContent =
        "No game session was being recorded, so nothing will be saved. " +
        "Choosing a result here only decides what the player screen shows.";
      show(els.notice, true);
      return;
    }

    show(els.notice, false);
  }

  // -------------------------------------------------------------------------
  // Opening
  // -------------------------------------------------------------------------

  function resetForm({ result, abortReason, notes }) {
    const els = state.els;
    els.results.forEach((input) => {
      input.checked = input.value === result;
    });
    els.abortReason.value = abortReason || "";
    els.notes.value = notes || "";
    clearFieldErrors();
    setMessage("");
    applyResultRules();
  }

  /**
   * Stop was pressed. Opens immediately with placeholder context and fills it
   * in when the main process answers - the dialog must be on screen the
   * instant the GM presses Stop, not one round trip later.
   */
  async function openForStop() {
    if (!state.els) return;

    state.orphan = false;
    state.queue = [];
    state.sessionId = null;
    state.clockFrozen = true;
    state.resumable = false;
    state.open = true;

    state.els.title.textContent = "Finish Game";
    state.els.save.textContent = "Save Result";
    show(state.els.dialog, true);
    renderContext(null);
    show(state.els.notice, false);
    // Hidden until the main process says this Stop can actually be taken back.
    // Offering a Resume that would then be refused is worse than not offering
    // one at all.
    show(state.els.resume, false);
    // Nothing is preselected. The result is the one thing a GM must actually
    // answer, and a preselected ESCAPED would be ticked by a distracted hand
    // on a game that failed.
    resetForm({ result: "" });
    setBusy(false);

    let record = null;
    try {
      record = await window.gameSession.getPendingFinish();
    } catch (error) {
      console.error("[gameFinish] Could not read the finished session:", error);
    }
    if (!state.open || state.orphan) return; // closed, or reused, while in flight

    state.sessionId = record ? record.sessionId : null;
    state.clockFrozen = Boolean(record && record.gameEndedAt);
    state.resumable = Boolean(record && record.resumable && record.sessionId);
    renderContext(record);
    renderNotice();
    show(state.els.resume, state.resumable);
  }

  /** Open for one orphaned session from a previous launch. */
  function openForOrphan(record) {
    state.orphan = true;
    state.open = true;
    state.sessionId = record.sessionId;
    state.clockFrozen = Boolean(record.clockFrozen || record.gameEndedAt);
    // Never resumable. An orphan outlived the process that was timing it, so
    // its pause segments are gone and its clock could only be guessed at - and
    // the game itself ended hours ago.
    state.resumable = false;

    state.els.title.textContent = "Unfinished Game";
    state.els.save.textContent = "Save Result";
    show(state.els.dialog, true);
    show(state.els.resume, false);
    renderContext(record);
    // ABORTED with the plan's suggested reason is the common answer here, so
    // it is pre-filled - but it is only a default, and the other two results
    // are one click away.
    resetForm({
      result: rules.RESULT_ABORTED,
      abortReason: rules.DEFAULT_ORPHAN_ABORT_REASON,
      notes: record.notes || "",
    });
    renderNotice();
    setBusy(false);
  }

  function close() {
    state.open = false;
    show(state.els.dialog, false);
    setMessage("");
    clearFieldErrors();
  }

  // -------------------------------------------------------------------------
  // Saving
  // -------------------------------------------------------------------------

  async function save() {
    if (state.busy || !state.open) return;

    const raw = {
      sessionId: state.sessionId,
      result: selectedResult(),
      abortReason: state.els.abortReason.value,
      notes: state.els.notes.value,
      leaderboardEligible: state.els.eligible.checked,
    };

    clearFieldErrors();
    const verdict = rules.validate(raw);
    if (!verdict.ok) {
      if (verdict.fields.includes("result")) {
        state.els.resultGroup.classList.add("error");
      }
      if (verdict.fields.includes("abortReason")) {
        state.els.abortReason.classList.add("error");
        state.els.abortReason.focus();
      }
      setMessage(verdict.errors.join(" "), "error");
      return;
    }

    // Stop pressed outside a recorded game: there is nothing to write, but the
    // player screen still has to be told what happened.
    if (!state.sessionId) {
      finishOnScreen(raw);
      close();
      advanceQueue();
      return;
    }

    setBusy(true);
    setMessage("Saving...");

    let outcome;
    try {
      outcome = await window.gameSession.finalizeSession(raw);
    } catch (error) {
      console.error("[gameFinish] Could not record the result:", error);
      setBusy(false);
      setMessage("The result could not be saved.", "error");
      return;
    }
    setBusy(false);

    if (!outcome || !outcome.ok) {
      // A game that is already finished cannot be finished again. Say so and
      // leave the dialog open so the GM can read it, but there is nothing more
      // to do here - Decide Later closes it.
      setMessage(
        (outcome && outcome.error) || "The result could not be saved.",
        "error"
      );
      return;
    }

    // STAGE 7. The result is saved. The workbook regeneration that rode back
    // on this reply is a SEPARATE, LESSER thing, and it is reported separately.
    //
    // Note what does NOT happen here: the dialog is not held open, no message
    // is changed to an error, and nothing about the save is walked back. The
    // game is recorded in the journal, which is authoritative; if Excel had the
    // workbook open, all that is wrong is a derived file. Telling the GM "the
    // result could not be saved" because a spreadsheet was locked would be a
    // lie, and one that invites them to re-enter a result that is already
    // stored.
    //
    // So the failure goes to the stale-workbook strip instead, which appears
    // beside the closing dialog rather than in place of it, and which offers
    // the one useful action: try the export again. Success is silent - nobody
    // asked for an export, so nobody needs to be told it worked.
    if (outcome.export && window.workbookStatus) {
      window.workbookStatus.record(outcome.export);
    }

    finishOnScreen(raw);
    close();
    advanceQueue();
  }

  // -------------------------------------------------------------------------
  // Resume Session - the accidental Stop
  // -------------------------------------------------------------------------
  //
  // Stop is one click away from Start, and a GM reaching for it mid-game is a
  // real thing that happens. Before this, the only recovery was to record a
  // result for a game that was still being played and start a new session for
  // the same group, which produced two records and a wrong time on both.
  //
  // It genuinely un-stops the game: the live session comes back, the countdown
  // restarts, and the frozen clock fields are cleared from the journal. The
  // stretch between the Stop and the Resume is recorded as PAUSE time - the
  // clock was not running across it, and counting it would inflate the
  // completion time of every game that was ever recovered this way.
  //
  // THE MAIN PROCESS DECIDES, NOT THIS DIALOG. It refuses a session that has
  // already been finalized - a game recorded as ESCAPED must not be reopened -
  // and one whose live state no longer exists. Both come back as a reason to
  // show, not as an exception, and this only acts on `ok`.

  async function resume() {
    if (state.busy || !state.open) return;
    if (state.orphan || !state.sessionId) return;

    setBusy(true);
    setMessage("Resuming...");

    let outcome;
    try {
      outcome = await window.gameSession.resumeSession({
        sessionId: state.sessionId,
      });
    } catch (error) {
      console.error("[gameFinish] Could not resume the session:", error);
      setBusy(false);
      setMessage("The game could not be resumed.", "error");
      return;
    }
    setBusy(false);

    if (!outcome || !outcome.ok) {
      // Refused, and the reason will not change by trying again - the record
      // is finished, or the live session is gone. Take the button away so the
      // GM's next move is the one that is actually available: record a result.
      show(state.els.resume, false);
      state.resumable = false;
      setMessage(
        (outcome && outcome.error) || "The game could not be resumed.",
        "error"
      );
      return;
    }

    close();

    // Only now - the main process has restored the live session and already
    // recorded the stopped interval as a pause, so the `timer-resumed` this
    // fires finds no open pause and is correctly ignored.
    if (typeof window.resumeGameAfterStop === "function") {
      window.resumeGameAfterStop();
    } else {
      console.error(
        "[gameFinish] clues.js's resumeGameAfterStop() is not available."
      );
    }
  }

  /**
   * The player screen. Only for a game that has just been stopped - an orphan
   * from a previous launch ended long ago and its display was reset with it.
   */
  function finishOnScreen(finish) {
    if (state.orphan) return;
    if (typeof window.applyGameFinish !== "function") {
      console.error("[gameFinish] clues.js's applyGameFinish() is not available.");
      return;
    }
    window.applyGameFinish(finish);
  }

  /**
   * Decide Later. Distinct from Resume Session, which is the button next to
   * it: Resume takes the Stop back and the game carries on; this accepts that
   * the game is over and only postpones saying how it ended.
   *
   * Nothing is written, so the session stays IN_PROGRESS and comes back: press
   * Stop again to reopen this dialog with the same frozen numbers, or leave it
   * and answer the orphan prompt on the next launch. The completion time is
   * identical either way, because it was frozen at Stop.
   *
   * The player screen is left showing whatever it was showing - announcing a
   * result is the one thing that must not happen when no result was chosen -
   * but the 2-minute auto-reset is still armed, so the console's clock resets
   * on its usual schedule.
   */
  function decideLater() {
    if (state.busy) return;
    const wasOrphan = state.orphan;
    close();
    if (!wasOrphan && typeof window.applyGameFinish === "function") {
      window.applyGameFinish({});
    }
    advanceQueue();
  }

  // -------------------------------------------------------------------------
  // Orphan recovery
  // -------------------------------------------------------------------------

  function advanceQueue() {
    if (!state.queue.length) return;
    const next = state.queue.shift();
    openForOrphan(next);
  }

  /**
   * Run once at launch. A corrupt journal is reported as `{ ok: false }`
   * rather than thrown (storage/sessionStore.js refuses to rewrite a file it
   * cannot parse), and is logged and ignored here: the console must boot.
   */
  async function scanForOrphans() {
    let outcome;
    try {
      outcome = await window.gameSession.getOrphanSessions();
    } catch (error) {
      console.error("[gameFinish] The unfinished-game scan failed:", error);
      return;
    }

    if (!outcome || !outcome.ok) {
      if (outcome && outcome.error) {
        console.error(
          "[gameFinish] Could not scan for unfinished games:",
          outcome.error
        );
      }
      return;
    }
    if (!outcome.sessions.length) return;
    if (state.open) return; // a game was stopped before the scan came back

    state.queue = outcome.sessions.slice(1);
    openForOrphan(outcome.sessions[0]);
  }

  // -------------------------------------------------------------------------
  // Boot
  // -------------------------------------------------------------------------

  function init() {
    const dialog = document.getElementById("finish-game-dialog");
    if (!dialog) return; // a page without this modal

    if (!rules) {
      console.error(
        "[gameFinish] control_section/gameResults.js must load before this file."
      );
      return;
    }

    state.els = {
      dialog,
      title: document.getElementById("finish-game-title"),
      notice: document.getElementById("finish-game-notice"),
      team: document.getElementById("finish-game-team"),
      session: document.getElementById("finish-game-session"),
      time: document.getElementById("finish-game-time"),
      hints: document.getElementById("finish-game-hints"),
      overtime: document.getElementById("finish-game-overtime"),
      resultGroup: document.getElementById("finish-game-results"),
      results: Array.from(
        dialog.querySelectorAll("input[name='finish-game-result']")
      ),
      abortRow: document.getElementById("finish-game-abort-row"),
      abortReason: document.getElementById("finish-game-abort-reason"),
      notes: document.getElementById("finish-game-notes"),
      eligible: document.getElementById("finish-game-eligible"),
      message: document.getElementById("finish-game-message"),
      save: document.getElementById("finish-game-save"),
      later: document.getElementById("finish-game-later"),
      resume: document.getElementById("finish-game-resume"),
      close: document.getElementById("finish-game-close"),
    };

    state.els.results.forEach((input) => {
      input.addEventListener("change", () => {
        clearFieldErrors();
        setMessage("");
        applyResultRules();
      });
    });

    state.els.save.addEventListener("click", save);
    state.els.later.addEventListener("click", decideLater);
    state.els.close.addEventListener("click", decideLater);
    if (state.els.resume) state.els.resume.addEventListener("click", resume);

    // Enter saves from the single-line fields (not from Notes, where it has to
    // stay a newline) - the same convention the Start dialog uses.
    state.els.abortReason.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      save();
    });

    // Escape is Decide Later, exactly as the Close button is. Un-stopping the
    // game is a deliberate act with its own button, never something a stray
    // keypress can do.
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || !state.open) return;
      decideLater();
    });

    window.finishGameDialog = {
      open: openForStop,
      close,
      isOpen: () => state.open,
      scanForOrphans,
    };

    scanForOrphans();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
