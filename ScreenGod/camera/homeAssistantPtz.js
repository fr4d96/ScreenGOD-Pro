// Turns the pan/tilt pad's press-and-hold model into Home Assistant's TIMED
// foscam.ptz nudges, for the Electron MAIN process. No DOM, never
// require("electron").
//
// WHY THIS EXISTS
//   A Foscam camera driven directly (camera/foscamPtz.js) moves continuously
//   from a "start" CGI command until a "stop" CGI command arrives, so the
//   pad's press/hold/release model translates straight across: one command on
//   press, one on release. Home Assistant's foscam.ptz service is the
//   opposite shape - one call, `movement` + `travel_time`, and the camera
//   moves for `travel_time` seconds and then stops ON ITS OWN. There is no
//   Home Assistant "stop" to send. So here, a held pad button means "keep
//   re-issuing a nudge before the last one runs out", and stop() just means
//   "stop re-issuing them" - there is nothing left to cancel on the Home
//   Assistant side once the last nudge's travel_time has elapsed anyway.
//
// TIMING
//   NUDGE_TRAVEL_TIME_S is sent to Home Assistant on every nudge.
//   NUDGE_INTERVAL_MS is how often a held press re-sends - comfortably
//   shorter than the travel time (in seconds) so consecutive nudges overlap
//   and the camera never coasts to a stop mid-hold.
//
// SAFETY
//   MAX_MOVE_MS mirrors PTZ_MAX_MOVE_MS in control_section/cameras.js, the
//   renderer's own safety timer for a lost mouseup. This is the main-process
//   backstop for the same failure on this path: if the renderer's "stop"
//   message is somehow never sent (a crashed tab, a dropped WebSocket
//   message), a camera driven through Home Assistant must not keep re-nudging
//   forever the way a lost stop would leave a direct CGI camera panning
//   forever.
//
// ONE MOVE PER CAMERA
//   move() for an entity cancels whatever that entity was already doing - the
//   pad only ever drives one direction at a time, and a stale repeat left
//   running from a previous direction must not keep nudging it sideways while
//   a new direction is also being sent.
//
// DEPENDENCIES ARE INJECTED
//   `callService(domain, service, serviceData)` has the same shape as
//   automation/homeAssistantClient.js's HomeAssistantClient#callService, and
//   the timer functions are injectable too, so this can be unit-tested with
//   fakes and never opens a real connection to Home Assistant. See
//   homeAssistantPtz.test.js. Production code (server/localServer.js) wires
//   the real client in.

const ENTITY_ID_PATTERN = /^camera\.[a-z0-9_]+$/;

// Mirrors PTZ_MAX_MOVE_MS, control_section/cameras.js.
const MAX_MOVE_MS = 4000;

const NUDGE_TRAVEL_TIME_S = 0.5;
// Comfortably under NUDGE_TRAVEL_TIME_S * 1000 so a held press's nudges
// overlap and the camera never coasts to a stop mid-hold.
const NUDGE_INTERVAL_MS = 450;

// foscam.js's diagonal action keys ("top-left") differ from the Home
// Assistant foscam integration's movement spelling ("top_left"); plain
// directions pass straight through unchanged.
const MOVEMENT_BY_ACTION = {
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  "top-left": "top_left",
  "top-right": "top_right",
  "bottom-left": "bottom_left",
  "bottom-right": "bottom_right",
};

function isMovementAction(action) {
  return Object.prototype.hasOwnProperty.call(MOVEMENT_BY_ACTION, action);
}

// The complete set of pad actions this controller understands. Everything
// else a pad can send (reset, the legacy cruise entries in foscamPtz.js) has
// no Home Assistant equivalent - ipc/cameraHandlers.js falls back to the
// ordinary "Not available for Home Assistant cameras" answer for those.
function isSupportedAction(action) {
  return action === "stop" || isMovementAction(action);
}

class HomeAssistantPtz {
  constructor({
    callService,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
  } = {}) {
    this.callService = callService;
    this.setIntervalFn = setIntervalFn;
    this.clearIntervalFn = clearIntervalFn;
    this.setTimeoutFn = setTimeoutFn;
    this.clearTimeoutFn = clearTimeoutFn;

    // haEntityId -> { intervalId, capTimeoutId }. One entry per camera
    // currently being nudged.
    this.active = new Map();
  }

  // Cancels entityId's repeat, if any. Idempotent - a stop with nothing
  // running is a no-op, the same posture HomeAssistantWebrtcSessions'
  // closeSession takes on an unknown session id.
  stop(entityId) {
    const move = this.active.get(entityId);
    if (!move) return;
    this.clearIntervalFn(move.intervalId);
    this.clearTimeoutFn(move.capTimeoutId);
    this.active.delete(entityId);
  }

  // For shutdown (server/localServer.js's stop()): every repeat timer this
  // controller holds across every camera, cleared in one pass.
  stopAll() {
    for (const entityId of Array.from(this.active.keys())) this.stop(entityId);
  }

  // Resolves { ok: true } once the FIRST nudge is acknowledged, or
  // { ok: false, error } if it fails. A later repeat's own failure only ever
  // stops the repeat (see #sendNudge below) - nobody is still awaiting this
  // promise by the time a repeat, rather than the initial nudge, fails.
  async move(entityId, action) {
    if (typeof entityId !== "string" || !ENTITY_ID_PATTERN.test(entityId)) {
      return { ok: false, error: "Invalid camera entity id." };
    }
    if (!isMovementAction(action)) {
      return { ok: false, error: "Unknown camera movement." };
    }
    if (typeof this.callService !== "function") {
      return { ok: false, error: "Home Assistant is not connected." };
    }

    // A new move replaces whatever this camera was already doing.
    this.stop(entityId);

    const movement = MOVEMENT_BY_ACTION[action];

    const capTimeoutId = this.setTimeoutFn(() => this.stop(entityId), MAX_MOVE_MS);
    capTimeoutId.unref?.();

    const intervalId = this.setIntervalFn(() => {
      this.sendNudge(entityId, movement).catch(() => {
        // Already stopped by sendNudge()'s own catch; nothing else to do -
        // there is no caller left awaiting a repeat's result.
      });
    }, NUDGE_INTERVAL_MS);
    intervalId.unref?.();

    this.active.set(entityId, { intervalId, capTimeoutId });

    return this.sendNudge(entityId, movement).then(
      () => ({ ok: true }),
      (error) => ({ ok: false, error: (error && error.message) || "The camera refused the command." })
    );
  }

  // One foscam.ptz call. Stops the repeat on failure - re-sending into a
  // Home Assistant that just refused the command would only produce the same
  // refusal every NUDGE_INTERVAL_MS until the safety cap finally cut it off.
  sendNudge(entityId, movement) {
    return Promise.resolve(
      this.callService("foscam", "ptz", {
        entity_id: entityId,
        movement,
        travel_time: NUDGE_TRAVEL_TIME_S,
      })
    ).catch((error) => {
      this.stop(entityId);
      throw error;
    });
  }
}

module.exports = {
  HomeAssistantPtz,
  isMovementAction,
  isSupportedAction,
  MOVEMENT_BY_ACTION,
  MAX_MOVE_MS,
  NUDGE_TRAVEL_TIME_S,
  NUDGE_INTERVAL_MS,
  ENTITY_ID_PATTERN,
};
