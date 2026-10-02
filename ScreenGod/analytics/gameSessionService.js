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
// 4. THE STOP→RESUME INTERVAL IS A PAUSE. `resumeSession()` un-stops a game
//    the GM stopped by accident. The clock was NOT running between the Stop
//    and the Resume, so that stretch is pushed onto `pauseSegments` as an
//    explicit CLOSED segment before the live session is restored. Two
//    consequences fall out of doing it that way rather than by leaving a pause
//    open: the renderer's `timer-resumed` (fired when the countdown restarts a
//    moment later) finds no open pause and is correctly ignored, so the
//    dropped stop-pause of note 3 is never resurrected; and a game that was
//    ALREADY paused when Stop was pressed has its still-open segment closed at
//    the resume instead, so the interval is counted exactly once rather than
//    twice over.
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

// Stage 5: the three results, the eligibility default and the validation the
// Finish Game dialog runs. Required here for the same reason gameDetails is —
// `finalize-session` is reachable over two transports and writes a PERMANENT
// record, so the dialog's rules are enforced again on this side.
const gameResults = require("../control_section/gameResults.js");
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
let roomOverride = null;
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
  if ("getRoomIdentity" in options) roomOverride = options.getRoomIdentity || null;
  if ("logger" in options) logger = options.logger || console;
}

function getStore() {
  if (storeOverride) return storeOverride;
  // Lazy: keeps this module loadable under plain `node --test`.
  return require("../storage/sessionStore.js");
}

/**
 * The room this session belongs to, read once per session and copied onto the
 * record. Same lazy/injectable shape as the duration above, and the same
 * reason: a room renamed later must not rewrite games already played in it.
 *
 * Falls back to the placeholders on any failure — a config that cannot be read
 * must never stop a game starting.
 *
 * @returns {{roomId: string, roomName: string}}
 */
function getRoomIdentity(explicitRoomId) {
  try {
    if (roomOverride) {
      const room = roomOverride() || {};
      return {
        roomId: String(room.roomId || PLACEHOLDER_ROOM_ID),
        roomName: String(room.roomName || PLACEHOLDER_ROOM_NAME),
      };
    }
    // A named room, when the caller knows which one it is asking about - a
    // control page is bound to ITS room, not to whichever room happens to be
    // "active" on the server. Without this every tab reported the active
    // room's name, so a second room's console showed the first room's title
    // and stamped it on that room's auto team names.
    const given = typeof explicitRoomId === "string" ? explicitRoomId.trim() : "";
    if (given) {
      const room = require("../server/roomRegistry.js").getRoom(given);
      if (room) {
        return { roomId: room.id, roomName: room.name || PLACEHOLDER_ROOM_NAME };
      }
    }

    const fileManager = require("../fileManager.js");
    return {
      roomId: fileManager.getRoomId(),
      roomName: fileManager.getRoomName(),
    };
  } catch (error) {
    logger.error?.(
      "[session] Could not read the room identity, using the default:",
      error
    );
    return { roomId: PLACEHOLDER_ROOM_ID, roomName: PLACEHOLDER_ROOM_NAME };
  }
}

/**
 * The official game length for the session about to start. Read once per
 * session and copied onto the record, so changing the room length later never
 * retroactively rewrites a past game's overtime.
 * @returns {number}
 */
function getOfficialDurationSeconds(explicitRoomId) {
  try {
    if (durationOverride) {
      const value = Number(durationOverride());
      if (Number.isFinite(value) && value > 0) return Math.round(value);
      return DEFAULT_OFFICIAL_DURATION_SECONDS;
    }
    // The named room's own length, when the caller knows which room it means.
    const given = typeof explicitRoomId === "string" ? explicitRoomId.trim() : "";
    if (given) {
      const room = require("../server/roomRegistry.js").getRoom(given);
      if (room) {
        const value = Number(room.loadConfig().officialDurationSeconds);
        if (Number.isFinite(value) && value > 0) return Math.round(value);
        return DEFAULT_OFFICIAL_DURATION_SECONDS;
      }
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
 * @property {boolean} noHints team asked not to receive hints.
 * @property {boolean} onFire team is doing great; never true with `struggling`.
 * @property {boolean} struggling team is doing badly; never true with `onFire`.
 * @property {boolean} persisted the IN_PROGRESS record reached the journal.
 */

// ONE LIVE SESSION PER ROOM.
//
// This was a single module-level `live` until the multi-room merge, which was
// correct while one console drove one room. The venue runs three rooms at once
// off one server: with a single slot, a second room's Start superseded the
// first room's game and recorded it ABORTED - destroying a game that was still
// being played, in another room, by people who were still in it.
//
// Keyed by roomId. Every entry point takes an optional trailing roomId and
// falls back to the ACTIVE room, so a caller that predates rooms (and the
// tests) keeps working unchanged against a single default room.
//
// Read through getLive() at the point of use rather than snapshotted at
// function entry: resumeSession() deliberately re-checks after its only await,
// and a snapshot would hand it a stale answer.

/** @type {Map<string, LiveSession>} */
const liveByRoom = new Map();

/** The room a call is about: explicit, else whichever room is active. */
function resolveRoomId(explicit) {
  const given = typeof explicit === "string" ? explicit.trim() : "";
  if (given) return given;
  try {
    return getRoomIdentity().roomId;
  } catch (error) {
    return PLACEHOLDER_ROOM_ID;
  }
}

/** @returns {LiveSession|null} */
function getLive(roomId) {
  return liveByRoom.get(roomId) || null;
}

function setLive(roomId, session) {
  liveByRoom.set(roomId, session);
}

function clearLive(roomId) {
  liveByRoom.delete(roomId);
}

function getPending(roomId) {
  return pendingByRoom.get(roomId) || null;
}

function setPending(roomId, value) {
  if (value) pendingByRoom.set(roomId, value);
  else pendingByRoom.delete(roomId);
}

/**
 * Stage 5's SECOND phase slot.
 *
 * `endGame()` moves the live session here: the clock is stopped, the numbers
 * are frozen and written, but the GM has not chosen a result yet because the
 * Finish Game dialog is still on screen. It holds only the stored record and
 * its id — no clock, nothing that can keep running.
 *
 * It exists so that `get-pending-finish` can hand the dialog the frozen
 * numbers to display, and so that a Stop pressed again re-opens the same
 * dialog instead of doing nothing. It is NOT what makes finalization safe:
 * `finalizeSession()` reads the journal, so it works just as well after a
 * restart, when this slot is empty.
 *
 * Keyed by roomId, for the same reason the live sessions are.
 *
 * `session` and `stoppedAt` are the resume handle endGame() parks here; they
 * are dropped, leaving the rest of the entry intact, when the window for an
 * undo closes (endResumeWindow()).
 *
 * @type {Map<string, {sessionId: string|null, record: object,
 *                     session: object|null, stoppedAt: number|null,
 *                     resumeClosedByReset: (boolean|undefined)}>}
 */
const pendingByRoom = new Map();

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
function buildRecord(
  session,
  { result, endedAt, abortReason, leaderboardEligible, notes, frozen }
) {
  const clock = computeClock({
    timerStartedAt: session.timerStartedAt,
    endedAt: typeof endedAt === "number" ? endedAt : null,
    pauseSegments: session.pauseSegments,
    displayAdjustmentSeconds: session.displayAdjustmentSeconds,
    officialDurationSeconds: session.officialDurationSeconds,
  });

  // `frozen` is Stage 5's two-phase finalize (see endGame below): the clock
  // has been stopped and the numbers are final, but the GM has not yet said
  // what the result was. Such a record keeps `result: "IN_PROGRESS"` — so it
  // is still visibly unfinalized, and still picked up by the orphan scan if
  // the app dies with the Finish dialog open — while carrying real
  // completion/overtime/pause figures and a real `gameEndedAt`.
  const finished = result !== "IN_PROGRESS" || frozen === true;

  return {
    sessionId: session.sessionId,
    // Captured on the live session when the game started, not read again here:
    // renaming the room mid-game must not rewrite the record being written.
    roomId: session.roomId || PLACEHOLDER_ROOM_ID,
    roomName: session.roomName || PLACEHOLDER_ROOM_NAME,
    gameId: null,

    // Stage 3: captured by the Start Game dialog and carried on the live
    // session from the moment Start was pressed, so a mid-game staff edit
    // cannot rewrite who actually ran this game.
    teamName: session.teamName,
    teamSize: session.teamSize,
    staffId: session.staffId,
    staffName: session.staffName,

    // Set by the GM during the game and kept as they stood at the end, so
    // history can show which teams asked for no hints or were flying.
    noHints: session.noHints === true,
    onFire: session.onFire === true,
    struggling: session.struggling === true,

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
    notes: typeof notes === "string" ? notes : "",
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
 * DETAILS ARE NO LONGER EXPECTED HERE. Start now begins the game IMMEDIATELY
 * and opens the Start Game dialog alongside it, so the normal call carries
 * nothing at all and the session is created with the auto team name and staff
 * `Unknown`. What the GM types afterwards arrives on `update-session-details`
 * (see updateSessionDetails below). The parameter stays because it costs
 * nothing and a caller that DOES know the details up front — a test, a future
 * booking-sheet integration — should not have to make two calls.
 *
 * @param {{teamName?: string, teamSize?: (number|string|null),
 *          staffId?: string|null, staffName?: string,
 *          knownSessionId?: (string|null)}} [details] optional up-front
 *   values. Normalized here, not trusted: see control_section/gameDetails.js.
 *   Absent or partial details fall back to the placeholders, which is exactly
 *   the Stage 2 behaviour. `knownSessionId` is not part of that normalization
 *   - see the stale-Start check below.
 * @returns {Promise<{session: object, duplicate: boolean, stale?: boolean,
 *                    supersededSessionId: (string|null)}>}
 */
async function startGame(details, explicitRoomId) {
  const roomId = resolveRoomId(explicitRoomId);
  const startedAt = nowFn();
  // The room is read once, here, and carried on the live session. It feeds both
  // the record's room fields and the auto team name a blank Team Name becomes
  // ("03/09/2026 11:15 - Gold Heist"), so the two can never disagree.
  const room = getRoomIdentity(roomId);
  const normalized = gameDetails.normalize(details, {
    now: new Date(startedAt),
    roomName: room.roomName,
  });
  let superseded = null;

  // STALE STARTS. A Start sent over a weak connection (a laggy iPad) can sit
  // in a TCP buffer and arrive after the GM has already started a new game
  // from the room PC - by the time it lands, superseding the live session
  // would abort the very game the GM is watching run. The client attaches the
  // id of the session IT believed was live when the tap happened
  // (`knownSessionId`, null if it believed none was); a live, started session
  // whose id disagrees with that belief means this Start is talking about a
  // world that no longer exists, so it is dropped rather than acted on.
  //
  // `"knownSessionId" in details` (not merely a truthy value) is what lets a
  // client that has never heard of this field - an older build, or a test
  // that only cares about teamName - fall through to today's behaviour
  // unchanged: the field's ABSENCE is not evidence of anything.
  const hasKnownSessionId =
    Boolean(details) && Object.prototype.hasOwnProperty.call(details, "knownSessionId");
  const knownSessionId = hasKnownSessionId ? asTrimmed(details.knownSessionId) || null : undefined;

  if (getLive(roomId)) {
    if (getLive(roomId).timerStartedAt === null) {
      return {
        session: getActiveSession(),
        duplicate: true,
        supersededSessionId: null,
      };
    }

    if (hasKnownSessionId && knownSessionId !== getLive(roomId).sessionId) {
      logger.warn?.(
        `[session] Stale Start ignored for room ${roomId}: client believed ` +
          `${knownSessionId || "no session"} was live, but ${getLive(roomId).sessionId} ` +
          `is running. Nothing changed.`
      );
      return {
        session: getActiveSession(),
        duplicate: false,
        stale: true,
        supersededSessionId: null,
      };
    }

    superseded = getLive(roomId).sessionId;
    await stopGame({
      result: "ABORTED",
      abortReason: gameResults.SUPERSEDED_ABORT_REASON,
      leaderboardEligible: false,
      endedAt: startedAt,
    });
  }

  const session = {
    sessionId: null,
    roomId: room.roomId,
    roomName: room.roomName,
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
    // Every new game starts with the flags clear; they belong to this session
    // and not to the room, so nothing carries over from the last team.
    noHints: false,
    onFire: false,
    struggling: false,
    timerStartedAt: null,
    pauseSegments: [],
    displayAdjustmentSeconds: 0,
    officialDurationSeconds: getOfficialDurationSeconds(roomId),
    persisted: false,
  };
  // Assigned BEFORE the first await: a second Start in the same tick now sees
  // a live session and takes the duplicate branch above.
  setLive(roomId, session);

  // A new game has begun, so the previous one can no longer be un-stopped.
  // Only the in-memory resume handle is dropped: `pendingFinish.record` stays,
  // because the Finish dialog may still be on screen waiting for a RESULT for
  // that game, and that is still a perfectly valid thing to record.
  if (getPending(roomId)) getPending(roomId).session = null;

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
    if (getLive(roomId) !== session) {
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

// ---------------------------------------------------------------------------
// Details filled in AFTER the game started
// ---------------------------------------------------------------------------
//
// Start no longer waits for the Start Game dialog. Pressing Start begins the
// game — intro video, timer armed, session created — and the dialog opens
// beside it for the GM to fill in while the room is running. So the details
// can no longer ride on `game-started`, and there are now TWO places holding
// them by the time they arrive:
//
//   - the LIVE session, which is what endGame()/stopGame() build the final
//     record from;
//   - the IN_PROGRESS record already in the journal, which is what the orphan
//     prompt and any second control client read.
//
// Both are updated, and the journal write is a MINIMAL PATCH — team and staff
// fields only. That is not a micro-optimisation: `hintCount` lives on the same
// record and is incremented in memory by hints the GM can send while this
// dialog is open, so writing a whole rebuilt record here could roll the count
// back to whatever it was when the patch was composed.
//
// THE ONE RULE ABOUT NAMES: a real name replaces the auto one, and nothing
// ever replaces a real name with the auto one. A blank Team Name means "I did
// not type one", not "call it Unnamed" — the session already carries the auto
// name main stamped on it at Start, and it stands. Same for the Game Master:
// no selection leaves whatever the session has (normally `Unknown`), because a
// game that has already started cannot be held hostage to a dropdown.

/**
 * The subset of `details` that was actually supplied, in record shape.
 *
 * Keys the GM left blank are ABSENT from the result rather than present-and-
 * empty, which is what makes "never overwrite a real value with a placeholder"
 * fall out of a plain shallow merge instead of needing a special case at each
 * call site.
 *
 * `teamSize` is the exception: it is included whenever the key was sent at
 * all, blank included, because blank means `null` there and a GM must be able
 * to clear a size they typed by mistake.
 *
 * @param {object} [raw]
 * @returns {{teamName?: string, teamSize?: (number|null),
 *            staffId?: string, staffName?: string, noHints?: boolean,
 *            onFire?: boolean, struggling?: boolean}}
 */
function buildDetailsPatch(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const patch = {};

  const teamName = asTrimmed(source.teamName);
  if (teamName) patch.teamName = teamName;

  if ("teamSize" in source) {
    patch.teamSize = gameDetails.parseTeamSize(source.teamSize);
  }

  const staffId = asTrimmed(source.staffId);
  if (staffId) {
    patch.staffId = staffId;
    patch.staffName = asTrimmed(source.staffName) || PLACEHOLDER_STAFF_NAME;
  }

  // Flags are included only when the key was sent, like teamSize, so the
  // Start dialog's save cannot clear a flag the GM set from the console.
  if ("noHints" in source) patch.noHints = source.noHints === true;
  if ("onFire" in source) patch.onFire = source.onFire === true;
  if ("struggling" in source) patch.struggling = source.struggling === true;

  // On fire and struggling cannot both be true. Whichever is being switched on
  // clears the other here rather than in the UI, so a second console or a
  // stale tab cannot leave a team recorded as both. If a caller sends both as
  // true, on fire wins.
  if (patch.onFire === true) patch.struggling = false;
  else if (patch.struggling === true) patch.onFire = false;

  return patch;
}

function asTrimmed(value) {
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

/**
 * The GM filled the Start Game dialog in while the game was running.
 *
 * An INVOKE rather than a notification, unlike everything else on the start
 * path: the dialog has to be able to say "saved" or "that game is already
 * finished", and unlike a hint or a timer tick this one is not on any hot
 * path — the GM is looking at a modal, not at the room.
 *
 * @param {{teamName?: string, teamSize?: (number|string|null),
 *          staffId?: string|null, staffName?: string,
 *          sessionId?: string}} [details]
 * @returns {Promise<{ok: boolean, changed?: string[], persisted?: boolean,
 *                    session?: object|null, record?: object,
 *                    code?: string, error?: string}>}
 */
async function updateSessionDetails(details, explicitRoomId) {
  const roomId = resolveRoomId(explicitRoomId);
  const patch = buildDetailsPatch(details);
  const changed = Object.keys(patch);

  const session = getLive(roomId);
  if (session) {
    // In memory FIRST, and synchronously. Whatever the journal does below, the
    // record endGame() eventually builds from this session carries the values.
    Object.assign(session, patch);

    if (!changed.length) {
      return { ok: true, changed, persisted: false, session: getActiveSession() };
    }

    // Start may still be allocating the id (a very fast GM, or a slow disk).
    // Waiting is safe here - `idReady` always resolves.
    if (!session.sessionId) await session.idReady;

    if (!session.sessionId || !session.persisted) {
      // Nothing in the journal to patch yet. The values are not lost: the
      // finalize path appends the whole record from this live session.
      return { ok: true, changed, persisted: false, session: getActiveSession() };
    }

    try {
      await getStore().updateSession(session.sessionId, patch);
    } catch (error) {
      logger.error?.("[session] Failed to update the game details:", error);
      return {
        ok: false,
        code: "WRITE_FAILED",
        error: error.message,
        changed,
        session: getActiveSession(),
      };
    }
    return { ok: true, changed, persisted: true, session: getActiveSession() };
  }

  // No live session. The usual reason is that the GM pressed Stop with the
  // Start dialog still open: the record is frozen but not finalized, and the
  // details still belong on it.
  const sessionId =
    asTrimmed(details && details.sessionId) ||
    (getPending(roomId) && getPending(roomId).sessionId) ||
    null;
  if (!sessionId) {
    return {
      ok: false,
      code: "NO_SESSION",
      error: "No game is being recorded, so there is nothing to update.",
    };
  }

  const store = getStore();
  let existing;
  try {
    existing = await store.getSession(sessionId);
  } catch (error) {
    logger.error?.("[session] Could not read the session to update:", error);
    return { ok: false, code: error.code || "READ_FAILED", error: error.message };
  }
  if (!existing) {
    return { ok: false, code: "NO_SESSION", error: `Unknown session ${sessionId}.` };
  }
  // A finished game is a permanent record. Renaming the team on it from a
  // dialog the GM forgot to close is exactly the kind of quiet rewrite the
  // finalize path refuses, so this refuses it too.
  if (existing.result && existing.result !== "IN_PROGRESS") {
    return {
      ok: false,
      code: "ALREADY_FINALIZED",
      error: `${sessionId} was already finished as ${existing.result}.`,
      record: existing,
    };
  }
  if (!changed.length) return { ok: true, changed, record: existing };

  try {
    const updated = await store.updateSession(sessionId, patch);
    if (getPending(roomId) && getPending(roomId).sessionId === sessionId) {
      getPending(roomId).record = { ...getPending(roomId).record, ...patch };
      if (getPending(roomId).session) Object.assign(getPending(roomId).session, patch);
    }
    return { ok: true, changed, persisted: true, record: updated };
  } catch (error) {
    logger.error?.("[session] Failed to update the game details:", error);
    return { ok: false, code: "WRITE_FAILED", error: error.message, changed };
  }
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
async function recordHintSent(payload, explicitRoomId) {
  const roomId = resolveRoomId(explicitRoomId);
  if (!getLive(roomId)) return null; // No game running - silently not recorded.

  const details = hintDetails.normalize(payload);
  if (!details) return null; // Nothing recordable in the payload.

  const session = getLive(roomId);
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
function notifyTimerRunning(explicitRoomId) {
  const roomId = resolveRoomId(explicitRoomId);
  if (!getLive(roomId)) return "ignored";
  const at = nowFn();

  if (getLive(roomId).timerStartedAt === null) {
    getLive(roomId).timerStartedAt = at;
    // Persist the moment the official clock started, so an orphaned session
    // (crash, power cut) still carries it for Stage 5 to finalize against.
    persistPatch(getLive(roomId), { timerStartedAt: isoOrNull(at) });
    return "started";
  }

  const open = openPause(getLive(roomId));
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
function notifyTimerPaused(explicitRoomId) {
  const roomId = resolveRoomId(explicitRoomId);
  if (!getLive(roomId)) return "ignored";
  if (getLive(roomId).timerStartedAt === null) return "ignored";
  if (openPause(getLive(roomId))) return "ignored";
  getLive(roomId).pauseSegments.push({ pausedAt: nowFn(), resumedAt: null });
  return "paused";
}

/**
 * `+1` / `-1`. Accumulated for the record and NEVER subtracted from elapsed —
 * that separation is the entire reason this service exists alongside the
 * visual timer.
 * @param {number} deltaSeconds normally ±60.
 * @returns {number|null} the running total, or null when there is no session.
 */
function notifyTimerAdjusted(deltaSeconds, explicitRoomId) {
  const roomId = resolveRoomId(explicitRoomId);
  if (!getLive(roomId)) return null;
  const delta = Number(deltaSeconds);
  if (!Number.isFinite(delta) || delta === 0) return getLive(roomId).displayAdjustmentSeconds;
  getLive(roomId).displayAdjustmentSeconds += Math.round(delta);
  return getLive(roomId).displayAdjustmentSeconds;
}

/**
 * Stop pressed. Finalizes the live session.
 *
 * ONE-SHOT finalize: freeze the clock AND record a result in a single call.
 * Stage 5 no longer uses this for the Stop button — Stop goes through
 * endGame() + finalizeSession(), so the GM can take as long as they like over
 * the Finish dialog without the clock running. What still uses it is the case
 * where the result is known without asking anybody: startGame()'s supersede
 * path, which aborts a game the GM never stopped.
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
  const roomId = resolveRoomId(options.roomId);
  if (!getLive(roomId)) return null;

  const session = getLive(roomId);
  clearLive(roomId); // synchronous: see the note above.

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

// ---------------------------------------------------------------------------
// Stage 5 — the two-phase finish
// ---------------------------------------------------------------------------
//
// THE PROBLEM. Stop now opens a dialog, and the GM may take thirty seconds to
// fill it in. If the session were finalized when they press Save, the official
// clock would still be running for those thirty seconds and every completion
// time in the building would be inflated by however long the GM took to type.
//
// THE SPLIT. "Stop the clock and freeze the numbers" and "record the result"
// are two separate operations at two separate moments:
//
//   1. endGame()          — fired by `game-stopped`, the FIRST thing
//                           clues.js's stopGame() does, exactly as in Stage 2.
//                           It clears `live` synchronously (so the
//                           `timer-paused` that follows a few milliseconds
//                           later is still dropped, and a double Stop is still
//                           harmless), computes the clock ONCE against
//                           `endedAt = now`, and writes those numbers to the
//                           journal. The record stays `IN_PROGRESS`, because
//                           no result has been chosen — but its
//                           completionSeconds, overtimeSeconds, pauseSeconds
//                           and gameEndedAt are already final and can never
//                           move again.
//
//   2. finalizeSession()  — fired by `finalize-session` when the GM saves. It
//                           only ever patches result, notes, abortReason,
//                           eligibility and the derived `aborted` flag. It
//                           touches no clock field at all, so it CANNOT change
//                           a completion time no matter when it runs.
//
// A crash between the two leaves exactly the artefact the orphan scan is
// designed for, with trustworthy numbers already in it.

/**
 * Phase 1. Stop pressed: freeze the clock, write the numbers, keep the record
 * open for a result.
 *
 * @param {{endedAt?: number}} [options]
 * @returns {Promise<object|null>} the frozen record, or null if nothing was live.
 */
async function endGame(options = {}) {
  const roomId = resolveRoomId(options.roomId);
  if (!getLive(roomId)) return null;

  const session = getLive(roomId);
  clearLive(roomId); // synchronous, before any await — same guard as stopGame().

  const endedAt = typeof options.endedAt === "number" ? options.endedAt : nowFn();
  const record = buildRecord(session, {
    result: "IN_PROGRESS",
    endedAt,
    frozen: true,
  });

  // Also synchronous: a `get-pending-finish` invoked immediately after the
  // `game-stopped` event must already find it.
  //
  // `session` and `stoppedAt` are the RESUME handle, and they are kept here
  // rather than rebuilt later because the frozen record cannot be reversed
  // into a live session: it carries derived totals, not the `pauseSegments`
  // array they were derived from. Keeping the object itself is what makes
  // resumeSession() exact instead of approximate. They are private to this
  // module - getPendingFinish() below hands out only the record.
  setPending(roomId, {
    sessionId: record.sessionId,
    record,
    session,
    stoppedAt: endedAt,
  });

  try {
    const store = getStore();
    if (!session.sessionId) {
      // Session creation failed earlier; allocate an id now so the game is
      // still recorded rather than lost.
      session.sessionId = await store.nextSessionId(
        new Date(session.sessionCreatedAt)
      );
      record.sessionId = session.sessionId;
      getPending(roomId).sessionId = session.sessionId;
    }
    const stored = session.persisted
      ? await store.updateSession(session.sessionId, record)
      : await store.appendSession(record);
    getPending(roomId).record = stored;
    return stored;
  } catch (error) {
    logger.error?.("[session] Failed to freeze the session record:", error);
    return record;
  }
}

/**
 * The frozen record waiting for a result, or null. Read-only.
 *
 * `resumable` is a UI hint, not a record field: it says whether the live
 * session behind this record is still in memory, which is what decides whether
 * the Finish dialog offers Resume Session. It is false after a restart (the
 * orphan path) and false once a new game has started, because in both cases
 * the clock can no longer be reconstructed rather than guessed at. It is also
 * false once the room has been reset for the next group - there the clock
 * COULD still be reconstructed, which is exactly the problem: see
 * endResumeWindow() below for why a resume that would work is withdrawn
 * anyway. Reading `session` covers all three without a special case, because
 * each of them is a reason the handle is no longer there.
 *
 * @returns {object|null}
 */
function getPendingFinish(explicitRoomId) {
  const roomId = resolveRoomId(explicitRoomId);
  const pending = getPending(roomId);
  if (!pending) return null;
  return {
    ...pending.record,
    resumable: Boolean(pending.session),
    // Has a result actually been written for this game? True once Stop's
    // auto-finalize has stored one; false only while the game genuinely has
    // no result - an auto-save that failed, which is the case still worth
    // stopping a restart for. `pending.record` is the record FROZEN at
    // endGame() time and is never rewritten, so its own `result` field cannot
    // answer this and must not be used for it.
    resultRecorded: Boolean(pending.resultRecorded),
  };
}

/**
 * The room has been handed to the next group: withdraw the Resume offer.
 *
 * Called by server/roomTimer.js's end reset, five minutes after Stop, once it
 * has cleared the board and put the clock back to 60:00.
 *
 * WHY THE SERVER HAS TO SAY THIS, WHEN NOTHING ELSE DOES
 *   Every other ending of the resume window is something resumeSession() can
 *   already see for itself: the process died, so the handle went with it; a
 *   new game started, so `getLive` answers; a human finalized the record, so
 *   finalizeSession() cleared the handle on its way past. The end reset is
 *   none of those. It changes what the room MEANS - the previous game is over
 *   and the room is waiting for the next group - without touching a single
 *   piece of state this module keeps, so left alone a Resume five minutes
 *   after Stop still succeeds. It restores the stopped game onto a clock that
 *   has visibly gone back to the start, and pushes the five idle minutes onto
 *   the previous group's `pauseSegments` as though they had been paused
 *   mid-game. Both numbers are then wrong and nothing downstream can tell.
 *
 * WHAT IT CLEARS, AND WHAT IT DELIBERATELY DOES NOT
 *   Only the RESUME HANDLE - `session` and `stoppedAt`. The pending entry
 *   itself stays, with its `sessionId` and its frozen `record`, because those
 *   are what getPendingFinish() hands the Finish dialog: a GM who opens it
 *   after the reset still sees the game that was played and can still record
 *   a result for it. Dropping the whole entry would take that away to no
 *   purpose.
 *
 *   This is NOT the auto-finalize case and must not be confused with it.
 *   finalizeSession() leaves the handle alone for an auto-finalize precisely
 *   so that an accidental Stop can be taken back (see the long comment
 *   there); that fires milliseconds after Stop, when the undo is the whole
 *   point. This fires five minutes later, when the undo is over. Different
 *   trigger, different moment, opposite answer.
 *
 * Idempotent, and silent about a room with nothing pending: the reset fires
 * for every game, including the ones that were finished properly and have no
 * handle left to withdraw.
 *
 * @param {string} [explicitRoomId]
 * @returns {boolean} true if an open resume window was actually closed.
 */
function endResumeWindow(explicitRoomId) {
  const roomId = resolveRoomId(explicitRoomId);
  const pending = getPending(roomId);
  if (!pending || !pending.session) return false;

  pending.session = null;
  pending.stoppedAt = null;
  // Read by resumeSession() below, so that a GM who gets to the button before
  // their console has processed the reset is told what actually happened
  // rather than being handed the restart-or-new-game story, which would be
  // untrue and unhelpful in equal measure.
  pending.resumeClosedByReset = true;

  logger.log?.(
    `[session] ${pending.sessionId || "the stopped game"} can no longer be ` +
      `resumed - the room has been reset for the next group.`
  );
  return true;
}

/**
 * Stop was pressed by accident: un-stop the game.
 *
 * WHAT "UN-STOP" HAS TO MEAN, in four parts:
 *
 *   1. The live session comes back — the SAME object, so `timerStartedAt`,
 *      `pauseSegments`, `hintCount` and `displayAdjustmentSeconds` are the
 *      real ones and not a reconstruction.
 *   2. The stopped interval is recorded as a PAUSE. The clock was not running
 *      across it and counting it would inflate the completion time of every
 *      game that was ever recovered this way. See note 4 at the top of this
 *      file for why it is pushed CLOSED, and for the already-paused case.
 *   3. The frozen numbers endGame() wrote are cleared from the journal, back
 *      to exactly the shape an unfinished record has, so nothing downstream
 *      can read a completion time off a game that is being played again.
 *   4. A FINALIZED game is refused. A record whose result is no longer
 *      IN_PROGRESS is finished, and reopening it would let a game already
 *      published on the leaderboard as ESCAPED start accumulating time again.
 *      Refused as a VALUE with a reason the dialog can show, never thrown -
 *      the same contract finalizeSession() follows.
 *
 * @param {{sessionId?: string}} [input]
 * @returns {Promise<{ok: boolean, sessionId?: string, stoppedSeconds?: number,
 *                    session?: object|null, alreadyRunning?: boolean,
 *                    alreadyFinalized?: boolean, code?: string,
 *                    error?: string, record?: object}>}
 */
async function resumeSession(input = {}) {
  const roomId = resolveRoomId(input.roomId);
  const requestedId = asTrimmed(input && input.sessionId) || null;

  if (getLive(roomId)) {
    // The SAME game is already running - a second control client got there
    // first, or the GM double-clicked. Idempotent rather than an error: the
    // state the caller asked for is the state that holds.
    if (!requestedId || getLive(roomId).sessionId === requestedId) {
      return {
        ok: true,
        alreadyRunning: true,
        sessionId: getLive(roomId).sessionId,
        stoppedSeconds: 0,
        session: getActiveSession(),
      };
    }
    // A DIFFERENT game is running. Restoring the old one would silently
    // replace it and lose everything since.
    return {
      ok: false,
      code: "NOT_RESUMABLE",
      error:
        `${requestedId} cannot be resumed - a different game ` +
        `(${getLive(roomId).sessionId || "not yet recorded"}) is running now.`,
    };
  }

  const sessionId =
    requestedId || (getPending(roomId) && getPending(roomId).sessionId) || null;
  if (!sessionId) {
    return {
      ok: false,
      code: "NO_SESSION",
      error: "There is no stopped game to resume.",
    };
  }

  // Part 4, and it is checked FIRST - before whether the live state still
  // exists - because "that game was already finished as ESCAPED" is the answer
  // the GM needs, and it is true whether or not the app has restarted since.
  // Testing resumability first would have answered a finalized game with a
  // story about restarts.
  //
  // THE ONE CASE THIS NO LONGER REFUSES: a record finalized by `game-stopped`
  // itself rather than by a person. Stop now writes a real result the instant
  // the clock freezes (see finalizeSession's `autoFinalized`), so "finished"
  // no longer means "a human looked at this and decided" - it may just mean
  // "nobody has looked yet". Resume has to be able to unwrite THAT result, or
  // every accidental Stop becomes permanent the moment it happens. A record a
  // GM finalized deliberately - through the Finish dialog, or by editing it on
  // the leaderboard - carries no `autoFinalized` flag and is refused exactly
  // as before: reverting a human's decision silently would lose a choice
  // someone actually made, which is a different and much worse mistake than
  // the one this relaxation fixes.
  const store = getStore();
  let existing;
  try {
    existing = await store.getSession(sessionId);
  } catch (error) {
    logger.error?.("[session] Could not read the session to resume:", error);
    return { ok: false, code: error.code || "READ_FAILED", error: error.message };
  }
  const wasAutoFinalized = Boolean(existing && existing.autoFinalized === true);
  if (
    existing &&
    existing.result &&
    existing.result !== "IN_PROGRESS" &&
    !wasAutoFinalized
  ) {
    return {
      ok: false,
      alreadyFinalized: true,
      code: "ALREADY_FINALIZED",
      error: `${sessionId} was already finished as ${existing.result} and cannot be resumed.`,
      record: existing,
    };
  }

  const target = getPending(roomId);
  if (!target || target.sessionId !== sessionId || !target.session) {
    // The handle is gone, and WHY it is gone decides what the GM is told.
    // endResumeWindow() leaves its marker behind precisely so this branch can
    // tell the two apart: a reset that has already happened is a different
    // fact from a restart that has not, and answering the first with the
    // second sends a GM looking for a crash that never occurred.
    if (target && target.sessionId === sessionId && target.resumeClosedByReset) {
      return {
        ok: false,
        code: "ROOM_RESET",
        error:
          `${sessionId} can no longer be resumed - the room was reset for the ` +
          `next group five minutes after it was stopped. Record a result for ` +
          `it instead.`,
      };
    }
    return {
      ok: false,
      code: "NOT_RESUMABLE",
      error:
        `${sessionId} cannot be resumed - the app has restarted, or another ` +
        `game has started, since it was stopped. Record a result for it instead.`,
    };
  }

  // The journal read above is the only await before the live session is
  // restored, so re-check what it could have raced with.
  if (getLive(roomId)) {
    return {
      ok: true,
      alreadyRunning: true,
      sessionId: getLive(roomId).sessionId,
      stoppedSeconds: 0,
      session: getActiveSession(),
    };
  }
  if (getPending(roomId) !== target) {
    return {
      ok: false,
      code: "NOT_RESUMABLE",
      error: `${sessionId} is no longer waiting for a result.`,
    };
  }

  const session = target.session;
  const stoppedAt = target.stoppedAt;
  const resumedAt = nowFn();

  // Part 2. Three cases, and only the last one records anything.
  //
  //   a. THE COUNTDOWN NEVER BEGAN - Stop was pressed during the intro video.
  //      There is no clock to have paused: the official clock starts at
  //      `timerStartedAt`, which is still null and will be stamped when the
  //      countdown finally runs, so the stopped stretch is ALREADY outside it.
  //      Recording a pause here would subtract it a second time, from a period
  //      it was never part of - which is exactly what an end-to-end run of
  //      this path caught: 51 real seconds of play reported as 38.
  //   b. A PAUSE WAS ALREADY OPEN at Stop (the GM paused, then stopped without
  //      resuming). It already spans the stopped interval, so it is closed
  //      here rather than joined by a second segment that would double-count.
  //   c. THE CLOCK WAS RUNNING. The stopped interval is a pause, pushed
  //      CLOSED so the renderer's `timer-resumed` a moment later finds nothing
  //      open and is correctly ignored.
  const open = openPause(session);
  const countsAsPause = session.timerStartedAt !== null;
  if (!countsAsPause) {
    // case a - nothing to record.
  } else if (open) {
    open.resumedAt = resumedAt; // case b
  } else {
    session.pauseSegments.push({ pausedAt: stoppedAt, resumedAt }); // case c
  }

  // Part 1. Synchronous, before the next await - the same rule startGame() and
  // endGame() follow, and what makes the re-checks above sufficient.
  setLive(roomId, session);
  setPending(roomId, null);

  // Always the real interval, whether or not it became pause time -
  // `countedAsPause` says which, so a caller reporting it cannot imply the
  // clock lost time it never had.
  const stoppedSeconds = Math.max(0, Math.round((resumedAt - stoppedAt) / 1000));

  // Part 3. Back to the shape buildRecord() gives an unfinished session, so an
  // orphan scan or a second control client reading this record mid-game sees a
  // game in progress and not a finished one.
  //
  // When the record being reverted was auto-finalized (the case Part 4 above
  // just let through), the clock fields are not the only thing to undo: Stop
  // also wrote a result and everything finalizeSession() derives from one -
  // `aborted`, `abortReason`, `leaderboardEligible`, `notes` - and left
  // `autoFinalized: true` as the marker that none of it was ever confirmed.
  // All five are cleared back to the values buildRecord() gives a fresh
  // unfinished session, so the record this resume leaves behind is
  // indistinguishable from one that was simply never stopped, rather than one
  // that carries the fingerprints of a result nobody actually chose.
  if (existing) {
    const revertPatch = {
      result: "IN_PROGRESS",
      gameEndedAt: null,
      completionSeconds: 0,
      overtimeSeconds: 0,
      pauseSeconds: 0,
    };
    if (wasAutoFinalized) {
      revertPatch.aborted = false;
      revertPatch.abortReason = null;
      revertPatch.leaderboardEligible = false;
      revertPatch.notes = "";
      revertPatch.autoFinalized = false;
    }
    try {
      await store.updateSession(sessionId, revertPatch);
    } catch (error) {
      logger.error?.(
        "[session] Failed to un-freeze the resumed session record:",
        error
      );
    }
  }

  return {
    ok: true,
    sessionId,
    stoppedSeconds,
    countedAsPause: countsAsPause,
    session: getActiveSession(),
  };
}

/**
 * Phase 2. The GM chose a result (or is finalizing an orphan from a previous
 * launch).
 *
 * DOUBLE FINALIZATION is rejected here, and it is rejected by reading the
 * JOURNAL rather than by consulting the in-memory `pendingFinish` slot. That is
 * deliberate: after a restart the slot is empty but the record is not, and a
 * second control client's Save must be refused just as firmly as a second
 * click in this one. A record whose `result` is anything other than
 * `IN_PROGRESS` is finished, full stop.
 *
 * NO CLOCK FIELD IS WRITTEN. Whatever endGame() froze (or, for a true orphan,
 * whatever the app managed to persist before it died) is what stays.
 *
 * @param {{sessionId?: string, result?: string, notes?: string,
 *          abortReason?: string|null, leaderboardEligible?: boolean}} input
 * @returns {Promise<{ok: boolean, record?: object, error?: string,
 *                    code?: string, alreadyFinalized?: boolean}>}
 */
async function finalizeSession(input = {}) {
  const roomId = resolveRoomId(input.roomId);
  const verdict = gameResults.validate(input);
  if (!verdict.ok) {
    return { ok: false, error: verdict.errors.join(" "), code: "INVALID" };
  }

  const sessionId =
    (typeof input.sessionId === "string" && input.sessionId.trim()) ||
    (getPending(roomId) && getPending(roomId).sessionId) ||
    null;
  if (!sessionId) {
    return { ok: false, error: "There is no game waiting to be finished.", code: "NO_SESSION" };
  }

  // A game that is still being played cannot be finished from here — Stop has
  // to happen first, because Stop is what freezes the clock.
  if (getLive(roomId) && getLive(roomId).sessionId === sessionId) {
    return {
      ok: false,
      error: "That game is still running. Press Stop first.",
      code: "STILL_RUNNING",
    };
  }

  const store = getStore();
  let existing;
  try {
    existing = await store.getSession(sessionId);
  } catch (error) {
    logger.error?.("[session] Could not read the session to finalize:", error);
    return { ok: false, error: error.message, code: error.code || "READ_FAILED" };
  }

  if (!existing) {
    return { ok: false, error: `Unknown session ${sessionId}.`, code: "NO_SESSION" };
  }
  if (existing.result && existing.result !== "IN_PROGRESS") {
    return {
      ok: false,
      alreadyFinalized: true,
      code: "ALREADY_FINALIZED",
      error: `${sessionId} was already finished as ${existing.result}.`,
      record: existing,
    };
  }

  const details = verdict.details;
  const patch = {
    result: details.result,
    aborted: details.aborted,
    abortReason: details.abortReason,
    leaderboardEligible: details.leaderboardEligible,
    notes: details.notes,
    // AUTO-FINALIZED, NOT "did a human write this". Stop now finalizes every
    // game itself (see `game-stopped` in ipc/sessionHandlers.js) before the GM
    // has looked at the result at all, and that record has to be told apart
    // from one a GM actually chose through this same function - the Finish
    // dialog and an orphan being resolved both call finalizeSession() without
    // ever setting this, so the default is `false`. `true` only when the
    // caller says so explicitly; resumeSession() below is the only reader,
    // and it is what lets a Stop-button guess be taken back while a human's
    // decision cannot.
    autoFinalized: input.autoFinalized === true,
  };

  // hintCount on a RECONSTRUCTED session. A live session counts hints in
  // memory and endGame() copies that counter onto the record; a session that
  // outlived the process has no such counter, and whatever `hintCount` the
  // journal holds was written when the IN_PROGRESS record was first created —
  // i.e. zero. The hint rows themselves are the authority, so derive it.
  //
  // Only for a record the clock was never frozen on: a frozen one already
  // carries the in-memory count, which cannot race a hint write still sitting
  // in sessionStore's queue behind it.
  if (!existing.gameEndedAt) {
    try {
      const events = await store.readHintEventsForSession(sessionId);
      patch.hintCount = events.length;
    } catch (error) {
      logger.error?.(
        "[session] Could not derive hintCount from the hint journal:",
        error
      );
    }
    // The clock was never stopped on this game, so its completion time is not
    // known and must not be trusted. Recording it as an escape is fine — that
    // is what happened — but it cannot be ranked against games that were
    // actually timed.
    patch.leaderboardEligible = false;
  }

  try {
    const updated = await store.updateSession(sessionId, patch);

    // CLEARING THE PENDING HANDLE IS WHAT ENDS THE GAME, AND AN AUTO-FINALIZE
    // MUST NOT DO IT.
    //
    // `pending` is not bookkeeping about a dialog - it is the RESUME handle.
    // endGame() parks the live `session` object and the `stoppedAt` instant in
    // it precisely because a frozen record cannot be reversed back into a live
    // session (it carries derived totals, not the `pauseSegments` they came
    // from), and resumeSession() refuses outright when the handle is gone:
    // "the app has restarted, or another game has started".
    //
    // Before Stop auto-finalized, clearing here was correct - a human had
    // chosen a result, so the game really was over. Now `game-stopped`
    // finalizes every game as ESCAPED a few milliseconds after endGame()
    // parked that handle, so clearing unconditionally would destroy the undo
    // on its way past: the `autoFinalized` relaxation a few functions down
    // would be unreachable, and every Resume would fail with a message about
    // a restart that never happened.
    //
    // So an auto-finalize leaves the handle alone. The game is recorded AND
    // still resumable, which is exactly the state the venue asked for. It is
    // not kept forever: a restart drops it with the process, a new game
    // replaces the live session (resumeSession refuses on `getLive`), and a
    // deliberate finalize - the orphan dialog, or a leaderboard edit - still
    // clears it here, because a human has now decided and there is nothing
    // left to take back.
    const autoFinalized = input.autoFinalized === true;
    const pending = getPending(roomId);
    if (pending && pending.sessionId === sessionId) {
      if (autoFinalized) {
        // The handle stays - that is the whole point above - but it must stop
        // LOOKING like a game nobody has given a result to. `updated` has just
        // been written to the journal, so this game IS recorded; the only
        // thing the handle still buys is the undo.
        //
        // Anything that reads the bare presence of this handle as "awaiting a
        // decision" is now wrong, and one thing did: roomBlocker() in
        // server/updater.js refused software updates with "a finished game is
        // waiting for its result" for every game that had been stopped, long
        // after the result was safely written. That invariant changed when
        // Stop started auto-finalizing, and that consumer was never told.
        setPending(roomId, { ...pending, resultRecorded: true });
      } else {
        setPending(roomId, null);
      }
    }
    return { ok: true, record: updated };
  } catch (error) {
    logger.error?.("[session] Failed to finalize the session record:", error);
    return { ok: false, error: error.message, code: "WRITE_FAILED" };
  }
}

/**
 * Every session the journal still holds as IN_PROGRESS — Stage 5's orphan
 * scan, run once at launch.
 *
 * NOTHING IS AUTO-DISCARDED and nothing is auto-finalized. This only reports;
 * the GM decides, through the same Finish Game dialog.
 *
 * A CORRUPT JOURNAL must not stop the app booting, so the JOURNAL_CORRUPT
 * error (storage/sessionStore.js refuses to reset a file it cannot parse) is
 * returned as data, not thrown.
 *
 * @returns {Promise<{ok: boolean, sessions: object[], error?: string, code?: string}>}
 */
async function listOrphanSessions() {
  const store = getStore();
  let sessions;
  try {
    sessions = await store.readSessions();
  } catch (error) {
    logger.error?.("[session] Could not scan for unfinished sessions:", error);
    return {
      ok: false,
      sessions: [],
      error: error.message,
      code: error.code || "READ_FAILED",
    };
  }

  // Deliberately ACROSS EVERY ROOM, unlike every other function here. An
  // orphan scan runs at startup and asks "which recorded games were never
  // finished" - a question about the journal, which is shared. Scoping it to
  // one room would offer room 2's abandoned game to room 1's operator, and
  // hide it from everyone once the active room changed.
  //
  // A game running right now in ANY room, or one whose Finish dialog is open
  // in any room, is not an orphan.
  const liveIds = new Set();
  for (const session of liveByRoom.values()) {
    if (session && session.sessionId) liveIds.add(session.sessionId);
  }
  for (const pending of pendingByRoom.values()) {
    if (pending && pending.sessionId) liveIds.add(pending.sessionId);
  }

  const out = [];
  for (const session of sessions) {
    if (!session || session.result !== "IN_PROGRESS") continue;
    if (liveIds.has(session.sessionId)) continue;

    let hintCount = session.hintCount || 0;
    try {
      const events = await store.readHintEventsForSession(session.sessionId);
      hintCount = events.length;
    } catch (error) {
      logger.error?.(
        "[session] Could not count hints for an unfinished session:",
        error
      );
    }

    out.push({
      ...session,
      hintCount,
      // True when Stop was pressed and the clock was frozen before the app
      // died. False when the app died mid-game, in which case the completion
      // time is unknown and finalizeSession() forces the record ineligible.
      clockFrozen: Boolean(session.gameEndedAt),
    });
  }

  return { ok: true, sessions: out };
}

/**
 * A read-only snapshot of the live session, including the clock as it stands
 * right now. Used by `get-active-session` for diagnostics and by any second
 * control client that needs to know a game is already running.
 * @returns {object|null}
 */
function getActiveSession(explicitRoomId) {
  const roomId = resolveRoomId(explicitRoomId);
  if (!getLive(roomId)) return null;
  const at = nowFn();
  const clock = computeClock({
    timerStartedAt: getLive(roomId).timerStartedAt,
    endedAt: getLive(roomId).timerStartedAt === null ? null : at,
    pauseSegments: getLive(roomId).pauseSegments,
    displayAdjustmentSeconds: getLive(roomId).displayAdjustmentSeconds,
    officialDurationSeconds: getLive(roomId).officialDurationSeconds,
  });

  return {
    sessionId: getLive(roomId).sessionId,
    teamName: getLive(roomId).teamName,
    teamSize: getLive(roomId).teamSize,
    staffId: getLive(roomId).staffId,
    staffName: getLive(roomId).staffName,
    noHints: getLive(roomId).noHints === true,
    onFire: getLive(roomId).onFire === true,
    struggling: getLive(roomId).struggling === true,
    sessionCreatedAt: isoOrNull(getLive(roomId).sessionCreatedAt),
    timerStartedAt: isoOrNull(getLive(roomId).timerStartedAt),
    running: getLive(roomId).timerStartedAt !== null && !openPause(getLive(roomId)),
    paused: Boolean(openPause(getLive(roomId))),
    officialDurationSeconds: getLive(roomId).officialDurationSeconds,
    elapsedSeconds: clock.completionSeconds,
    pauseSeconds: clock.pauseSeconds,
    displayAdjustmentSeconds: getLive(roomId).displayAdjustmentSeconds,
    hintCount: getLive(roomId).hintCount,
    persisted: getLive(roomId).persisted,
  };
}

/**
 * Just the three team flags, for Room.toJSON(). getActiveSession() computes a
 * clock, which is wasted work on a call made for every room on every
 * list-rooms; this reads three booleans and never throws. No live session
 * (idle room, or game stopped) reads as all clear.
 * @returns {{noHints: boolean, onFire: boolean, struggling: boolean}}
 */
function getTeamFlags(explicitRoomId) {
  const live = getLive(resolveRoomId(explicitRoomId));
  return {
    noHints: !!live && live.noHints === true,
    onFire: !!live && live.onFire === true,
    struggling: !!live && live.struggling === true,
  };
}

/** Test/shutdown hook: drop the live session without writing anything. */
function resetForTests() {
  liveByRoom.clear();
  pendingByRoom.clear();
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
  getRoomIdentity,

  startGame,
  updateSessionDetails,
  buildDetailsPatch,
  stopGame,
  endGame,
  getPendingFinish,
  resumeSession,
  endResumeWindow,
  finalizeSession,
  listOrphanSessions,
  notifyTimerRunning,
  notifyTimerPaused,
  notifyTimerAdjusted,
  recordHintSent,
  getActiveSession,
  getTeamFlags,
  resetForTests,
};
