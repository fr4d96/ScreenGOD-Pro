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

// The leaderboard's per-row edit ("update-session-record" below) has to
// validate a result the same way the Finish dialog and finalizeSession() do -
// an ABORTED edit with no reason is exactly as invalid here as it is there.
// Safe to require at the top for the same reason gameSessionService requires
// it: this module is dual-loadable and pulls in nothing Electron-flavoured.
const gameResults = require("../control_section/gameResults.js");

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
  //
  // RETURNS ITS PROMISE (unlike every other handler in this table), so that
  // server/localServer.js's WS router can attach a reply for a caller that
  // asked for one - see the "event-ack" handling there. This is what lets the
  // Start button on a weak connection find out
  // whether the tap actually reached here, INCLUDING gameSessionService's
  // stale-Start verdict (item 3), without changing anything about this being
  // fire-and-forget for every caller that does not ask for an id back - the
  // logging below still runs exactly as before, on the same promise chain.
  "game-started": (data, ctx) => {
    const roomId = ctx && ctx.room && ctx.room.id;
    return gameSessionService
      .startGame(data, roomId)
      .then((outcome) => {
        if (outcome.stale) {
          // gameSessionService already logged the detailed warning; this is
          // just the same-shaped line the duplicate/superseded branches below
          // leave in this log.
          console.log("[session] Stale Start ignored - see the warning above.");
          return outcome;
        }
        if (outcome.duplicate) {
          console.log("[session] Duplicate Start ignored - a game is already set up.");
          return outcome;
        }
        if (outcome.supersededSessionId) {
          console.warn(
            `[session] ${outcome.supersededSessionId} was still running and has been aborted.`
          );
        }
        console.log(`[session] Started ${outcome.session?.sessionId || "(id pending)"}`);
        return outcome;
      })
      .catch((error) => {
        // Swallowed here, exactly as before this handler started returning
        // its promise: an event handler must never reject where Electron's
        // ipcMain.on() (register(), below) discards the return value without
        // ever attaching a .catch of its own - that would be an unhandled
        // rejection in the desktop build. The failure still reaches an "event-
        // ack" caller, as an `ok: false` result rather than a thrown error.
        console.error("[session] game-started failed:", error);
        return { ok: false, error: error.message };
      });
  },

  // Stop pressed. STAGE 5 made this phase 1 of a two-phase finish - freeze the
  // clock, wait for the GM to answer the Finish Game dialog, THEN write a
  // result. The venue has now had that dialog removed (renderer side, a
  // different change) because it interposed on every single game: the room
  // was over, the players were done, and the GM still had to stop and answer
  // a modal before the record was complete. Stop has to be the whole action
  // again, so this handler now does both of Stage 5's phases itself, back to
  // back, the moment the clock freezes.
  //
  // ESCAPED IS THE DEFAULT because that is how nearly every stopped game
  // actually ends - clues_section/clues.js already puts "ESCAPED!" on the
  // player screen the instant Stop is pressed, for the identical reason: most
  // games do not need a human to confirm the obvious outcome. What this adds
  // is the journal side of the same call - the record used to disagree with
  // the display for as long as the dialog stayed open, and now it does not.
  // A result that is actually FAILED or ABORTED is no longer guessed at
  // beforehand by a dialog that blocks the GM; it is corrected afterward, on
  // the leaderboard's per-row editor (`update-session-record` below), which
  // is exactly why that edit exists and why it clears `autoFinalized`.
  //
  // STILL A FIRE-AND-FORGET EVENT, not an invoke - `game-stopped` has to stay
  // reachable from the same single `send()` clues.js has always used as the
  // very first statement of stopGame(), because that ordering is what keeps
  // the `toggleTimer()` pause a few milliseconds later from being counted as
  // official pause time (see gameSessionService's note 3). Both calls below
  // are therefore awaited inside this handler's own promise chain and never
  // surfaced to the caller; every failure is logged, never thrown.
  "game-stopped": (_d, ctx) => {
    const roomId = ctx?.room?.id;
    gameSessionService
      .endGame({ roomId })
      .then(async (record) => {
        if (!record) return; // No live session - a stray or duplicate Stop.
        console.log(
          `[session] Clock frozen for ${record.sessionId}: ` +
            `${record.completionSeconds}s (pause ${record.pauseSeconds}s, ` +
            `overtime ${record.overtimeSeconds}s, adjust ${record.displayAdjustmentSeconds}s).`
        );

        // ORDERING: endGame() above has already cleared the live session for
        // this room SYNCHRONOUSLY, before its first await - see its own
        // comment - so by the time this callback runs, finalizeSession()'s
        // STILL_RUNNING guard sees nothing live for `record.sessionId` and
        // will not refuse it. Calling finalize any earlier (or in parallel
        // with endGame rather than chained off its result) would race that
        // guard instead of clearing it.
        const outcome = await gameSessionService.finalizeSession({
          sessionId: record.sessionId,
          result: "ESCAPED",
          roomId,
          autoFinalized: true,
        });
        if (!outcome || !outcome.ok) {
          // A dialog no longer stands between Stop and a result, so this is
          // the only place left that can tell the venue an auto-save failed.
          console.error(
            `[session] Auto-save of ${record.sessionId} as ESCAPED failed: ` +
              `${outcome ? outcome.error : "finalizeSession returned nothing"}`
          );
          return; // Nothing new was written - no export to attempt.
        }
        console.log(
          `[session] ${record.sessionId} auto-saved as ESCAPED.`
        );

        // Same trigger, same never-throws contract, as the "finalize-session"
        // invoke handler below - see runWorkbookExport's own comment. A
        // locked or failing workbook must not turn a stopped game into an
        // error; it can only leave the spreadsheet stale until the next
        // export.
        await runWorkbookExport("finalize");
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

  /**
   * Permanently delete one finished session and every hint event it earned
   * (storage/sessionStore.js `deleteSession` - read its header before
   * touching this handler, it explains why the hints go too).
   *
   * NOT ROOM-SCOPED, for the same reason `get-analytics-report` is not: this
   * is the leaderboard modal deleting a row out of the cross-room journal,
   * not a room asking for its own state. A room id would have nothing to
   * scope - the session being deleted may belong to any room, or to a room
   * that no longer exists - so this channel is deliberately left out of
   * `roomScopedInvokes` below.
   *
   * REFUSES an IN_PROGRESS session rather than deleting it. That result
   * shape is not "finished, but the GM hasn't looked yet" - it is either a
   * game running right now, or a stopped game still waiting on the Finish
   * Game dialog, and in both cases something else owns that journal row.
   * `finalizeSession` (see "finalize-session" above) patches a session by
   * id; deleting the row out from under it would not cancel the game, it
   * would make the eventual finalize write silently vanish - the GM would
   * finish the game, see it succeed on their screen, and the journal would
   * simply not have it. Sending back SESSION_IN_PROGRESS instead of doing
   * that lets the modal tell the GM to finish (or abort) the game first.
   *
   * THE EXPORT RIDES ALONG, NEVER GATES THE REPLY - identical to how
   * "finalize-session" attaches `export` after its write: the journal write
   * is the permanent record and is complete before Excel is touched, and
   * `runWorkbookExport` (top of this file) cannot throw, so a locked or
   * failing workbook can only make `export.ok` false - it can never turn a
   * completed delete back into a failure the GM has to re-attempt.
   *
   * Never rejects. Every failure - a missing/blank id, an unknown id, a live
   * session, or a real I/O error out of the store - comes back as
   * `{ok: false, error, code}`, the same contract `get-analytics-report`
   * uses, so the modal always has a sentence to show and a code to branch on
   * rather than a rejected invoke.
   *
   * @param {{sessionId: string}} payload
   */
  "delete-session": async (payload) => {
    try {
      const sessionId = payload && payload.sessionId;
      if (typeof sessionId !== "string" || sessionId.trim() === "") {
        return {
          ok: false,
          error: "No session was specified to delete.",
          code: "MISSING_SESSION_ID",
        };
      }

      const existing = await sessionStore.getSession(sessionId);
      if (!existing) {
        return {
          ok: false,
          error: `Session ${sessionId} was not found - it may already have been deleted.`,
          code: "SESSION_NOT_FOUND",
        };
      }

      if (existing.result === "IN_PROGRESS") {
        return {
          ok: false,
          error:
            "This game is still in progress. Finish the game (or abort it) before deleting its record.",
          code: "SESSION_IN_PROGRESS",
        };
      }

      const outcome = await sessionStore.deleteSession(sessionId);
      return {
        ok: true,
        sessionId,
        removedHintEvents: outcome.removedHintEvents,
        export: await runWorkbookExport("manual"),
      };
    } catch (error) {
      console.error("[session] delete-session failed:", error);
      return {
        ok: false,
        error: error.message,
        code: error.code || "DELETE_FAILED",
      };
    }
  },

  /**
   * Per-row editing on the leaderboard: result, team name and Game Master,
   * fixed up after the fact. This exists BECAUSE Stop auto-saves a result the
   * instant the clock freezes now (see `game-stopped` above) - nobody
   * confirms it first, so this is the only place a wrong guess (or a mistyped
   * team name at Start) ever gets corrected.
   *
   * NOT ROOM-SCOPED, for the identical reason `get-analytics-report` and
   * `delete-session` are not: the leaderboard reads and edits across every
   * room at once, and a room id would have nothing of its own to scope an
   * edit like "fix this team's name" to.
   *
   * NOT ADMIN-GATED, AND THAT IS DELIBERATE. `delete-session` carries the
   * admin password because deleting a row is destructive and irreversible;
   * an edit here only ever replaces one value with another, on a record that
   * is just as editable a second later if the correction was wrong. Nothing
   * about it destroys anything, so it does not carry delete's friction - do
   * not add it to server/localServer.js's admin set.
   *
   * A PARTIAL PATCH, NOT A REPLACEMENT. Only the keys actually present in
   * `payload` are written; an absent key leaves the stored value exactly as
   * it was. `finalizeSession`'s patch (all five finish-dialog fields, every
   * time) is the wrong shape to reuse here - it would blank the team name or
   * the notes every time a GM corrected only the result.
   *
   * A RESULT CHANGE IS VALIDATED THROUGH gameResults.js, the same module and
   * the same rules `finalizeSession` uses for the Finish dialog: an ABORTED
   * edit with no reason is refused with the validator's own message, and
   * `aborted` / `abortReason` / `leaderboardEligible` are RE-DERIVED from the
   * new result rather than trusted from the payload, so an edited record ends
   * up indistinguishable from one that was recorded that way from the start.
   * The validation is run against the CURRENT record merged with the payload
   * (not the payload alone), because an edit that changes only `result` still
   * has to satisfy "an abort needs a reason", and that reason may already be
   * sitting on the stored record rather than in this call.
   *
   * CHANGING THE RESULT ALSO CLEARS `autoFinalized`. A human has now looked
   * at this game and said what actually happened, so the record is no longer
   * the Stop button's unconfirmed guess - see finalizeSession's own comment
   * on that flag, and `resumeSession`, which is the only other place that
   * reads it.
   *
   * THE EXPORT RIDES ALONG, NEVER GATES THE REPLY - identical to
   * `finalize-session` and `delete-session` above: the journal write is the
   * permanent record and is complete before Excel is touched, and
   * `runWorkbookExport` cannot throw, so a locked workbook can only make
   * `export.ok` false, never turn a completed edit back into a failure.
   *
   * Never rejects. Every failure - a missing/blank id, an unknown id, a
   * session still in progress, or an invalid result - comes back as
   * `{ok: false, error, code}`, the same contract `delete-session` uses.
   *
   * @param {{sessionId: string, teamName?: string, staffId?: string,
   *          staffName?: string, result?: string, abortReason?: string,
   *          notes?: string, leaderboardEligible?: boolean}} payload
   */
  "update-session-record": async (payload) => {
    try {
      const sessionId = payload && payload.sessionId;
      if (typeof sessionId !== "string" || sessionId.trim() === "") {
        return {
          ok: false,
          error: "No session was specified to update.",
          code: "MISSING_SESSION_ID",
        };
      }

      const existing = await sessionStore.getSession(sessionId);
      if (!existing) {
        return {
          ok: false,
          error: `Session ${sessionId} was not found.`,
          code: "SESSION_NOT_FOUND",
        };
      }

      // Same reason delete-session refuses this shape (see its comment
      // above): a game still running, or one stopped but still waiting on a
      // result, is owned by that other path and must not be edited out from
      // under it. Stop auto-saving a result immediately (see game-stopped)
      // means this should now be rare in practice, but a stray or corrupt
      // record can still be caught mid-write.
      if (existing.result === "IN_PROGRESS") {
        return {
          ok: false,
          error:
            "This game is still in progress. Finish the game (or abort it) before editing its record.",
          code: "SESSION_IN_PROGRESS",
        };
      }

      const patch = {};
      if ("teamName" in payload) patch.teamName = payload.teamName;
      if ("staffId" in payload) patch.staffId = payload.staffId;
      if ("staffName" in payload) patch.staffName = payload.staffName;

      if ("result" in payload) {
        const verdict = gameResults.validate({
          result: payload.result,
          abortReason:
            "abortReason" in payload ? payload.abortReason : existing.abortReason,
          notes: "notes" in payload ? payload.notes : existing.notes,
          leaderboardEligible:
            "leaderboardEligible" in payload
              ? payload.leaderboardEligible
              : existing.leaderboardEligible,
        });
        if (!verdict.ok) {
          return { ok: false, error: verdict.errors.join(" "), code: "INVALID" };
        }
        const details = verdict.details;
        patch.result = details.result;
        patch.aborted = details.aborted;
        patch.abortReason = details.abortReason;
        patch.leaderboardEligible = details.leaderboardEligible;
        if ("notes" in payload) patch.notes = details.notes;
        // A human just chose this result - it is no longer the Stop button's
        // unconfirmed guess. See finalizeSession's comment on this flag.
        patch.autoFinalized = false;
      } else {
        // The result is not changing, so none of its derived fields are
        // touched either - each of these is written only if the caller
        // actually sent it, exactly like teamName/staffId/staffName above.
        if ("abortReason" in payload) patch.abortReason = payload.abortReason;
        if ("notes" in payload) patch.notes = payload.notes;
        if ("leaderboardEligible" in payload) {
          patch.leaderboardEligible = payload.leaderboardEligible;
        }
      }

      const updated = await sessionStore.updateSession(sessionId, patch);
      return {
        ok: true,
        sessionId,
        record: updated,
        export: await runWorkbookExport("manual"),
      };
    } catch (error) {
      console.error("[session] update-session-record failed:", error);
      return {
        ok: false,
        error: error.message,
        code: error.code || "UPDATE_FAILED",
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
