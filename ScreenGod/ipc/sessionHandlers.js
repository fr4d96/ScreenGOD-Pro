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
  "game-started": (data) => {
    gameSessionService
      .startGame(data)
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

  // Stop pressed. Stage 2 finalizes as ESCAPED, matching today's automatic
  // assumption; Stage 5's Finish Game dialog will pass a real result here.
  "game-stopped": () => {
    gameSessionService
      .stopGame({ result: "ESCAPED", leaderboardEligible: true })
      .then((record) => {
        if (!record) return; // No live session - a stray or duplicate Stop.
        console.log(
          `[session] Finalized ${record.sessionId}: ${record.result}, ` +
            `${record.completionSeconds}s (pause ${record.pauseSeconds}s, ` +
            `overtime ${record.overtimeSeconds}s, adjust ${record.displayAdjustmentSeconds}s)`
        );
      })
      .catch((error) => console.error("[session] game-stopped failed:", error));
  },

  // `timer-started` and `timer-resumed` intentionally share one body. The
  // renderer cannot reliably tell a first start from a resume (a second control
  // client may have pressed the button), so the service decides from its own
  // state and the channel name is only a hint about the sender's belief.
  "timer-started": () => gameSessionService.notifyTimerRunning(),
  "timer-resumed": () => gameSessionService.notifyTimerRunning(),

  "timer-paused": () => gameSessionService.notifyTimerPaused(),

  "timer-adjusted": (data) =>
    gameSessionService.notifyTimerAdjusted(data && data.deltaSeconds),

  // Stage 4: a hint reached the player screen. The renderer sends only the
  // clue identity snapshot it alone can build (clue text / image filename,
  // container name); the session, the sequence number and above all the
  // elapsed time are stamped in the service, from the authoritative clock.
  //
  // A hint with no live session is NOT an error - the GM may push a clue to
  // the display outside a game - so this logs nothing in that case.
  "hint-sent": (data) => {
    gameSessionService
      .recordHintSent(data)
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
  "get-official-duration-seconds": async () =>
    gameSessionService.getOfficialDurationSeconds(),

  // Diagnostics, and how a second control client discovers that a game is
  // already under way. Read-only.
  "get-active-session": async () => gameSessionService.getActiveSession(),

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

module.exports = { register, eventHandlers, invokeHandlers };
