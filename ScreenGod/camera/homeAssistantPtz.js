// Turns the pan/tilt pad's press-and-hold model into Home Assistant's TIMED
// foscam.ptz nudges - or, for a camera whose integration exposes pan/tilt as
// move BUTTONS instead (a Tapo through tapo_control), into repeated button
// presses; see BUTTON_PRESS_INTERVAL_MS. For the Electron MAIN process. No
// DOM, never require("electron").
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

// A camera whose integration exposes pan/tilt as BUTTON entities instead of
// a service (tapo_control: button.<name>_move_up and friends) moves one
// fixed step per press - 15 degrees on a C212, its number.*_movement_angle -
// and has no timed movement to overlap. So a held pad button re-presses far
// less often than it re-nudges: presses are queued by the camera, and
// pressing every NUDGE_INTERVAL_MS would stack up steps it would still be
// working through after the pad was released. MAX_MOVE_MS still caps a hold,
// so a lost stop costs at most MAX_MOVE_MS / BUTTON_PRESS_INTERVAL_MS steps.
const BUTTON_PRESS_INTERVAL_MS = 1000;

// A diagonal on a button camera is one press of each axis; there is no
// diagonal button.
const BUTTONS_BY_ACTION = {
  up: ["up"],
  down: ["down"],
  left: ["left"],
  right: ["right"],
  "top-left": ["up", "left"],
  "top-right": ["up", "right"],
  "bottom-left": ["down", "left"],
  "bottom-right": ["down", "right"],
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
    // (haEntityId) => Promise<{ up, down, left, right } | null> - that
    // camera's move BUTTON entity ids, or null for a camera that moves
    // through foscam.ptz. Optional: without it every camera takes the
    // foscam.ptz path, exactly as before button cameras existed.
    resolveButtons = null,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
  } = {}) {
    this.callService = callService;
    this.resolveButtons = resolveButtons;
    this.setIntervalFn = setIntervalFn;
    this.clearIntervalFn = clearIntervalFn;
    this.setTimeoutFn = setTimeoutFn;
    this.clearTimeoutFn = clearTimeoutFn;

    // haEntityId -> { intervalId, capTimeoutId }. One entry per camera
    // currently being nudged.
    this.active = new Map();

    // haEntityId -> a counter every stop() bumps. move() awaits the button
    // lookup before it starts anything, and a stop (a quick tap's release)
    // can land inside that await; comparing the counter afterwards is how
    // move() learns it was cancelled before it began, rather than starting
    // a repeat nobody is left to stop.
    this.generations = new Map();
  }

  // Cancels entityId's repeat, if any. Idempotent - a stop with nothing
  // running is a no-op, the same posture HomeAssistantWebrtcSessions'
  // closeSession takes on an unknown session id.
  stop(entityId) {
    this.generations.set(entityId, (this.generations.get(entityId) || 0) + 1);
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
    const generation = this.generations.get(entityId);

    const buttons = await this.lookupButtons(entityId);
    // A stop, or a newer move, arrived during the lookup. This move is
    // already cancelled; starting its repeat now would leave the camera
    // stepping until MAX_MOVE_MS with nobody holding the pad.
    if (this.generations.get(entityId) !== generation) return { ok: true };

    const nudge = buttons
      ? () => this.pressButtons(entityId, buttons, action)
      : () => this.sendNudge(entityId, MOVEMENT_BY_ACTION[action]);

    const capTimeoutId = this.setTimeoutFn(() => this.stop(entityId), MAX_MOVE_MS);
    capTimeoutId.unref?.();

    const intervalId = this.setIntervalFn(() => {
      nudge().catch(() => {
        // Already stopped by the nudge's own catch; nothing else to do -
        // there is no caller left awaiting a repeat's result.
      });
    }, buttons ? BUTTON_PRESS_INTERVAL_MS : NUDGE_INTERVAL_MS);
    intervalId.unref?.();

    this.active.set(entityId, { intervalId, capTimeoutId });

    return nudge().then(
      () => ({ ok: true }),
      (error) => ({ ok: false, error: (error && error.message) || "The camera refused the command." })
    );
  }

  // The camera's move buttons, or null for the foscam.ptz path. A failed
  // lookup is also null rather than a refusal: foscam.ptz is what every
  // Home Assistant camera used before button cameras, so falling back to it
  // is never worse than before.
  async lookupButtons(entityId) {
    if (typeof this.resolveButtons !== "function") return null;
    try {
      const buttons = await this.resolveButtons(entityId);
      return buttons && typeof buttons === "object" ? buttons : null;
    } catch {
      return null;
    }
  }

  // One step on a button camera: a button.press per axis the action needs.
  // Stops the repeat on failure, for the same reason sendNudge does.
  pressButtons(entityId, buttons, action) {
    const presses = (BUTTONS_BY_ACTION[action] || []).map((direction) => buttons[direction]);
    if (!presses.length || presses.some((button) => typeof button !== "string")) {
      this.stop(entityId);
      return Promise.reject(new Error("This camera has no button for that direction."));
    }
    return Promise.all(
      presses.map((button) => this.callService("button", "press", { entity_id: button }))
    ).catch((error) => {
      this.stop(entityId);
      throw error;
    });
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
  BUTTON_PRESS_INTERVAL_MS,
  BUTTONS_BY_ACTION,
  ENTITY_ID_PATTERN,
};
