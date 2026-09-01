// analytics/gameSessionService.js
//
// Stage 2 (LEADERBOARD_PLAN.md) — the live session and THE AUTHORITATIVE CLOCK.
//
// This module is the main process's record of the game currently being played.
// It is deliberately NOT the visual timer. `control_section/timer.js` remains a
// renderer-local `setInterval` counter with no timestamps: it is the GM's clock,
// it keeps counting down, it keeps honouring `+1`/`-1`, and its user-facing
// behaviour is unchanged. What Stage 2 adds is a *parallel* record built purely
// from `Date.now()` in the main process, fed by notifications out of that timer:
//
//     completionSeconds        = (endedAt - timerStartedAt)/1000 - Σ pauses
//     overtimeSeconds          = max(0, completionSeconds - officialDurationSeconds)
//     displayAdjustmentSeconds = Σ (±60)      // RECORDED, never subtracted
//
// The last line is the whole point of the split. A `+1` press moves the number
// the players see; it does not move the wall clock, so it must never move the
// leaderboard. Original test G.
//
// ---------------------------------------------------------------------------
// THE THREE MOMENTS THAT ARE EASY TO GET WRONG
// ---------------------------------------------------------------------------
//
// 1. START IS NOT WHEN THE COUNTDOWN BEGINS. `clues.js:startGame()` only sets
//    `startTimerAfterVideo = true` and plays the intro video; the countdown
//    starts when the video ends (`timer.js:5-13`). So `sessionCreatedAt` (Start
//    pressed) and `timerStartedAt` (countdown actually began) are two different
//    fields recording two different moments, and the official clock runs from
//    the SECOND one. With no intro video configured the display's `play()`
//    rejects and `secondWindow.js` fires `video-ended` anyway, so the countdown
//    still starts — just milliseconds later instead of minutes later.
//
// 2. FIRST START vs RESUME IS DECIDED HERE, NOT IN THE RENDERER.
//    `toggleTimer()` is start, pause AND resume, and a second control client
//    (a browser tab) can press it without the first one knowing. So both the
//    `timer-started` and `timer-resumed` channels land on the same
//    `notifyTimerRunning()` below, which reads its own state: no
//    `timerStartedAt` yet means first start, an open pause means resume,
//    anything else means a redundant notification and is ignored. Nothing here
//    assumes the order the buttons were pressed in.
//
// 3. THE STOP-PAUSE IS NOT A PAUSE. `stopGame()` pauses the timer on its way
//    out (`clues.js:547-549`). If that were counted as pause time every game
//    would be recorded short. Two independent defences: the renderer notifies
//    `game-stopped` BEFORE it pauses, and `stopGame()` here clears the live
//    session SYNCHRONOUSLY, before its first `await`, so the `timer-paused`
//    that follows a few milliseconds later finds nothing to pause and is
//    dropped. Neither defence relies on the other.
//
// A pause that is still open when the game ends IS counted, closed at
// `endedAt` — that is the "GM paused, then pressed Stop without resuming" case,
// where the paused stretch genuinely was not play time.
//
// ---------------------------------------------------------------------------
// TESTABILITY
// ---------------------------------------------------------------------------
//
// The clock arithmetic is exported as pure functions (`sumPauseMs`,
// `computeOvertimeSeconds`, `computeClock`) that touch neither the filesystem
// nor Electron. The stateful half resolves `storage/sessionStore.js` and
// `fileManager.js` lazily and accepts overrides through `configure()`, the same
// injectable pattern Stage 1's sessionStore uses — `fileManager.js` pulls in
// `path.js`, which reaches into Electron's `app` at require time, so it must
// never be required at the top of this file.

const DEFAULT_OFFICIAL_DURATION_SECONDS = 3600;

// Stage 3 replaced the team/staff placeholders with the Start Game dialog, but
// the fallbacks stay: `game-started` is a fire-and-forget notification over two
// transports, so a Start that carries no details (an older client, or a caller
// that has not been through the dialog) must still record a usable game rather
// than an empty string. The two constants live in control_section/gameDetails.js
// alongside the rules that decide when they are used.
const gameDetails = require("../control_section/gameDetails.js");

// Stage 4: the ONE definition of a clue's recorded identity, shared with the
// renderer (loaded there as a <script> defining `window.hintDetails`). The
// renderer builds the payload; this side normalizes it again, because
// `hint-sent` is fire-and-forget across two transports and this record is
// permanent.
const hintDetails = require("../control_section/hintDetails.js");
const PLACEHOLDER_TEAM_NAME = gameDetails.PLACEHOLDER_TEAM_NAME;
const PLACEHOLDER_STAFF_NAME = gameDetails.PLACEHOLDER_STAFF_NAME;

// Room stays fixed until Stage 8: multi-room depends on PLAN.md Phase 2, which
// is outside this feature. The fields are populated so nothing has to change
// shape when it lands.
const PLACEHOLDER_ROOM_ID = "default";
const PLACEHOLDER_ROOM_NAME = "Default Room";

// ---------------------------------------------------------------------------
// Pure clock arithmetic
// ---------------------------------------------------------------------------

/**
 * Total paused milliseconds. A segment with no `resumedAt` is still open and is
 * closed at `endedAt`.
 * @param {Array<{pausedAt: number, resumedAt: (number|null)}>} pauseSegments
 * @param {number} [endedAt] epoch ms used to close a still-open pause.
 * @returns {number}
 */
function sumPauseMs(pauseSegments, endedAt) {
  let total = 0;
  for (const segment of pauseSegments || []) {
    if (!segment || typeof segment.pausedAt !== "number") continue;
    const closedAt =
      typeof segment.resumedAt === "number" ? segment.resumedAt : endedAt;
    if (typeof closedAt !== "number") continue;
    const delta = closedAt - segment.pausedAt;
    if (delta > 0) total += delta;
  }
  return total;
}

/**
 * Overtime, floored at zero. A game finished at or under the official duration
 * has no overtime; original plan §7.3.
 * @returns {number}
 */
function computeOvertimeSeconds(completionSeconds, officialDurationSeconds) {
  const official = Number(officialDurationSeconds);
  if (!Number.isFinite(official) || official <= 0) return 0;
  return Math.max(0, Math.round(completionSeconds - official));
}

/**
 * The authoritative clock, as pure arithmetic over epoch milliseconds.
 *
 * `displayAdjustmentSeconds` is passed straight through: it is reported, never
 * applied. That is what keeps a `+1` press out of the leaderboard.
 *
 * @param {object} input
 * @param {number|null} input.timerStartedAt epoch ms the countdown began.
 * @param {number|null} input.endedAt epoch ms the game ended.
 * @param {Array<{pausedAt: number, resumedAt: (number|null)}>} [input.pauseSegments]
 * @param {number} [input.displayAdjustmentSeconds]
 * @param {number} [input.officialDurationSeconds]
 * @returns {{completionSeconds: number, pauseSeconds: number,
 *            overtimeSeconds: number, displayAdjustmentSeconds: number}}
 */
function computeClock({
  timerStartedAt,
  endedAt,
  pauseSegments = [],
  displayAdjustmentSeconds = 0,
  officialDurationSeconds = DEFAULT_OFFICIAL_DURATION_SECONDS,
}) {
  // A game stopped before the countdown ever began has no elapsed time. It is
  // still a real record (the GM pressed Start and Stop), just a zero-length one.
  if (typeof timerStartedAt !== "number" || typeof endedAt !== "number") {
    return {
      completionSeconds: 0,
      pauseSeconds: 0,
      overtimeSeconds: 0,
      displayAdjustmentSeconds,
    };
  }

  const pauseMs = sumPauseMs(pauseSegments, endedAt);
  const grossMs = Math.max(0, endedAt - timerStartedAt);
  // Rounded once, from milliseconds, rather than by summing rounded parts —
  // otherwise ten pauses could each contribute half a second of rounding error.
  const completionSeconds = Math.max(0, Math.round((grossMs - pauseMs) / 1000));

  return {
    completionSeconds,
    pauseSeconds: Math.round(pauseMs / 1000),
    overtimeSeconds: computeOvertimeSeconds(
      completionSeconds,
      officialDurationSeconds
    ),
    displayAdjustmentSeconds,
  };
}

// ---------------------------------------------------------------------------
// Dependencies (injectable; nothing Electron-flavoured is required eagerly)
// ---------------------------------------------------------------------------

let nowFn = () => Date.now();
let storeOverride = null;
let durationOverride = null;
let logger = console;

/**
 * Override the service's collaborators. Tests use this to run the whole
 * lifecycle with a fake clock and a temp-folder sessionStore; passing an empty
 * object restores nothing (each key is independent, pass `null` to reset one).
 * @param {{now?: (() => number)|null,
 *          store?: object|null,
 *          getOfficialDurationSeconds?: (() => number)|null,
 *          logger?: object|null}} [options]
 */
function configure(options = {}) {
  if ("now" in options) nowFn = options.now || (() => Date.now());
  if ("store" in options) storeOverride = options.store || null;
  if ("getOfficialDurationSeconds" in options) {
    durationOverride = options.getOfficialDurationSeconds || null;
  }
  if ("logger" in options) logger = options.logger || console;
}

function getStore() {
  if (storeOverride) return storeOverride;
  // Lazy: keeps this module loadable under plain `node --test`.
  return require("../storage/sessionStore.js");
}

/**
 * The official game length for the session about to start. Read once per
 * session and copied onto the record, so changing the room length later never
 * retroactively rewrites a past game's overtime.
 * @returns {number}
 */
function getOfficialDurationSeconds() {
  try {
    if (durationOverride) {
      const value = Number(durationOverride());
      if (Number.isFinite(value) && value > 0) return Math.round(value);
      return DEFAULT_OFFICIAL_DURATION_SECONDS;
    }
    // Lazy require: fileManager -> path.js -> electron `app`.
    return require("../fileManager.js").getOfficialDurationSeconds();
  } catch (error) {
    logger.error?.(
      "[session] Could not read officialDurationSeconds, using the default:",
      error
    );
    return DEFAULT_OFFICIAL_DURATION_SECONDS;
  }
}

// ---------------------------------------------------------------------------
// The live session
// ---------------------------------------------------------------------------
//
// At most one at a time, in memory. `live` is assigned and cleared
// SYNCHRONOUSLY at the top of startGame()/stopGame(), before any `await`, which
// is what makes the duplicate-Start guard and the stop-pause guard hold even
// when two control clients act in the same tick.

/**
 * @typedef {object} LiveSession
 * @property {string|null} sessionId null until the journal id is allocated.
 * @property {number} sessionCreatedAt epoch ms — Start was pressed.
 * @property {number|null} timerStartedAt epoch ms — the countdown began.
 * @property {Array<{pausedAt: number, resumedAt: (number|null)}>} pauseSegments
 * @property {number} displayAdjustmentSeconds
 * @property {number} officialDurationSeconds
 * @property {boolean} persisted the IN_PROGRESS record reached the journal.
 */

/** @type {LiveSession|null} */
let live = null;

function isoOrNull(epochMs) {
  return typeof epochMs === "number" ? new Date(epochMs).toISOString() : null;
}

/** Local-time `YYYY-MM-DD` — the operator's calendar day, not UTC. */
function formatGameDate(epochMs) {
  const date = new Date(epochMs);
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * The full session record for a live session, in the shape Stage 1's journal
 * stores (LEADERBOARD_PLAN.md "Storage model").
 */
function buildRecord(session, { result, endedAt, abortReason, leaderboardEligible }) {
  const clock = computeClock({
    timerStartedAt: session.timerStartedAt,
    endedAt: typeof endedAt === "number" ? endedAt : null,
    pauseSegments: session.pauseSegments,
    displayAdjustmentSeconds: session.displayAdjustmentSeconds,
    officialDurationSeconds: session.officialDurationSeconds,
  });

  const finished = result !== "IN_PROGRESS";

  return {
    sessionId: session.sessionId,
    roomId: PLACEHOLDER_ROOM_ID,
    roomName: PLACEHOLDER_ROOM_NAME,
    gameId: null,

    // Stage 3: captured by the Start Game dialog and carried on the live
    // session from the moment Start was pressed, so a mid-game staff edit
    // cannot rewrite who actually ran this game.
    teamName: session.teamName,
    teamSize: session.teamSize,
    staffId: session.staffId,
    staffName: session.staffName,

    gameDate: formatGameDate(session.sessionCreatedAt),
    sessionCreatedAt: isoOrNull(session.sessionCreatedAt),
    timerStartedAt: isoOrNull(session.timerStartedAt),
    gameEndedAt: finished ? isoOrNull(endedAt) : null,

    result,
    completionSeconds: finished ? clock.completionSeconds : 0,
    overtimeSeconds: finished ? clock.overtimeSeconds : 0,
    officialDurationSeconds: session.officialDurationSeconds,
    pauseSeconds: finished ? clock.pauseSeconds : 0,
    displayAdjustmentSeconds: session.displayAdjustmentSeconds,

    // Stage 4: the live counter, incremented synchronously by
    // recordHintSent(). Counted in memory rather than by re-reading
    // hint-events.json so that finalize cannot race a hint write that is still
    // in the queue behind it.
    hintCount: session.hintCount,
    aborted: result === "ABORTED",
    abortReason: abortReason || null,
    leaderboardEligible:
      typeof leaderboardEligible === "boolean"
        ? leaderboardEligible
        : result === "ESCAPED",
    notes: "",
  };
}

/**
 * Start pressed. Creates the live session and appends an IN_PROGRESS record.
 *
 * DUPLICATE STARTS. Guarded here in the main process, not in the renderer,
 * because a second control client can press Start independently:
 *
 *   - a live session whose countdown has NOT begun is the same game — a double
 *     click, or the GM restarting the intro video. The existing session is
 *     kept and nothing new is written.
 *   - a live session whose countdown HAS begun is a previous game the GM never
 *     stopped. It is finalized as ABORTED and excluded from the leaderboard,
 *     rather than left IN_PROGRESS forever, so a new game still produces
 *     exactly one new record. (Stage 5's orphan prompt then only has to deal
 *     with sessions abandoned by a crash or a quit, not by an ordinary
 *     restart.)
 *
 * @param {{teamName?: string, teamSize?: (number|string|null),
 *          staffId?: string|null, staffName?: string}} [details] the Start Game
 *   dialog's values. Normalized here, not trusted: see control_section/
 *   gameDetails.js. Absent or partial details fall back to the placeholders,
 *   which is exactly the Stage 2 behaviour.
 * @returns {Promise<{session: object, duplicate: boolean, supersededSessionId: (string|null)}>}
 */
async function startGame(details) {
  const startedAt = nowFn();
  const normalized = gameDetails.normalize(details);
  let superseded = null;

  if (live) {
    if (live.timerStartedAt === null) {
      return {
        session: getActiveSession(),
        duplicate: true,
        supersededSessionId: null,
      };
    }
    superseded = live.sessionId;
    await stopGame({
      result: "ABORTED",
      abortReason: "Superseded by a new game start",
      leaderboardEligible: false,
      endedAt: startedAt,
    });
  }

  const session = {
    sessionId: null,
    // Stage 4: resolved once startGame() has finished trying to allocate the
    // session id. A hint sent in the gap between Start and that id landing
    // (a very fast GM, or a slow disk) waits on this rather than being dropped.
    idReady: null,
    hintCount: 0,
    sessionCreatedAt: startedAt,
    teamName: normalized.teamName,
    teamSize: normalized.teamSize,
    staffId: normalized.staffId,
    staffName: normalized.staffName,
    timerStartedAt: null,
    pauseSegments: [],
    displayAdjustmentSeconds: 0,
    officialDurationSeconds: getOfficialDurationSeconds(),
    persisted: false,
  };
  // Assigned BEFORE the first await: a second Start in the same tick now sees
  // a live session and takes the duplicate branch above.
  live = session;

  let markIdReady;
  session.idReady = new Promise((resolve) => {
    markIdReady = resolve;
  });

  try {
    const store = getStore();
    session.sessionId = await store.nextSessionId(new Date(startedAt));
    // The session may have been superseded or stopped while the id was being
    // allocated; if so this one is no longer the live session and must not
    // write anything.
    if (live !== session) {
      return {
        session: null,
        duplicate: false,
        supersededSessionId: superseded,
      };
    }
    await store.appendSession(buildRecord(session, { result: "IN_PROGRESS" }));
    session.persisted = true;
  } catch (error) {
    // A game that cannot be recorded is still a game that has to run. Keep the
    // in-memory session so the clock is right if storage recovers by finalize
    // time; the finalize path re-appends when `persisted` is false.
    logger.error?.("[session] Failed to create the session record:", error);
  } finally {
    // In a `finally` so the early `return` above (superseded mid-allocation)
    // still releases anyone waiting - a hint write must never hang forever.
    markIdReady();
  }

  return {
    session: getActiveSession(),
    duplicate: false,
    supersededSessionId: superseded,
  };
}

/**
 * One hint reached the player screen. Stage 4's whole job.
 *
 * Called from the `hint-sent` notification, whose payload carries only what the
 * RENDERER can know - the clue's identity snapshot. Everything else is stamped
 * here, in the main process:
 *
 *   sequenceNumber  - `hintCount + 1`, assigned SYNCHRONOUSLY. Two sends in the
 *                     same tick therefore get 1 and 2 in send order, and the
 *                     numbering cannot drift from `hintCount` on the session.
 *                     (sessionStore.appendHintEvent would assign one too, but
 *                     only per completed write; deciding it here is what keeps
 *                     the two counters provably equal.)
 *   elapsedSeconds  - THE AUTHORITATIVE CLOCK, computed from this session's own
 *                     timestamps with pause time removed, exactly as the
 *                     finalize path does. Never the renderer's opinion: a
 *                     throttled background tab showed 01:50 against a real 21
 *                     seconds during Stage 2. A hint sent before the countdown
 *                     begins (during the intro video) is elapsed 0.
 *   staff / room    - copied from the session, so a mid-game staff edit cannot
 *                     rewrite who sent an earlier hint.
 *
 * A send with no live session is NOT an error. The GM is allowed to push a clue
 * to the display outside a game; it simply is not part of any session's record.
 *
 * @param {object} payload the renderer's `hintDetails.describeSend()` output.
 * @returns {Promise<object|null>} the stored row, or null if nothing was recorded.
 */
async function recordHintSent(payload) {
  if (!live) return null; // No game running - silently not recorded.

  const details = hintDetails.normalize(payload);
  if (!details) return null; // Nothing recordable in the payload.

  const session = live;
  const at = nowFn();
  const elapsedSeconds = currentElapsedSeconds(session, at);

  // Synchronous, before any await: this is what makes the sequence numbers
  // total-ordered and keeps `hintCount` and the row count equal.
  session.hintCount += 1;
  const sequenceNumber = session.hintCount;

  const record = {
    sessionId: session.sessionId,
    sequenceNumber,
    roomId: PLACEHOLDER_ROOM_ID,
    clueId: details.clueId,
    containerId: details.containerId,
    containerName: details.containerName,
    clueLabel: details.clueLabel,
    clueText: details.clueText,
    hintType: details.hintType,
    sentAt: isoOrNull(at),
    elapsedSeconds,
    staffId: session.staffId,
    staffName: session.staffName,
  };

  try {
    if (!record.sessionId) {
      // Start is still allocating the id. Wait for it rather than dropping a
      // hint the players have already seen.
      await session.idReady;
      record.sessionId = session.sessionId;
    }
    if (!record.sessionId) {
      logger.error?.(
        "[session] A hint was sent but the session has no id; it was not recorded.",
        record.clueLabel
      );
      return null;
    }
    return await getStore().appendHintEvent(record);
  } catch (error) {
    logger.error?.("[session] Failed to record a hint event:", error);
    return null;
  }
}

/**
 * Official elapsed seconds for a live session as of `at` - the same arithmetic
 * the finalize path uses, so a hint's elapsed and the game's completion time
 * can never be computed two different ways. An open pause is closed at `at`,
 * which is what excludes paused time from a hint sent while paused.
 */
function currentElapsedSeconds(session, at) {
  return computeClock({
    timerStartedAt: session.timerStartedAt,
    endedAt: session.timerStartedAt === null ? null : at,
    pauseSegments: session.pauseSegments,
    officialDurationSeconds: session.officialDurationSeconds,
  }).completionSeconds;
}

/**
 * The countdown is running. Serves BOTH the `timer-started` and
 * `timer-resumed` channels — see note 2 at the top of this file. The renderer's
 * opinion about which one it is is not trusted; this decides from its own
 * state.
 * @returns {"started"|"resumed"|"ignored"}
 */
function notifyTimerRunning() {
  if (!live) return "ignored";
  const at = nowFn();

  if (live.timerStartedAt === null) {
    live.timerStartedAt = at;
    // Persist the moment the official clock started, so an orphaned session
    // (crash, power cut) still carries it for Stage 5 to finalize against.
    persistPatch(live, { timerStartedAt: isoOrNull(at) });
    return "started";
  }

  const open = openPause(live);
  if (open) {
    open.resumedAt = at;
    return "resumed";
  }

  // Already running — a redundant notification (e.g. a second control client
  // echoing a state it already had). Nothing to record.
  return "ignored";
}

/**
 * The countdown was paused. Ignored when there is no live session, when the
 * countdown never started, or when a pause is already open — `pauseTimer()` is
 * also reached from `resetTimer()`, and a paused clock cannot pause again.
 * @returns {"paused"|"ignored"}
 */
function notifyTimerPaused() {
  if (!live) return "ignored";
  if (live.timerStartedAt === null) return "ignored";
  if (openPause(live)) return "ignored";
  live.pauseSegments.push({ pausedAt: nowFn(), resumedAt: null });
  return "paused";
}

/**
 * `+1` / `-1`. Accumulated for the record and NEVER subtracted from elapsed —
 * that separation is the entire reason this service exists alongside the
 * visual timer.
 * @param {number} deltaSeconds normally ±60.
 * @returns {number|null} the running total, or null when there is no session.
 */
function notifyTimerAdjusted(deltaSeconds) {
  if (!live) return null;
  const delta = Number(deltaSeconds);
  if (!Number.isFinite(delta) || delta === 0) return live.displayAdjustmentSeconds;
  live.displayAdjustmentSeconds += Math.round(delta);
  return live.displayAdjustmentSeconds;
}

/**
 * Stop pressed. Finalizes the live session.
 *
 * Stage 2 finalizes as ESCAPED with `leaderboardEligible: true`, matching the
 * assumption the app makes today (the player screen has always just said
 * `ESCAPED! Time : …`). Stage 5 replaces that with the Finish Game dialog's
 * ESCAPED / FAILED / ABORTED choice; the signature already takes the values it
 * will pass.
 *
 * `live` is cleared synchronously, before the first await — that is what makes
 * the `timer-paused` fired moments later by `stopGame()`'s own `toggleTimer()`
 * a no-op, and what makes a double Stop finalize exactly once.
 *
 * @param {{result?: string, abortReason?: string|null,
 *          leaderboardEligible?: boolean, endedAt?: number}} [options]
 * @returns {Promise<object|null>} the stored record, or null if nothing was live.
 */
async function stopGame(options = {}) {
  if (!live) return null;

  const session = live;
  live = null; // synchronous: see the note above.

  const endedAt = typeof options.endedAt === "number" ? options.endedAt : nowFn();
  const record = buildRecord(session, {
    result: options.result || "ESCAPED",
    endedAt,
    abortReason: options.abortReason,
    leaderboardEligible: options.leaderboardEligible,
  });

  try {
    const store = getStore();
    if (!session.sessionId) {
      // Session creation failed earlier; allocate an id now so the game is
      // still recorded rather than lost.
      session.sessionId = await store.nextSessionId(new Date(session.sessionCreatedAt));
      record.sessionId = session.sessionId;
    }
    if (session.persisted) {
      return await store.updateSession(session.sessionId, record);
    }
    return await store.appendSession(record);
  } catch (error) {
    logger.error?.("[session] Failed to finalize the session record:", error);
    return record;
  }
}

/**
 * A read-only snapshot of the live session, including the clock as it stands
 * right now. Used by `get-active-session` for diagnostics and by any second
 * control client that needs to know a game is already running.
 * @returns {object|null}
 */
function getActiveSession() {
  if (!live) return null;
  const at = nowFn();
  const clock = computeClock({
    timerStartedAt: live.timerStartedAt,
    endedAt: live.timerStartedAt === null ? null : at,
    pauseSegments: live.pauseSegments,
    displayAdjustmentSeconds: live.displayAdjustmentSeconds,
    officialDurationSeconds: live.officialDurationSeconds,
  });

  return {
    sessionId: live.sessionId,
    teamName: live.teamName,
    teamSize: live.teamSize,
    staffId: live.staffId,
    staffName: live.staffName,
    sessionCreatedAt: isoOrNull(live.sessionCreatedAt),
    timerStartedAt: isoOrNull(live.timerStartedAt),
    running: live.timerStartedAt !== null && !openPause(live),
    paused: Boolean(openPause(live)),
    officialDurationSeconds: live.officialDurationSeconds,
    elapsedSeconds: clock.completionSeconds,
    pauseSeconds: clock.pauseSeconds,
    displayAdjustmentSeconds: live.displayAdjustmentSeconds,
    hintCount: live.hintCount,
    persisted: live.persisted,
  };
}

/** Test/shutdown hook: drop the live session without writing anything. */
function resetForTests() {
  live = null;
}

function openPause(session) {
  const last = session.pauseSegments[session.pauseSegments.length - 1];
  return last && last.resumedAt === null ? last : null;
}

/**
 * Fire-and-forget journal patch. Never awaited by a notification handler: a
 * slow or failed disk write must not delay or break the in-memory clock, which
 * is what the record is actually derived from.
 *
 * The write is handed to sessionStore SYNCHRONOUSLY rather than from inside a
 * `.then()`. That matters: sessionStore serializes every write through one
 * promise chain, so enqueueing here and now is what guarantees this patch lands
 * BEFORE the finalize that a later Stop enqueues. Deferring the enqueue by even
 * one microtask puts the patch behind the finalize instead, and a mid-game
 * patch that lands after the game is over can resurrect a stale copy of the
 * record.
 */
function persistPatch(session, patch) {
  if (!session.persisted || !session.sessionId) return;
  try {
    getStore()
      .updateSession(session.sessionId, patch)
      .catch((error) =>
        logger.error?.("[session] Failed to update the session record:", error)
      );
  } catch (error) {
    logger.error?.("[session] Failed to update the session record:", error);
  }
}

module.exports = {
  DEFAULT_OFFICIAL_DURATION_SECONDS,
  PLACEHOLDER_TEAM_NAME,
  PLACEHOLDER_STAFF_NAME,
  normalizeGameDetails: gameDetails.normalize,
  validateGameDetails: gameDetails.validate,
  PLACEHOLDER_ROOM_ID,
  PLACEHOLDER_ROOM_NAME,

  // Pure clock arithmetic — no fs, no Electron.
  sumPauseMs,
  computeOvertimeSeconds,
  computeClock,

  configure,
  getOfficialDurationSeconds,

  startGame,
  stopGame,
  notifyTimerRunning,
  notifyTimerPaused,
  notifyTimerAdjusted,
  recordHintSent,
  getActiveSession,
  resetForTests,
};
