// control_section/gameSession.js
//
// Stage 2 (LEADERBOARD_PLAN.md): the renderer half of the authoritative clock.
// Thin by design - it holds no game state and does no arithmetic. Every moment
// it hears about is stamped in the MAIN process, because a renderer's clock can
// be throttled by a backgrounded window and a second control client would have
// a clock of its own.
//
// Loaded by a plain <script> tag in index.html, BEFORE control_section/timer.js
// (timer.js calls into `window.gameSession` while initializing).
//
// It does two jobs:
//
//   1. Forwards the four timer moments plus Start and Stop to the main process.
//      Nothing here decides whether a press is a first start or a resume, or
//      whether a Start is a duplicate - the main process owns those judgements
//      (see analytics/gameSessionService.js). This file only reports what the
//      GM did.
//
//   2. Fetches `officialDurationSeconds` once and caches it, replacing the
//      hardcoded 60 minutes in timer.js, clues.js and the two HTML files. The
//      fetch is asynchronous over both transports, so the value starts as
//      `null` and callers must cope. Both clocks cope by showing 60:00 - the
//      number they have always shown, and config.json's own default - then
//      correcting themselves via `onDurationReady` if the configured duration
//      turns out to differ.

(function () {
  "use strict";

  const FALLBACK_DURATION_SECONDS = 3600;

  let officialDurationSeconds = null;
  const listeners = [];

  // `sessionAPI` is defined by preload.js in Electron and rebuilt by
  // webShim.js in a browser tab. If it is somehow missing, the app must still
  // run a game - it just won't be recorded.
  function api() {
    return window.sessionAPI || null;
  }

  function notify(method, ...args) {
    const bridge = api();
    if (!bridge || typeof bridge[method] !== "function") return;
    try {
      bridge[method](...args);
    } catch (error) {
      console.error(`[gameSession] ${method} failed:`, error);
    }
  }

  // Request/response half of `notify()`. A missing bridge resolves to
  // `fallback` rather than throwing, so a page without the session API still
  // renders (it just has nothing to show).
  function read(method, fallback = null, ...args) {
    const bridge = api();
    if (!bridge || typeof bridge[method] !== "function") {
      return Promise.resolve(fallback);
    }
    try {
      return Promise.resolve(bridge[method](...args));
    } catch (error) {
      console.error(`[gameSession] ${method} failed:`, error);
      return Promise.resolve(fallback);
    }
  }

  const readyPromise = (async () => {
    const bridge = api();
    if (!bridge || typeof bridge.getOfficialDurationSeconds !== "function") {
      console.warn(
        "[gameSession] No session bridge available - falling back to 60 minutes."
      );
      officialDurationSeconds = FALLBACK_DURATION_SECONDS;
    } else {
      try {
        const value = Number(await bridge.getOfficialDurationSeconds());
        officialDurationSeconds =
          Number.isFinite(value) && value > 0
            ? Math.round(value)
            : FALLBACK_DURATION_SECONDS;
      } catch (error) {
        console.error(
          "[gameSession] Could not read the official duration, using 60 minutes:",
          error
        );
        officialDurationSeconds = FALLBACK_DURATION_SECONDS;
      }
    }

    listeners.splice(0).forEach((callback) => {
      try {
        callback(officialDurationSeconds);
      } catch (error) {
        console.error("[gameSession] duration listener failed:", error);
      }
    });

    return officialDurationSeconds;
  })();

  window.gameSession = {
    /**
     * The official game length in seconds, or `null` while the value is still
     * in flight. Callers that cannot handle null should use `whenReady()`.
     * @returns {number|null}
     */
    getOfficialDurationSeconds: () => officialDurationSeconds,

    /** @returns {Promise<number>} resolves once the duration is known. */
    whenReady: () => readyPromise,

    /**
     * Run `callback(seconds)` as soon as the duration is known - immediately if
     * it already is. Used by pages that need to paint an initial clock.
     */
    onDurationReady(callback) {
      if (officialDurationSeconds !== null) callback(officialDurationSeconds);
      else listeners.push(callback);
    },

    /** `MM:SS` for a whole number of seconds - the timer's display format. */
    formatDuration(seconds) {
      const total = Math.max(0, Math.round(Number(seconds) || 0));
      const minutes = Math.floor(total / 60);
      return `${String(minutes).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
    },

    // --- the six notifications ---------------------------------------------
    //
    // All fire-and-forget. A recording failure must never be able to stall or
    // break the game the GM is running.

    /**
     * Start pressed. The countdown has NOT begun yet (the intro video runs
     * first).
     *
     * Stage 3: `details` is the Start Game dialog's `{ teamName, teamSize,
     * staffId, staffName }`. It rides on this same notification rather than a
     * separate call on purpose - clues.js's startGame() must keep sending this
     * as its FIRST statement (so the reset that follows lands on the new
     * session, not the previous one), and threading the values through a second
     * channel would have put a write after that reset.
     */
    notifyGameStarted: (details) => notify("notifyGameStarted", details),

    /**
     * Stop pressed. Sent BEFORE stopGame() pauses the timer, so the pause that
     * ends the game is never mistaken for an official pause.
     */
    notifyGameStopped: () => notify("notifyGameStopped"),

    /**
     * The server telling this console that an admin ended the game from the
     * Rooms page. A subscription rather than a notification, but it goes
     * through the same notify() so a missing bridge is a console that simply
     * never hears about it, not one that throws on load.
     *
     * @param {() => void} callback
     */
    onForceEndGame: (callback) => notify("onForceEndGame", callback),

    /**
     * The countdown is now running. `alreadyStarted` is this client's belief
     * about whether this is a resume rather than the first start; it only
     * selects the channel name. The main process decides the truth.
     */
    notifyTimerRunning(alreadyStarted) {
      notify(alreadyStarted ? "notifyTimerResumed" : "notifyTimerStarted");
    },

    /** The countdown was paused. */
    notifyTimerPaused: () => notify("notifyTimerPaused"),

    /** `+1` / `-1`. Recorded as a display adjustment, never applied to elapsed. */
    notifyTimerAdjusted: (deltaSeconds) =>
      notify("notifyTimerAdjusted", deltaSeconds),

    /**
     * Stage 4: one hint reached the player screen. `hint` is
     * control_section/hintDetails.js's `describeSend()` output - the clue
     * identity snapshot and nothing else. No timestamp and no elapsed time
     * travel with it ON PURPOSE: this window's clock can be throttled while
     * backgrounded, so the moment is stamped in the main process.
     */
    notifyHintSent: (hint) => notify("notifyHintSent", hint),

    /** Diagnostics: the main process's view of the live session. */
    getRoomIdentity() {
      return read("getRoomIdentity", { roomId: "default", roomName: "" });
    },

    /**
     * The main process's view of the live session, or null. This is what the
     * Start button's disabled state is driven by - not a local flag, so a
     * control page opened or reloaded mid-game agrees with the one that
     * started it.
     */
    getActiveSession() {
      return read("getActiveSession");
    },

    /**
     * The Start Game dialog's values, sent AFTER the game started.
     *
     * Start no longer waits for the dialog, so these can no longer ride on
     * notifyGameStarted(). An invoke, not a notification: the dialog has to
     * show whether the update landed.
     *
     * Blank fields are OMITTED by the main process rather than written as
     * placeholders, so closing the dialog without typing a team name leaves
     * the auto name the session already has. Send the name AS TYPED - the auto
     * name is main's to apply, because main is the side that knows the room.
     *
     * @param {{teamName?: string, teamSize?: (string|number|null),
     *          staffId?: string|null, staffName?: string,
     *          sessionId?: string}} details
     * @returns {Promise<{ok: boolean, changed?: string[], error?: string,
     *                    code?: string}>}
     */
    updateSessionDetails: (details) =>
      read(
        "updateSessionDetails",
        { ok: false, error: "No session bridge available." },
        details
      ),

    /**
     * Un-stop a game Stop was pressed on by accident.
     *
     * Resolves rather than rejecting, always. A game that has already been
     * finalized comes back as `{ok: false, code: "ALREADY_FINALIZED"}` with a
     * message naming the result it was recorded as - a game on the leaderboard
     * as ESCAPED must not be able to start accumulating time again.
     *
     * @param {{sessionId?: string}} [payload]
     * @returns {Promise<{ok: boolean, stoppedSeconds?: number,
     *                    error?: string, code?: string}>}
     */
    resumeSession: (payload) =>
      read(
        "resumeSession",
        { ok: false, error: "No session bridge available." },
        payload
      ),

    // --- the Finish Game dialog (Stage 5) -----------------------------------
    //
    // notifyGameStopped() above freezes the clock; these three are how the
    // result gets recorded afterwards. All three are invokes, because the
    // dialog has to show what came back.

    /**
     * The record whose clock Stop just froze - team, completion time, overtime
     * and hint count - or null if no game is waiting for a result.
     * @returns {Promise<object|null>}
     */
    getPendingFinish: () => read("getPendingFinish"),

    /**
     * Record the GM's choice. Writes result / notes / abort reason /
     * eligibility only; no clock field is touched, so this is safe however
     * long the dialog was open.
     * @param {{sessionId?: string, result: string, notes?: string,
     *          abortReason?: string|null, leaderboardEligible?: boolean}} finish
     * @returns {Promise<{ok: boolean, record?: object, error?: string}>}
     */
    finalizeSession: (finish) =>
      read(
        "finalizeSession",
        { ok: false, error: "No session bridge available." },
        finish
      ),

    /**
     * Sessions the journal still holds as IN_PROGRESS - checked once at
     * launch. Resolves `{ ok: false }` rather than rejecting on a corrupt
     * journal, so a bad file cannot stop the console booting.
     * @returns {Promise<{ok: boolean, sessions: object[], error?: string}>}
     */
    getOrphanSessions: () =>
      read("getOrphanSessions", { ok: false, sessions: [] }),

    // --- leaderboard + analytics (Stage 6) ----------------------------------

    /**
     * Everything the leaderboard modal shows, for one set of room / period /
     * staff filters. One invoke rather than one per metric: the two tabs must
     * describe the SAME set of games, and two round trips could straddle a
     * game being finalized by another control client.
     *
     * Read-only and uncached - see ipc/sessionHandlers.js. Resolves
     * `{ok: false, error}` rather than rejecting, so a corrupt journal reaches
     * the modal as a message instead of an unhandled rejection.
     *
     * @param {{roomId?: string, staffId?: string, period?: string}} [filters]
     * @returns {Promise<{ok: boolean, report?: object, error?: string,
     *                    code?: string}>}
     */
    getAnalyticsReport: (filters) =>
      read(
        "getAnalyticsReport",
        { ok: false, error: "No session bridge available." },
        filters
      ),

    /**
     * Delete a recorded session from the leaderboard and journal.
     *
     * Admin-only. Resolves with the session id, removed hint events, and
     * workbook export state, or an error and code. Resolves rather than
     * rejecting, so deletion UI can show what the server said.
     *
     * @param {string} sessionId
     * @returns {Promise<{ok: boolean, sessionId?: string,
     *                    removedHintEvents?: number, export?: object,
     *                    error?: string, code?: string}>}
     */
    deleteSession: (sessionId) =>
      read(
        "deleteSession",
        { ok: false, error: "No session bridge available." },
        sessionId
      ),

    /**
     * Correct a recorded game's result, team name or Game Master after the
     * fact. A PARTIAL patch - the caller sends only the keys the GM actually
     * changed, because an omitted key is left alone while a present-but-blank
     * one (e.g. `teamName: ""`) is written as a real change. Not admin-gated,
     * unlike deleteSession above: this corrects a record rather than removing
     * it. Resolves rather than rejecting, always, so a missing bridge reaches
     * the caller as `{ok: false}` instead of an unhandled rejection - the same
     * fallback shape read() gives every other call in this file. Without this
     * a served control tab's Edit button would call into thin air and the GM
     * would have no way to know the correction never happened.
     *
     * @param {{sessionId: string, teamName?: string, staffId?: string|null,
     *          staffName?: string, result?: string, abortReason?: string}} patch
     * @returns {Promise<{ok: boolean, sessionId?: string, record?: object,
     *                    export?: object, error?: string, code?: string}>}
     */
    updateSessionRecord: (patch) =>
      read(
        "updateSessionRecord",
        { ok: false, error: "No session bridge available." },
        patch
      ),

    // --- the workbook (Stage 7) ---------------------------------------------

    /**
     * Regenerate `data/ScreenGOD_Data.xlsx` from the journal.
     *
     * Resolves rather than rejecting, always. A locked workbook comes back as
     * `{ok: false, code: "WORKBOOK_LOCKED", dataSafe: true}` carrying the
     * plan's §23.2 message - a recoverable export failure, never data loss,
     * because the journal already holds every game. Retrying is calling this
     * again; the workbook is rebuilt whole each time, so there is no partial
     * state and no difference between the first attempt and the fifth.
     *
     * @returns {Promise<{ok: boolean, workbookPath?: string,
     *                    backupPath?: string|null, sessionCount?: number,
     *                    code?: string, error?: string, dataSafe?: boolean}>}
     */
    exportWorkbook: () =>
      read("exportWorkbook", {
        ok: false,
        code: "NO_BRIDGE",
        error: "No session bridge available.",
        dataSafe: true,
      }),

    /** Where the workbook lives. Read-only; attempts no write. */
    getWorkbookInfo: () => read("getWorkbookInfo", { ok: false }),

    // --- staff (Stage 3) ----------------------------------------------------
    //
    // Deliberately pass-through with NO cache. Two control clients can be open
    // at once, so the staff list this client holds is stale the moment another
    // one adds someone; every dialog open re-reads it.

    /** @returns {Promise<object[]>} every staff member, active or not. */
    getStaff: () => read("getStaff", []),

    /** @returns {Promise<object[]>} only staff eligible for the dropdown. */
    getActiveStaff: () => read("getActiveStaff", []),

    /** @returns {Promise<{ok: boolean, staff?: object, error?: string}>} */
    addStaff: (staffName) =>
      read("addStaff", { ok: false, error: "No session bridge available." }, staffName),

    /** @returns {Promise<{ok: boolean, staff?: object, error?: string}>} */
    setStaffActive: (staffId, active) =>
      read(
        "setStaffActive",
        { ok: false, error: "No session bridge available." },
        staffId,
        active
      ),
  };
})();
