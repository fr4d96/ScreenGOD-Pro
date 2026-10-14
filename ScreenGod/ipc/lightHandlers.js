// Home Assistant light bulbs, scoped per room.
//
// Follows ipc/relayHandlers.js and ipc/haHandlers.js: plain functions that take
// the HA client and room as parameters, so server/localServer.js runs exactly
// this logic for web clients instead of duplicating it.
//
// The allow-list in setRoomLight is a security boundary, not a convenience: the
// console can only ever be pointed at a bulb the room's own config names, never
// at an arbitrary HA entity id a client happens to send.

const path = require("path");
const { THUNDER_CLAP_SECONDS, THUNDER_DURATION_SECONDS } = require("./thunderCues.js");

function clampBrightnessPct(value) {
  return Math.min(100, Math.max(1, Math.round(value)));
}

// A light's effect button runs until the GM stops it. Each "strike" plays the
// HA effect for strikeSeconds, then the light rests as it was for about
// pauseSeconds before the next one. A pause of 0 leaves the effect running
// without a break.
const DEFAULT_STRIKE_SECONDS = 2;
const DEFAULT_PAUSE_SECONDS = 4;
const MAX_EFFECT_SECONDS = 60;

function effectSeconds(value, fallback, min) {
  const n = Number(value);
  if (value === "" || value == null || !Number.isFinite(n)) return fallback;
  return Math.min(MAX_EFFECT_SECONDS, Math.max(min, Math.round(n * 10) / 10));
}

// Room configs are close-cousin shaped to relay channels: an id plus a label.
// Unknown keys are stripped here so a stray field never rides along into the
// saved file and back out into an HA call.
function sanitiseLight(entry) {
  if (!entry || typeof entry !== "object") {
    throw new Error("Each light must be an object.");
  }
  const entityId = entry.entityId;
  if (typeof entityId !== "string" || !entityId.startsWith("light.") || /\s/.test(entityId)) {
    throw new Error(`Invalid light entity id: ${JSON.stringify(entityId)}`);
  }
  const label = typeof entry.label === "string" ? entry.label.trim() : "";
  const effect = sanitiseEffect(entry.effect);
  return effect ? { entityId, label, effect } : { entityId, label };
}

// Thunder: ScreenGOD's own effect, not one of HA's. The room display plays the
// thunder recording and the strip flashes white on each clap in it
// (ipc/thunderCues.js). leadMs fires each flash that much before its clap, to
// make up for the bulb answering slower than the speaker.
const THUNDER_SOUND_DEFAULT = "Thunder.mp3";
const THUNDER_LEAD_DEFAULT_MS = 400;
const AUDIO_FILE = /\.(mp3|wav|ogg|m4a)$/i;

function sanitiseThunder(effect) {
  const raw = typeof effect.sound === "string" ? effect.sound.trim() : "";
  const sound = raw || THUNDER_SOUND_DEFAULT;
  // A bare file name in the room's own folder: no folders, so a saved config
  // can never point the display outside the room.
  if (sound !== path.basename(sound) || sound.startsWith(".") || !AUDIO_FILE.test(sound)) {
    throw new Error("The thunder sound must be an audio file in the room's folder, e.g. Thunder.mp3.");
  }
  const lead = Number(effect.leadMs);
  const leadMs =
    effect.leadMs === "" || effect.leadMs == null || !Number.isFinite(lead)
      ? THUNDER_LEAD_DEFAULT_MS
      : Math.min(3000, Math.max(-3000, Math.round(lead)));
  return { kind: "thunder", name: "Thunder", sound, leadMs };
}

// The one effect a light's button plays: Thunder, or an HA effect and its
// rhythm. An HA name is not checked against HA's effect_list here - HA may be
// offline while an admin saves - but HA refuses a name the light does not
// have, so a stale one fails loudly at the button instead of doing something
// else.
function sanitiseEffect(effect) {
  if (effect == null || effect === "") return null;
  if (typeof effect !== "object") throw new Error("A light effect must be an object.");
  if (effect.kind === "thunder") return sanitiseThunder(effect);
  const name = typeof effect.name === "string" ? effect.name.trim() : "";
  if (!name || name.toLowerCase() === "off") return null;
  if (name.length > 64) throw new Error("That effect name is too long.");
  return {
    name,
    strikeSeconds: effectSeconds(effect.strikeSeconds, DEFAULT_STRIKE_SECONDS, 0.5),
    pauseSeconds: effectSeconds(effect.pauseSeconds, DEFAULT_PAUSE_SECONDS, 0),
  };
}

// For reads: a hand-edited lights.json with a broken effect shows no button
// rather than breaking the whole panel.
function savedEffectOf(entry) {
  try {
    return sanitiseEffect(entry.effect);
  } catch {
    return null;
  }
}

// HA lists "Off" among a light's effects; it is the absence of one, not a
// choice worth a button.
function effectListFrom(attributes) {
  const list = attributes && attributes.effect_list;
  if (!Array.isArray(list)) return [];
  return list.filter((name) => typeof name === "string" && name.toLowerCase() !== "off");
}

function saveRoomLights(room, lights) {
  if (!Array.isArray(lights)) {
    throw new Error("Lights must be an array.");
  }
  const seen = new Set();
  const cleaned = [];
  for (const raw of lights) {
    const light = sanitiseLight(raw);
    if (seen.has(light.entityId)) continue;
    seen.add(light.entityId);
    cleaned.push(light);
  }
  room.saveLights(cleaned);
  return cleaned;
}

// attributes.supported_color_modes lists every mode the entity can run in
// (HA reports this even while the light is off). "onoff" is the only mode
// with no brightness axis, so a light that reports ONLY that mode cannot dim.
// A missing/malformed list means we don't know - treat as not dimmable.
function supportsBrightnessFrom(attributes) {
  const modes = attributes && attributes.supported_color_modes;
  if (!Array.isArray(modes) || modes.length === 0) return false;
  return !modes.every((mode) => mode === "onoff");
}

// Any of these modes takes a colour; "color_temp", "white" and "onoff" alone
// do not.
const COLOR_MODES = new Set(["hs", "rgb", "rgbw", "rgbww", "xy"]);

function supportsColorFrom(attributes) {
  const modes = attributes && attributes.supported_color_modes;
  return Array.isArray(modes) && modes.some((mode) => COLOR_MODES.has(mode));
}

// HA fills rgb_color in for every colour mode, hs included, so the panel can
// show one picker whatever the bulb speaks natively.
function rgbColorFrom(state, attributes) {
  if (state !== "on") return null;
  const rgb = attributes && attributes.rgb_color;
  return Array.isArray(rgb) && rgb.length === 3 ? rgb : null;
}

function sanitiseRgb(value) {
  if (!Array.isArray(value) || value.length !== 3) {
    throw new Error("A light colour must be three numbers.");
  }
  return value.map((channel) => {
    const n = Number(channel);
    if (!Number.isFinite(n)) throw new Error("A light colour must be three numbers.");
    return Math.min(255, Math.max(0, Math.round(n)));
  });
}

function brightnessPctFrom(state, attributes) {
  if (state !== "on") return null;
  const raw = attributes && attributes.brightness;
  if (typeof raw !== "number" || Number.isNaN(raw)) return null;
  return Math.round((raw / 255) * 100);
}

async function getRoomLights(haClient, room) {
  const saved = room.loadLights();
  const connected = Boolean(haClient && haClient.isAuthenticated);

  let byId = new Map();
  if (connected) {
    try {
      const states = await haClient.getStates();
      byId = new Map(states.map((state) => [state.entity_id, state]));
    } catch (error) {
      console.error(`[room:${room.id}] Could not read HA states for lights:`, error.message);
    }
  }

  const lights = saved.map((entry) => {
    const haState = byId.get(entry.entityId);
    const attributes = (haState && haState.attributes) || {};
    const state = connected && haState ? haState.state : "unknown";
    const name = attributes.friendly_name || entry.entityId;
    return {
      entityId: entry.entityId,
      label: entry.label || name,
      state,
      brightnessPct: brightnessPctFrom(state, attributes),
      supportsBrightness: supportsBrightnessFrom(attributes),
      supportsColor: supportsColorFrom(attributes),
      rgbColor: rgbColorFrom(state, attributes),
      name,
      effect: savedEffectOf(entry),
      effectPlaying: activeEffects.has(entry.entityId),
    };
  });

  return { connected, lights, cleaning: activeCleaning.has(room.id) };
}

async function getAvailableLights(haClient) {
  if (!haClient || !haClient.isAuthenticated) return [];
  try {
    const states = await haClient.getStates();
    return states
      .filter((state) => state.entity_id.split(".")[0] === "light")
      .map((state) => ({
        entityId: state.entity_id,
        name: state.attributes.friendly_name || state.entity_id,
        state: state.state,
        effects: effectListFrom(state.attributes),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (error) {
    console.error("Error getting available lights:", error);
    return [];
  }
}

async function setRoomLight(haClient, room, entityId, command) {
  const id = typeof entityId === "string" ? entityId : "";
  if (!id.startsWith("light.")) {
    throw new Error("That light is not configured for this room.");
  }
  const configured = room.loadLights().some((entry) => entry.entityId === id);
  if (!configured) {
    throw new Error("That light is not configured for this room.");
  }
  if (!haClient || !haClient.isAuthenticated) {
    throw new Error("Home Assistant is not connected.");
  }

  const wanted = command && command.state;
  // Strict on purpose: an unrecognised command is refused, not read as "off".
  if (wanted !== "on" && wanted !== "off") {
    throw new Error("A light command must be on or off.");
  }
  // A GM switching, dimming or colouring the light takes it over from a
  // running effect; otherwise the next strike would undo what they just did.
  const stopped = cancelEffect(id);
  const hadEffect = Boolean(stopped && stopped.kind !== "thunder");
  if (wanted === "off") {
    // See restoreLight: a Tapo strip switched off mid-effect brings the effect
    // back the next time it is switched on.
    if (hadEffect) await haClient.callService("light", "turn_on", { entity_id: id, effect: "Off" });
    await haClient.callService("light", "turn_off", { entity_id: id });
    return { success: true };
  }

  const serviceData = { entity_id: id };
  if (Number.isFinite(command.brightnessPct)) {
    serviceData.brightness_pct = clampBrightnessPct(command.brightnessPct);
  }
  if (command.rgbColor != null) serviceData.rgb_color = sanitiseRgb(command.rgbColor);
  await haClient.callService("light", "turn_on", serviceData);
  return { success: true };
}

// ---- effect button ------------------------------------------------------------
//
// A GM presses the button as the thunder starts and presses it again to stop.
// While it runs the server loops strike -> pause -> strike, and on stop puts
// the light back exactly as it was. The loop lives here, in the server, so it
// keeps going (and can still be stopped) when the console that started it
// reloads or another console opens the panel.
//
// Keyed by entity id: one loop per light.
const activeEffects = new Map();

function snapshotFrom(haState) {
  const attributes = (haState && haState.attributes) || {};
  const effect = typeof attributes.effect === "string" ? attributes.effect : null;
  return {
    state: haState ? haState.state : "unknown",
    brightness: typeof attributes.brightness === "number" ? attributes.brightness : null,
    colorMode: attributes.color_mode || null,
    hsColor: Array.isArray(attributes.hs_color) ? attributes.hs_color : null,
    colorTempKelvin:
      typeof attributes.color_temp_kelvin === "number" ? attributes.color_temp_kelvin : null,
    effect: effect && effect.toLowerCase() !== "off" ? effect : null,
    supportsColor: supportsColorFrom(attributes),
    supportsColorTemp:
      Array.isArray(attributes.supported_color_modes) &&
      attributes.supported_color_modes.includes("color_temp"),
  };
}

// The light between strikes: as it was before the button, except an off light
// just goes off - clearing the effect first (as restoreLight does) would flash
// its old colour in the dark between every strike, and the next strike sets
// the effect again anyway.
//
// `extra` rides along on every call - Thunder passes { transition: 0 } so the
// strip snaps back instead of fading through the bulb's smooth-off.
async function restLight(haClient, entityId, snapshot, extra = {}) {
  if (snapshot.state !== "on") {
    await haClient.callService("light", "turn_off", { entity_id: entityId, ...extra });
    return;
  }
  await restoreLight(haClient, entityId, snapshot, { extra });
}

async function restoreLight(haClient, entityId, snapshot, { clearEffect = true, extra = {} } = {}) {
  if (snapshot.state !== "on") {
    // Clear the effect before switching off. A Tapo strip turned off mid-
    // effect resumes that effect the next time it is switched on, so the GM's
    // next plain "On" would bring the lightning back. Thunder never set an
    // HA effect, so it skips this (and the flash of old colour it can cause).
    if (clearEffect) {
      await haClient.callService("light", "turn_on", { entity_id: entityId, effect: "Off" });
    }
    await haClient.callService("light", "turn_off", { entity_id: entityId, ...extra });
    return;
  }
  const serviceData = { entity_id: entityId, ...extra };
  if (snapshot.brightness != null) serviceData.brightness = snapshot.brightness;
  if (snapshot.effect) serviceData.effect = snapshot.effect;
  else if (snapshot.colorMode === "hs" && snapshot.hsColor) serviceData.hs_color = snapshot.hsColor;
  else if (snapshot.colorMode === "color_temp" && snapshot.colorTempKelvin != null) {
    serviceData.color_temp_kelvin = snapshot.colorTempKelvin;
  } else serviceData.effect = "Off";
  await haClient.callService("light", "turn_on", serviceData);
}

// Stops a light's loop (and Thunder's sound) without touching the light.
// Returns the stopped record, or null if nothing was running.
function cancelEffect(entityId) {
  const record = activeEffects.get(entityId);
  if (!record) return null;
  record.stopped = true;
  record.clearTimer(record.timer);
  activeEffects.delete(entityId);
  if (record.stopSound) {
    try {
      record.stopSound();
    } catch (error) {
      console.error(`Could not stop the sound for ${entityId}:`, error.message);
    }
  }
  return record;
}

// ---- Thunder ------------------------------------------------------------------
//
// The clap times are fixed points in the recording, so the schedule is worked
// out from the moment the sound was started, not chained flash to flash: a slow
// HA reply delays that one flash, never every flash after it. When the track
// ends the display loops it, and the schedule starts its next lap with it.

// Lightning white. Colour temperature, not rgb_color [255,255,255]: the Tapo
// L900 hears that as hue 0 / saturation 0 and fades there from whatever hue it
// was on, sweeping through red on the way (seen on the JP strip, 2026-10-14).
// A colour-temperature white has no hue to sweep.
const LIGHTNING_KELVIN = 6500;

// The storm, as the GMs asked for it (2026-10-14): the room stays in the
// colour the strip already had when Thunder was pressed - the GM picks it with
// the panel's colour square first - and each clap flashes white twice and
// drops straight back to it. A strip that was off sits in STORM_BLUE instead,
// bright enough for players still hunting clues.
// Every step snaps (transition 0): a fade between blue and white reads as a
// colour change, not a strike. holdMs is on top of HA's own reply time (about
// 0.45 s per call on the JP strip).
// While Thunder runs the room colour is held at or below this (about 45%), so
// a full-brightness white flash is a real jump. At the GM's own 100% a white
// flash over a pale colour barely showed (JP strip, pale cyan, 2026-10-14).
// Stop still puts the strip back at whatever brightness it had.
const THUNDER_REST_MAX_BRIGHTNESS = 115;
const STORM_BLUE = { hs_color: [217, 54], brightness: THUNDER_REST_MAX_BRIGHTNESS };
// Full brightness, held long enough for the strip to actually get there: the
// Tapo eases into a new level, and at 150 ms it was sent back before it reached
// 100% (JP, 2026-10-14). Two flashes with this hold plus HA's ~0.45 s per call
// still fit inside the closest pair of claps (2.7 s).
const FLASH = { brightness: 255, transition: 0, holdMs: 400 };
const BACK_TO_REST = { rest: true, transition: 0, holdMs: 100 };
const THUNDER_PATTERN = Object.freeze([FLASH, BACK_TO_REST, FLASH]);
const FIRST_FLASH = THUNDER_PATTERN.indexOf(FLASH);
// After the last flash the blue fades back in a little: an afterglow.
const THUNDER_AFTERGLOW_SECONDS = 0.4;
// Starting guess for one HA call, until the strip has been measured.
const INITIAL_CALL_MS = 450;

// How long from starting a clap's pattern to its first flash reaching the
// strip: the holds and HA's reply time for each step before it, plus the
// flash's own call. Each clap starts this much earlier so the flash lands on
// the bang.
function thunderBuildMs(record) {
  return THUNDER_PATTERN.slice(0, FIRST_FLASH).reduce(
    (total, step) => total + step.holdMs + record.callMs,
    record.callMs
  );
}

function stepData(entityId, step, snapshot) {
  const data = { entity_id: entityId, brightness: step.brightness, transition: step.transition };
  if (step.hs_color) {
    if (snapshot.supportsColor) data.hs_color = step.hs_color;
  } else if (snapshot.supportsColorTemp) data.color_temp_kelvin = LIGHTNING_KELVIN;
  else if (snapshot.supportsColor) data.rgb_color = [255, 255, 255];
  return data;
}

// Between claps: the strip's own colour from before Thunder, or STORM_BLUE if
// it was off.
async function thunderRest(haClient, entityId, snapshot, transition = THUNDER_AFTERGLOW_SECONDS) {
  if (snapshot.state === "on") {
    const brightness = Math.min(snapshot.brightness ?? 255, THUNDER_REST_MAX_BRIGHTNESS);
    await restoreLight(haClient, entityId, { ...snapshot, brightness }, { extra: { transition } });
    return;
  }
  await haClient.callService("light", "turn_on", stepData(entityId, { ...STORM_BLUE, transition }, snapshot));
}

// Awaited call by call so the steps cannot reach the strip out of order. Each
// call is timed, and the running average moves the next clap's start.
async function thunderFlash(haClient, entityId, record) {
  for (const step of THUNDER_PATTERN) {
    if (record.stopped) return;
    const before = record.now();
    if (step.rest) await thunderRest(haClient, entityId, record.snapshot, step.transition);
    else await haClient.callService("light", "turn_on", stepData(entityId, step, record.snapshot));
    record.callMs = record.callMs * 0.8 + (record.now() - before) * 0.2;
    await record.sleep(step.holdMs);
  }
  if (record.stopped) return;
  await thunderRest(haClient, entityId, record.snapshot);
}

function runThunder(haClient, room, entityId, effect, record) {
  const lapMs = THUNDER_DURATION_SECONDS * 1000;
  let lap = 0;
  let index = 0;

  const scheduleNext = () => {
    if (record.stopped) return;
    if (index >= THUNDER_CLAP_SECONDS.length) {
      index = 0;
      lap += 1;
    }
    const due =
      record.startedAt +
      lap * lapMs +
      THUNDER_CLAP_SECONDS[index] * 1000 -
      effect.leadMs -
      thunderBuildMs(record);
    index += 1;
    record.timer = record.setTimer(fire, Math.max(0, due - record.now()));
  };

  const fire = () => {
    if (record.stopped) return;
    scheduleNext();
    // Claps are 2.7 s apart at the closest and the pattern is seven HA calls,
    // so one still running means HA has fallen behind: drop this clap rather
    // than queue flashes up late.
    if (record.flashing) return;
    record.flashing = true;
    thunderFlash(haClient, entityId, record)
      .catch((error) => {
        if (!record.stopped) {
          console.error(`[room:${room.id}] Thunder flash on ${entityId} failed:`, error.message);
        }
      })
      .finally(() => {
        record.flashing = false;
      });
  };

  scheduleNext();
}

function runEffectLoop(haClient, room, entityId, effect, record) {
  const strikeMs = effect.strikeSeconds * 1000;
  const pauseMs = effect.pauseSeconds * 1000;

  const fail = (error) => {
    if (record.stopped) return;
    console.error(`[room:${room.id}] ${effect.name} on ${entityId} stopped:`, error.message);
    cancelEffect(entityId);
  };

  // After a strike: rest once the strike has played, unless there is no pause
  // (the effect then just keeps running until stopped).
  const afterStrike = () => {
    if (record.stopped || pauseMs === 0) return;
    record.timer = record.setTimer(rest, strikeMs);
  };

  const strike = async () => {
    if (record.stopped) return;
    try {
      await haClient.callService("light", "turn_on", { entity_id: entityId, effect: effect.name });
    } catch (error) {
      return fail(error);
    }
    afterStrike();
  };

  const rest = async () => {
    if (record.stopped) return;
    try {
      await restLight(haClient, entityId, record.snapshot);
    } catch (error) {
      return fail(error);
    }
    if (record.stopped) return;
    // A little irregular, the way real lightning is: 75%-125% of the pause.
    const jittered = pauseMs * (0.75 + record.random() * 0.5);
    record.timer = record.setTimer(strike, jittered);
  };

  return afterStrike;
}

async function startRoomLightEffect(
  haClient,
  room,
  entityId,
  {
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    random = Math.random,
    now = Date.now,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    // { play(fileName), stop() } - the room display's thunder track. Supplied
    // by server/localServer.js; play throws when it cannot (no display, no
    // file), and that reaches the GM before the light is touched.
    sound = null,
  } = {}
) {
  const id = typeof entityId === "string" ? entityId : "";
  // Same allow-list as setRoomLight, and the effect itself comes from the
  // room's saved config, never from the client: a console can only replay
  // what an admin set up.
  const entry = room.loadLights().find((light) => light.entityId === id);
  if (!id.startsWith("light.") || !entry) {
    throw new Error("That light is not configured for this room.");
  }
  const effect = sanitiseEffect(entry.effect);
  if (!effect) {
    throw new Error("That light has no effect set up. Choose one under Configure.");
  }
  if (!haClient || !haClient.isAuthenticated) {
    throw new Error("Home Assistant is not connected.");
  }
  // Already running (a second console, or a double tap): nothing to do. A
  // fresh snapshot now would capture the lightning itself as "how it was".
  if (activeEffects.has(id)) return { success: true, playing: true };

  const states = await haClient.getStates();
  const record = {
    kind: effect.kind || "ha",
    snapshot: snapshotFrom(states.find((state) => state.entity_id === id)),
    timer: null,
    stopped: false,
    flashing: false,
    stopSound: null,
    setTimer,
    clearTimer,
    random,
    now,
    sleep,
  };

  if (effect.kind === "thunder") {
    if (!sound) throw new Error("Thunder needs the room display, which is not available here.");
    sound.play(effect.sound);
    record.startedAt = now();
    record.callMs = INITIAL_CALL_MS;
    record.stopSound = () => sound.stop();
    activeEffects.set(id, record);
    // Into the resting colour now, not at the first clap seconds later: storm
    // blue for a strip that was off, its own colour held down to the cap for
    // one that was on. Already there - nothing to send.
    const snap = record.snapshot;
    const alreadyResting =
      snap.state === "on" && snap.brightness != null && snap.brightness <= THUNDER_REST_MAX_BRIGHTNESS;
    if (!alreadyResting) {
      thunderRest(haClient, id, snap, 0.4).catch((error) => {
        console.error(`[room:${room.id}] Could not set ${id} to its storm colour:`, error.message);
      });
    }
    runThunder(haClient, room, id, effect, record);
    return { success: true, playing: true };
  }

  // Registered before the first strike so a double tap sees it and stops
  // there instead of taking a second snapshot.
  activeEffects.set(id, record);
  // The first strike is awaited so a refused effect name reaches the GM as an
  // error instead of only the server log; the loop takes over after it.
  try {
    await haClient.callService("light", "turn_on", { entity_id: id, effect: effect.name });
  } catch (error) {
    if (activeEffects.get(id) === record) activeEffects.delete(id);
    throw error;
  }
  runEffectLoop(haClient, room, id, effect, record)();
  return { success: true, playing: true };
}

async function stopRoomLightEffect(haClient, room, entityId) {
  const id = typeof entityId === "string" ? entityId : "";
  const configured = room.loadLights().some((light) => light.entityId === id);
  if (!id.startsWith("light.") || !configured) {
    throw new Error("That light is not configured for this room.");
  }
  const record = cancelEffect(id);
  if (!record) return { success: true, playing: false };
  if (!haClient || !haClient.isAuthenticated) {
    throw new Error("Home Assistant is not connected.");
  }
  // Thunder ends in the dark, whatever the strip was doing before it (the
  // GMs' call, 2026-10-14): the storm is over, the room goes off. Thunder
  // never set an HA effect, so there is none to clear first.
  if (record.kind === "thunder") {
    await haClient.callService("light", "turn_off", { entity_id: id });
  } else {
    await restoreLight(haClient, id, record.snapshot);
  }
  return { success: true, playing: false };
}

// ---- Cleaning -----------------------------------------------------------------
//
// The Special Effects page's Cleaning button: every light in the room up to
// 100% so the GM can reset the room, and back to how each one was on the second
// press. Held here, not in the page, so a reload or a second console still sees
// it on. Keyed by room id; the value is each light's snapshot from before.
const activeCleaning = new Map();

async function startRoomCleaning(haClient, room) {
  if (!haClient || !haClient.isAuthenticated) {
    throw new Error("Home Assistant is not connected.");
  }
  // A second console or a double tap: already on. A fresh snapshot now would
  // record the cleaning light itself as "how it was".
  if (activeCleaning.has(room.id)) return { success: true, cleaning: true };
  const ids = room
    .loadLights()
    .map((entry) => entry.entityId)
    .filter((id) => typeof id === "string" && id.startsWith("light."));
  if (ids.length === 0) throw new Error("This room has no lights set up.");

  const states = await haClient.getStates();
  const snapshots = new Map();
  const commands = [];
  for (const id of ids) {
    // A running effect (and Thunder's sound) stops here. Thunder ends in the
    // dark (see stopRoomLightEffect), so a light Cleaning took from it comes
    // back off; any other effect's own snapshot - the light before the effect
    // - is the one to come back to, not a strike.
    const record = cancelEffect(id);
    const snapshot =
      record && record.kind === "thunder"
        ? { ...record.snapshot, state: "off" }
        : record
        ? record.snapshot
        : snapshotFrom(states.find((st) => st.entity_id === id));
    snapshots.set(id, snapshot);
    const data = { entity_id: id, brightness_pct: 100 };
    // An HA effect keeps running on the strip unless told to stop.
    if (record && record.kind !== "thunder") data.effect = "Off";
    commands.push(data);
  }
  // Registered before the commands, so a failure part way still lets the
  // second press put back the lights that did change.
  activeCleaning.set(room.id, snapshots);
  await Promise.all(commands.map((data) => haClient.callService("light", "turn_on", data)));
  return { success: true, cleaning: true };
}

async function stopRoomCleaning(haClient, room) {
  const snapshots = activeCleaning.get(room.id);
  if (!snapshots) return { success: true, cleaning: false };
  if (!haClient || !haClient.isAuthenticated) {
    throw new Error("Home Assistant is not connected.");
  }
  activeCleaning.delete(room.id);
  await Promise.all(
    [...snapshots].map(([id, snapshot]) => restoreLight(haClient, id, snapshot, { clearEffect: false }))
  );
  return { success: true, cleaning: false };
}

module.exports = {
  getRoomLights,
  getAvailableLights,
  saveRoomLights,
  setRoomLight,
  startRoomLightEffect,
  stopRoomLightEffect,
  startRoomCleaning,
  stopRoomCleaning,
};
