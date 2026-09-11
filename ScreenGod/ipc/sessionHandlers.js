// ipc/sessionHandlers.js
//
// Stage 2 (LEADERBOARD_PLAN.md): the single registration point for every
// session/clock channel, following the `register(ipcMain, ...)` shape of
// ipc/clueHandlers.js and ipc/mediaHandlers.js.
//
// THE THREE-PLACE RULE. This app has two transports — Electron IPC
// (preload.js) and WebSocket (webShim.js -> server/localServer.js). A channel
// added to only one of them works in Electron and silently does nothing in a
// browser tab, which is the single most likely source of silent bugs in this
// work. Rather than write the handler bodies twice, this module exports
// `eventHandlers` and `invokeHandlers` as plain maps: `register()` binds them
// to ipcMain, and server/localServer.js spreads the same objects into its WS
// routing tables. There is exactly one implementation of each channel, so the
// two transports cannot drift apart.
//
// Handler signature is `(data) => ...` — deliberately NOT ipcMain's
// `(event, data)` — because that is the shape localServer's event router
// already uses. `register()` adapts.

const gameSessionService = require("../analytics/gameSessionService.js");
const staffService = require("../analytics/staffService.js");

// Stage 6: the Leaderboard + Analytics modal. `sessionStore` is safe to require
// at the top of this file - it resolves path.js (and therefore Electron)
// lazily - and `analyticsService` is pure by design, so neither drags an
// Electron runtime into the node:test suite.
const sessionStore = require("../storage/sessionStore.js");
const analyticsService = require("../analytics/analyticsService.js");

// Stage 7: the workbook. Safe to require here for the same reason sessionStore
// is - it reaches path.js (and therefore Electron) only lazily, via
// sessionStore.getPaths().
const excelExporter = require("../storage/excelExporter.js");

// ---------------------------------------------------------------------------
// Stage 7 — the ONE place an export becomes an outcome
// ---------------------------------------------------------------------------
//
// THIS FUNCTION CANNOT THROW, AND THAT IS ITS WHOLE JOB.
//
// The journals are authoritative and the workbook is derived from them, so a
// failed export means the spreadsheet is stale - never that a game was lost.
// The rule that follows, and which Stage 7 exists to enforce, is that an export
// failure must never fail a game, block a finalize, or escape into a path that
// was doing something more important. So every failure becomes a VALUE here,
// and the two callers below decide what to do with it.
//
// Both triggers - the automatic one on finalize and the manual one from the
// modal's Export button - come through this same function, so they cannot
// diverge on what counts as success, on what the GM is told, or on how a retry
// behaves. `trigger` rides along only so the UI can word itself differently.
//
// Serialization against a concurrent export is NOT done here; it is done once,
// inside excelExporter.exportWorkbook(), so it also covers any future caller
// that does not come through this file.
//
// @param {"finalize"|"manual"} trigger
// @returns {Promise<object>} always resolves; `ok` says which shape it is.
async function runWorkbookExport(trigger) {
  try {
    const result = await excelExporter.exportWorkbook();
    return { ok: true, trigger, ...result };
  } catch (error) {
    // WORKBOOK_LOCKED already carries the plan's §23.2 wording as its message;
    // the other codes carry their own. `code` is what the UI branches on.
    const code =
      error instanceof excelExporter.ExcelExportError
        ? error.code
        : error.code || "EXPORT_FAILED";
    console.error(`[session] Workbook export (${trigger}) failed:`, error);
    return {
      ok: false,
      trigger,
      code,
      error: error.message,
      filePath: error.filePath || null,
      // Stated explicitly, in one place, because it is the fact that makes this
      // an annoyance rather than an emergency - and every surface repeats it.
      dataSafe: true,
    };
  }
}

// Fire-and-forget notifications (ipcRenderer.send / WS "event").
//
// All of these are best-effort by design: a failure to record must never
// interrupt a game in progress, so every async body swallows its rejection
// into a log line rather than surfacing it to the renderer.
const eventHandlers = {
  // Start pressed. NOT when the countdown begins - see gameSessionService.
  //
  // Stage 3 gives this channel a payload: the Start Game dialog's Team Name,
  // Team Size and Game Master. It stays fire-and-forget, and the payload stays
  // optional - the service normalizes whatever arrives (control_section/
  // gameDetails.js) and falls back to the Stage 2 placeholders when a caller
  // sends nothing, so no client is broken by the addition.
  "game-started": (data, ctx) => {
    const roomId = ctx && ctx.room && ctx.room.id;
    gameSessionService
      .startGame(data, roomId)
      .then((outcome) => {
        if (outcome.duplicate) {
          console.log("[session] Duplicate Start ignored - a game is already set up.");
          return;
        }
        if (outcome.supersededSessionId) {
          console.warn(
            `[session] ${outcome.supersededSessionId} was still running and has been aborted.`
          );
        }
        console.log(`[session] Started ${outcome.session?.sessionId || "(id pending)"}`);
      })
      .catch((error) => console.error("[session] game-started failed:", error));
  },

  // Stop pressed. STAGE 5: this is now phase 1 of a two-phase finish - it
  // stops the clock and freezes the numbers, and that is ALL it does. The
  // result arrives separately on `finalize-session` once the GM has answered
  // the Finish Game dialog.
  //
  // It stays a fire-and-forget EVENT, and clues.js still sends it as the very
  // first statement of stopGame(), because that ordering is what keeps the
  // `toggleTimer()` pause a few milliseconds later from being counted as
  // official pause time (see gameSessionService's note 3). The dialog then
  // fetches the frozen numbers with `get-pending-finish`, which is ordered
  // behind this event on both transports.
  "game-stopped": (_d, ctx) => {
    gameSessionService
      .endGame({ roomId: ctx?.room?.id })
      .then((record) => {
        if (!record) return; // No live session - a stray or duplicate Stop.
        console.log(
          `[session] Clock frozen for ${record.sessionId}: ` +
            `${record.completionSeconds}s (pause ${record.pauseSeconds}s, ` +
            `overtime ${record.overtimeSeconds}s, adjust ${record.displayAdjustmentSeconds}s), ` +
            `awaiting a result.`
        );
      })
      .catch((error) => console.error("[session] game-stopped failed:", error));
  },

  // `timer-started` and `timer-resumed` intentionally share one body. The
  // renderer cannot reliably tell a first start from a resume (a second control
  // client may have pressed the button), so the service decides from its own
  // state and the channel name is only a hint about the sender's belief.
  "timer-started": (_d, ctx) => gameSessionService.notifyTimerRunning(ctx?.room?.id),
  "timer-resumed": (_d, ctx) => gameSessionService.notifyTimerRunning(ctx?.room?.id),

  "timer-paused": (_d, ctx) => gameSessionService.notifyTimerPaused(ctx?.room?.id),

  "timer-adjusted": (data, ctx) =>
    gameSessionService.notifyTimerAdjusted(data && data.deltaSeconds, ctx?.room?.id),

  // Stage 4: a hint reached the player screen. The renderer sends only the
  // clue identity snapshot it alone can build (clue text / image filename,
  // container name); the session, the sequence number and above all the
  // elapsed time are stamped in the service, from the authoritative clock.
  //
  // A hint with no live session is NOT an error - the GM may push a clue to
  // the display outside a game - so this logs nothing in that case.
  "hint-sent": (data, ctx) => {
    gameSessionService
      .recordHintSent(data, ctx?.room?.id)
      .then((record) => {
        if (!record) return;
        console.log(
          `[session] Hint ${record.sequenceNumber} for ${record.sessionId} ` +
            `at ${record.elapsedSeconds}s (${record.hintType}): ${record.clueLabel}`
        );
      })
      .catch((error) => console.error("[session] hint-sent failed:", error));
  },
};

// Request/response channels (ipcRenderer.invoke / WS "invoke").
const invokeHandlers = {
  // The renderer has no filesystem access, so the official game length - which
  // replaces the five hardcoded 3600s - has to come from here.
  "get-official-duration-seconds": async (roomId) =>
    gameSessionService.getOfficialDurationSeconds(roomId),

  // The room this console is running. Feeds the Room column and the auto team
  // name a blank Team Name becomes ("03/09/2026 11:15 - Gold Heist").
  "get-room-identity": async (roomId) => gameSessionService.getRoomIdentity(roomId),

  // Diagnostics, how a second control client discovers that a game is already
  // under way, and what drives the Start button's disabled state. Read-only.
  //
  // The Start button is deliberately driven by THIS rather than by a flag the
  // renderer sets when it presses Start: a control page opened or reloaded
  // mid-game has no such flag, and a second control client's flag would be its
  // own. One source of truth, in the process that owns the session.
  "get-active-session": async (roomId) => gameSessionService.getActiveSession(roomId),

  /**
   * The Start Game dialog was filled in AFTER the game started.
   *
   * Start no longer waits for the dialog - it begins the game and opens the
   * dialog beside it - so the team name, size and Game Master can no longer
   * ride on `game-started`. This is that second channel.
   *
   * An invoke, not an event, because the dialog has to be able to say "saved"
   * or "that game is already finished". It updates the live session AND
   * patches the IN_PROGRESS record already in the journal; see the service for
   * why the journal write is a minimal patch (`hintCount` is on the same
   * record and hints can be sent while this dialog is open).
   */
  "update-session-details": async (roomId, payload) =>
    gameSessionService.updateSessionDetails(payload, roomId),

  /**
   * Resume Session: Stop was pressed by accident.
   *
   * Restores the live session, records the stopped interval as pause time
   * rather than play time, and clears the frozen clock fields endGame() wrote.
   * Refuses - as a value carrying a reason, never as a throw - a session that
   * has already been finalized, or one whose live state no longer exists (a
   * restart, or a new game since).
   */
  "resume-session": async (roomId, payload) => {
    const outcome = await gameSessionService.resumeSession({ ...payload, roomId });
    if (outcome && outcome.ok && !outcome.alreadyRunning) {
      console.log(
        `[session] Resumed ${outcome.sessionId}: the ${outcome.stoppedSeconds}s ` +
          `it was stopped for is ` +
          (outcome.countedAsPause
            ? "recorded as pause time, not play time."
            : "outside the official clock, which had not started yet.")
      );
    } else if (outcome && !outcome.ok) {
      console.warn(`[session] Resume refused: ${outcome.error}`);
    }
    return outcome;
  },

  // ---- the Finish Game dialog (Stage 5) ----------------------------------
  //
  // Invokes, not events, for the same reason the staff channels are: the
  // dialog has to show what happened - the frozen numbers, or "that game was
  // already finished".

  /**
   * The record whose clock `game-stopped` just froze, so the dialog can show
   * the completion time, overtime and hint count as read-only context. Null
   * when no game is waiting for a result.
   */
  "get-pending-finish": async (roomId) => gameSessionService.getPendingFinish(roomId),

  /**
   * The GM chose a result. Writes result / notes / abort reason / eligibility
   * and NOTHING clock-shaped. Refuses a session that is already finished, so a
   * second click - or a second control client - cannot rewrite a game.
   */
  //
  // STAGE 7 ADDED THE EXPORT, AFTER THE WRITE AND OUTSIDE ITS FATE.
  //
  // Finalize is the trigger for regenerating the workbook - not hint-send, and
  // not any other mid-game moment. Excel is deliberately off the hot path
  // (LEADERBOARD_PLAN.md, "Storage model"): exporting on every hint would put a
  // whole-workbook rewrite between the GM and the player screen, which is the
  // exact design Stage 1 exists to avoid.
  //
  // The ordering below is the reliability requirement in one shape:
  //
  //   1. finalizeSession() writes the journal. That is the permanent record,
  //      and it is complete before anything Excel-shaped is attempted.
  //   2. Only if that succeeded is an export attempted, through
  //      runWorkbookExport(), which cannot throw.
  //   3. The export's outcome is ATTACHED to the reply; it never becomes the
  //      reply. `ok` still means "the result was recorded". A locked workbook
  //      therefore cannot fail a finalize, and a GM never sees "the result
  //      could not be saved" because Excel happened to be open.
  //
  // A failed finalize skips the export entirely: there is nothing new to
  // export, and a second failure message would only obscure the first.
  "finalize-session": async (roomId, payload) => {
    const outcome = await gameSessionService.finalizeSession({ ...payload, roomId });
    if (!outcome || !outcome.ok) return outcome;
    return { ...outcome, export: await runWorkbookExport("finalize") };
  },

  /**
   * Startup orphan scan: sessions the journal still holds as IN_PROGRESS.
   * Returns `{ ok: false, error }` rather than throwing when the journal is
   * corrupt (sessionStore refuses to reset a file it cannot parse), because
   * this runs while the console is booting and must never stop it.
   */
  "get-orphan-sessions": async () => gameSessionService.listOrphanSessions(),

  // ---- leaderboard + analytics (Stage 6) ---------------------------------

  /**
   * Everything the two tabs of the leaderboard modal render, for one set of
   * room / period / staff filters.
   *
   * READ-ONLY, TOP TO BOTTOM. This handler opens no session, touches no clock
   * and sends nothing to the player screen. A GM will open this modal in the
   * middle of a game; the worst it can do is read two JSON files.
   *
   * NOT CACHED, deliberately - the same rule the Stage 3 staff channels follow.
   * A second control client (a browser tab beside the Electron console) may
   * have finished a game since this one last looked, so every open re-reads the
   * journal rather than serving a snapshot that is already wrong.
   *
   * Returns `{ok: false, error, code}` instead of throwing, so a corrupt
   * journal (sessionStore refuses to reset a file it cannot parse, and raises
   * `JOURNAL_CORRUPT`) reaches the modal as a message a GM can act on rather
   * than as a rejected invoke that renders a blank panel.
   *
   * @param {{roomId?: string, staffId?: string, period?: string}} [filters]
   */
  "get-analytics-report": async (filters) => {
    try {
      const [sessions, hintEvents] = await Promise.all([
        sessionStore.readSessions(),
        sessionStore.readHintEvents(),
      ]);
      return {
        ok: true,
        report: analyticsService.buildReport(sessions, hintEvents, filters),
      };
    } catch (error) {
      console.error("[session] get-analytics-report failed:", error);
      return {
        ok: false,
        error: error.message,
        code: error.code || "REPORT_FAILED",
        filePath: error.filePath || null,
      };
    }
  },

  // ---- the workbook (Stage 7) --------------------------------------------

  /**
   * Regenerate `data/ScreenGOD_Data.xlsx` on demand - the leaderboard modal's
   * Export button, and the retry for a failed finalize-triggered export.
   *
   * RETRYING IS JUST CALLING THIS AGAIN. The workbook is rebuilt whole from the
   * journal every time, so there is no partial state to reconcile, no
   * bookkeeping of what a failed run got through, and no difference between the
   * first attempt and the fifth.
   *
   * Never rejects. A locked workbook comes back as
   * `{ok: false, code: "WORKBOOK_LOCKED"}` carrying the plan's §23.2 message,
   * and a corrupt journal as `{ok: false, code: "JOURNAL_CORRUPT"}` - both with
   * `dataSafe: true`, because in both cases the journal still holds every game.
   */
  "export-workbook": async () => runWorkbookExport("manual"),

  /**
   * Where the workbook is and whether one exists yet, so the modal can show the
   * path without attempting a write. Read-only; never throws.
   */
  "get-workbook-info": async () => {
    try {
      return { ok: true, workbookPath: excelExporter.getWorkbookPath() };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  },

  // ---- staff manager (Stage 3) -------------------------------------------
  //
  // These are invokes, not events, because the modal has to show the result:
  // "added", "that name is already on the list", or a failure. They read
  // through analytics/staffService.js, which reads through Stage 1's
  // sessionStore - there is no second staff store anywhere.
  //
  // Nothing here is cached. Two control clients (a browser tab and the Electron
  // console) can both be open, and a staff member added in one has to be
  // visible in the other the next time its dialog opens, so every call goes to
  // the file.
  "get-staff": async () => staffService.listStaff(),
  "get-active-staff": async () => staffService.listActiveStaff(),
  "add-staff": async (payload) => staffService.addStaff(payload),
  "set-staff-active": async (payload) => staffService.setStaffActive(payload),
};

/**
 * Bind every session channel to Electron IPC.
 * @param {import("electron").IpcMain} ipcMain
 */
function register(ipcMain) {
  for (const [channel, handler] of Object.entries(eventHandlers)) {
    ipcMain.on(channel, (_event, data) => handler(data));
  }
  for (const [channel, handler] of Object.entries(invokeHandlers)) {
    ipcMain.handle(channel, (_event, ...args) => handler(...args));
  }
}

// Which invoke channels are ABOUT ONE ROOM, and therefore take its id as
// their first argument. Everything not listed is deliberately cross-room:
// staff, the analytics report, the workbook, the orphan scan and the duration
// all read the shared journal or the active room, and prepending an id to them
// would be meaningless at best.
//
// server/localServer.js reads this to decide which adapter to wrap each
// handler in, so the split lives beside the handlers rather than being
// duplicated in the router.
const roomScopedInvokes = new Set([
  "get-room-identity",
  "get-official-duration-seconds",
  "get-active-session",
  "get-pending-finish",
  "update-session-details",
  "resume-session",
  "finalize-session",
]);

module.exports = {
  roomScopedInvokes,
  register,
  eventHandlers,
  invokeHandlers,
  // Stage 7, exported for tests: the never-throwing export wrapper.
  runWorkbookExport,
};
