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
const { clampThunderDelayMs } = require("./mediaHandlers.js");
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
  const light = effect ? { entityId, label, effect } : { entityId, label };
  // Saved only when they differ from the default, so an untouched light's
  // entry stays as it always was.
  if (entry.flicker === false) light.flicker = false;
  const minPct = brightnessLimit(entry.minBrightnessPct, "Min");
  const maxPct = brightnessLimit(entry.maxBrightnessPct, "Max");
  if (minPct != null && maxPct != null && minPct > maxPct) {
    throw new Error(`${label || entityId}: min brightness must not be above max brightness.`);
  }
  if (minPct != null) light.minBrightnessPct = minPct;
  if (maxPct != null) light.maxBrightnessPct = maxPct;
  return light;
}

// A light's own brightness limits for the effects that drive it (Mine lights'
// flicker moves between them; Thunder rests at min and flashes at max), in
// percent. Blank is "the effect's own default".
function brightnessLimit(value, which) {
  if (value === "" || value == null) return null;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(`${which} brightness must be a number from 1 to 100.`);
  return clampBrightnessPct(n);
}

// The same limits for reads: a hand-edited lights.json with a bad value reads
// as no limit rather than breaking the panel.
function brightnessLimitsOf(entry) {
  const read = (value) => {
    try {
      return brightnessLimit(value, "");
    } catch {
      return null;
    }
  };
  const minPct = read(entry && entry.minBrightnessPct);
  const maxPct = read(entry && entry.maxBrightnessPct);
  if (minPct != null && maxPct != null && minPct > maxPct) return { minPct: null, maxPct: null };
  return { minPct, maxPct };
}

// HA's 0-255 from a percentage.
function pctToBrightness(pct) {
  return Math.round((pct / 100) * 255);
}

// Thunder: ScreenGOD's own effect, not one of HA's. The room display plays the
// thunder recording and the strip, storm blue otherwise, flashes red before
// each clap in it (ipc/thunderCues.js). leadMs is how long before the clap is heard
// the flash lands: the lightning first, then its thunder. HA's own reply time
// is allowed for on top of it.
const THUNDER_SOUND_DEFAULT = "Thunder.mp3";
// 1500 ms: on the JP L900 the flash shows a moment after HA has answered, and
// at 400 or 1000 the red and the thunder still came together. 1500 gave a
// clear flash-then-thunder in the room (2026-10-19).
const THUNDER_LEAD_DEFAULT_MS = 1500;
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
      // For Configure: whether a plain light joins Mine lights, and its
      // brightness limits (null = the effect's own default).
      flicker: entry.flicker !== false,
      minBrightnessPct: brightnessLimitsOf(entry).minPct,
      maxBrightnessPct: brightnessLimitsOf(entry).maxPct,
    };
  });

  return { connected, lights, cleaning: activeCleaning.has(room.id), mine: activeMine.has(room.id) };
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
  // Switching a bulb by hand takes it out of Mine lights' flicker, and out of
  // Cleaning/Reset's re-checks, so they do not pull it back in.
  releaseMineLight(room.id, id);
  skipMineRecheck(room.id, id);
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

// The storm, as the GMs picked it watching the JP strip (2026-10-19): the
// strip rests in STORM_BLUE (about 45%) and each clap is an instant flash of
// full red that lands just before the thunder is heard, then straight back to
// the blue. The blue is the same as the earlier version's, whatever colour
// the strip had before Thunder.
//
// Nothing is sent with a transition. The JP L900 ignores a switch-on that
// carries transition 0 - HA reports it done, the strip stays as it was - so
// every flash of the earlier versions was lost (watched in the room,
// 2026-10-19). Without one, a colour change on the strip is instant.
// holdMs is on top of HA's own reply time (0.2-0.45 s per call on the JP
// strip). Flash, hold and back to blue fit well inside the closest pair of
// claps (2.6 s).
const STORM_BLUE = { hs_color: [217, 54], brightness: 115 };
const FLASH = { hs_color: [0, 100], brightness: 255, holdMs: 400 };
// Starting guess for one HA call, until the strip has been measured.
const INITIAL_CALL_MS = 450;

// A strip without colour still flashes: only the brightness changes.
function stepData(entityId, step, snapshot) {
  const data = { entity_id: entityId, brightness: step.brightness };
  if (snapshot.supportsColor) data.hs_color = step.hs_color;
  return data;
}

// The light's own limits from Configure: it rests at its min and flashes at
// its max. Unset, the storm is the GMs' STORM_BLUE and FLASH. A max set below
// the default rest pulls the rest down with it, so the flash stays the
// brightest thing in the storm.
function thunderLevels(limits = {}) {
  const flash = limits.maxPct != null ? pctToBrightness(limits.maxPct) : FLASH.brightness;
  const rest = limits.minPct != null ? pctToBrightness(limits.minPct) : STORM_BLUE.brightness;
  return { rest: Math.min(rest, flash), flash };
}

function thunderRest(haClient, entityId, snapshot, limits) {
  const step = { ...STORM_BLUE, brightness: thunderLevels(limits).rest };
  return haClient.callService("light", "turn_on", stepData(entityId, step, snapshot));
}

// Awaited call by call so the blue cannot reach the strip before the flash.
// The flash call is timed, and the running average moves the next clap's
// start so the flash lands where it should.
async function thunderFlash(haClient, entityId, record) {
  if (record.stopped) return;
  const before = record.now();
  const flash = { ...FLASH, brightness: thunderLevels(record.limits).flash };
  await haClient.callService("light", "turn_on", stepData(entityId, flash, record.snapshot));
  record.callMs = record.callMs * 0.8 + (record.now() - before) * 0.2;
  await record.sleep(FLASH.holdMs);
  if (record.stopped) return;
  await thunderRest(haClient, entityId, record.snapshot, record.limits);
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
    // The room's thunder delay is read per clap, so a change saved while the
    // storm is running lands on the next flash.
    const delayMs = clampThunderDelayMs(room.loadConfig().thunder_delay_ms);
    const due =
      record.startedAt +
      lap * lapMs +
      THUNDER_CLAP_SECONDS[index] * 1000 -
      effect.leadMs -
      record.callMs +
      delayMs;
    index += 1;
    record.timer = record.setTimer(fire, Math.max(0, due - record.now()));
  };

  const fire = () => {
    if (record.stopped) return;
    scheduleNext();
    // Claps are 2.6 s apart at the closest and a flash takes well under that,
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

// Per-room "Special effects" switch (Rooms page, Room setup): config.special_effects.
// OFF unless it is exactly true, so a room with no saved value is off. Every
// START of a sound or light effect checks it; stopping never does. Turning the
// switch off also ends every running effect and sets the lights to normal at
// 100% (normaliseRoomLights).
const SPECIAL_EFFECTS_OFF_MESSAGE = "Special effects are turned off for this room in Room setup.";

function specialEffectsEnabled(room) {
  try {
    return Boolean(room) && room.loadConfig().special_effects === true;
  } catch {
    return false;
  }
}

function assertSpecialEffects(room) {
  if (!specialEffectsEnabled(room)) throw new Error(SPECIAL_EFFECTS_OFF_MESSAGE);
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
  assertSpecialEffects(room);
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
    // Read again on every save of Configure (applyLightSettings), so a change
    // lands on the next flash.
    limits: brightnessLimitsOf(entry),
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
    // Into the storm blue now, not at the first clap seconds later.
    thunderRest(haClient, id, record.snapshot, record.limits).catch((error) => {
      console.error(`[room:${room.id}] Could not set ${id} to storm blue:`, error.message);
    });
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
  // Thunder ends in the storm blue, whatever the strip was doing before it:
  // the flashes and the sound stop, the room keeps glowing blue (2026-10-25;
  // it went dark before). Cleaning/Reset's Off is what switches it off (see
  // stopRoomCleaning). Thunder never set an HA effect, so there is none to
  // clear first.
  if (record.kind === "thunder") {
    await thunderRest(haClient, id, record.snapshot, record.limits);
  } else {
    await restoreLight(haClient, id, record.snapshot);
  }
  return { success: true, playing: false };
}

// ---- Cleaning/Reset -----------------------------------------------------------
//
// The Special Effects page's Cleaning/Reset button (2026-10-16). On: every
// effect stops - Thunder, any other light effect, Mine lights (and, in
// localServer, the sounds) - and every light in the room goes to its default
// white at 100% so the GM can reset the room. Off: the room is ready for the
// next game - Mine lights starts again on the plain bulbs, and every other
// light goes back to how it was before, but with no effect running.
//
// Held here, not in the page, so a reload or a second console still sees it
// on. Keyed by room id; the value is each light's snapshot from before.
const activeCleaning = new Map();

// The default colour: the warm white the venue's bulbs sit at normally.
const DEFAULT_KELVIN = 2700;

// The colour part of a light's Cleaning call, from what HA says it can do. A
// white-capable light gets DEFAULT_KELVIN within its range; a colour-only one
// plain white; a dimmable-only one nothing.
function defaultColourData(haState) {
  const attributes = (haState && haState.attributes) || {};
  const modes = Array.isArray(attributes.supported_color_modes) ? attributes.supported_color_modes : [];
  if (modes.includes("color_temp")) {
    const min = typeof attributes.min_color_temp_kelvin === "number" ? attributes.min_color_temp_kelvin : DEFAULT_KELVIN;
    const max = typeof attributes.max_color_temp_kelvin === "number" ? attributes.max_color_temp_kelvin : DEFAULT_KELVIN;
    return { color_temp_kelvin: Math.min(max, Math.max(min, DEFAULT_KELVIN)) };
  }
  if (supportsColorFrom(attributes)) return { hs_color: [0, 0] };
  return {};
}

async function startRoomCleaning(haClient, room) {
  assertSpecialEffects(room);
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
  // Mine lights stop here too, and a bulb comes back from Cleaning to how it
  // was before the flicker, not to whatever flicker step it was caught on.
  cancelMineRechecks(room.id);
  const beforeMine = cancelMine(room.id) || new Map();
  const snapshots = new Map();
  const commands = [];
  for (const id of ids) {
    // A running effect (and Thunder's sound) stops here. A Thunder light
    // comes back off whatever it was (see stopRoomCleaning); any other
    // effect's own snapshot - the light before the effect - is the one to
    // come back to, not a strike.
    const record = cancelEffect(id);
    const snapshot =
      record && record.kind === "thunder"
        ? { ...record.snapshot, state: "off" }
        : record
        ? record.snapshot
        : beforeMine.get(id) || snapshotFrom(states.find((st) => st.entity_id === id));
    snapshots.set(id, snapshot);
    const haState = states.find((st) => st.entity_id === id);
    const data = { entity_id: id, brightness_pct: 100, ...defaultColourData(haState) };
    // An HA effect keeps running on the strip unless told to stop - one this
    // server started, or one set from the Tapo app.
    if ((record && record.kind !== "thunder") || snapshotFrom(haState).effect) data.effect = "Off";
    commands.push(data);
  }
  // Registered before the commands, so a failure part way still lets the
  // second press put back the lights that did change.
  activeCleaning.set(room.id, snapshots);
  await Promise.all(commands.map((data) => haClient.callService("light", "turn_on", data)));
  return { success: true, cleaning: true };
}

// `options` are Mine lights' timers, for the tests.
async function stopRoomCleaning(haClient, room, options = {}) {
  const snapshots = activeCleaning.get(room.id);
  if (!snapshots) return { success: true, cleaning: false };
  if (!haClient || !haClient.isAuthenticated) {
    throw new Error("Home Assistant is not connected.");
  }
  activeCleaning.delete(room.id);

  // Everything but the plain bulbs back to how it was, minus any effect: the
  // other effects stay off until a GM starts one. A light with Thunder saved
  // ends in the dark - it was left glowing blue after Thunder's Stop, and
  // this is the one press that switches it off (2026-10-25).
  const bulbs = new Set(mineLightIds(room));
  const thunderIds = new Set(
    room
      .loadLights()
      .filter((entry) => savedEffectOf(entry)?.kind === "thunder")
      .map((entry) => entry.entityId)
  );
  await Promise.all(
    [...snapshots]
      .filter(([id]) => !bulbs.has(id))
      .map(([id, snapshot]) =>
        thunderIds.has(id)
          ? haClient.callService("light", "turn_off", { entity_id: id })
          : restoreLight(haClient, id, { ...snapshot, effect: null }, { clearEffect: false })
      )
  );

  // The plain bulbs go back to Mine lights. Cleaning is already off, so a
  // failure here (a bulb off at the wall) is reported, not a reason to stay on.
  let warning = null;
  if (bulbs.size > 0 && specialEffectsEnabled(room)) {
    try {
      await startRoomMine(haClient, room, options);
    } catch (error) {
      warning = `Mine lights did not start again: ${error.message}`;
      console.warn(`[room:${room.id}] ${warning}`);
    }
    // Checked again a few times: a bulb can miss the start (unavailable for a
    // moment, or dropped after failing steps) and stay in Cleaning's white.
    scheduleMineRechecks(haClient, room, options);
  }
  return { success: true, cleaning: false, mine: activeMine.has(room.id), ...(warning ? { warning } : {}) };
}

// Special effects switched off (server/localServer.js endSpecialEffects): every
// effect in the room ends - Mine lights, Thunder or any other, Cleaning - and
// each light that is on goes to its normal white at 100%, as Cleaning sets it.
// Not back to a snapshot: one taken mid-flicker left JP Room 2 orange
// (2026-10-16). A light that is off, or off at the wall, is left alone.
//
// thunderOff (Room setup's Reset lights): a light with Thunder saved - the LED
// strip - is switched off instead, the way Thunder's own Stop ends it in the
// dark. Without it the strip was left on in warm white (JP, 2026-10-16).
async function normaliseRoomLights(haClient, room, { thunderOff = false } = {}) {
  const saved = room.loadLights().filter((entry) => typeof entry.entityId === "string" && entry.entityId.startsWith("light."));
  const ids = saved.map((entry) => entry.entityId);
  const thunderIds = new Set(
    saved.filter((entry) => thunderOff && savedEffectOf(entry)?.kind === "thunder").map((entry) => entry.entityId)
  );
  cancelMineRechecks(room.id);
  cancelMine(room.id);
  activeCleaning.delete(room.id);
  const hadEffect = new Set(ids.filter((id) => cancelEffect(id)));
  if (ids.length === 0) return { success: true, lights: [] };
  if (!haClient || !haClient.isAuthenticated) {
    throw new Error("Home Assistant is not connected.");
  }
  const states = await haClient.getStates();
  const commands = [];
  const switchOff = [];
  for (const id of ids) {
    const haState = states.find((st) => st.entity_id === id);
    if (!haState || haState.state !== "on") continue;
    if (thunderIds.has(id)) {
      switchOff.push(id);
      continue;
    }
    const data = { entity_id: id, brightness_pct: 100, ...defaultColourData(haState) };
    if (hadEffect.has(id) || snapshotFrom(haState).effect) data.effect = "Off";
    commands.push(data);
  }
  await Promise.all([
    ...commands.map((data) => haClient.callService("light", "turn_on", data)),
    ...switchOff.map((id) => haClient.callService("light", "turn_off", { entity_id: id })),
  ]);
  return { success: true, lights: commands.map((data) => data.entity_id), off: switchOff };
}

// ---- Mine lights --------------------------------------------------------------
//
// Mine lights (task #8, 2026-10-15): the room's plain bulbs flicker like old
// lamps down a mine shaft, each on its own random timing, until stopped (Stop
// all) and each goes back to how it was. There is no button for it on the
// console any more (2026-10-16): it starts when the bulbs are switched on (see
// below) and when Cleaning/Reset is turned off. "Plain" is a light with no effect of its own: in JP that is the four
// Tapo bulbs, and the L900 strip - which carries Thunder - is left alone.
//
// Every step is one HA call, which takes about half a second to reach a Tapo
// bulb, so this is a lamp's unsteady flicker rather than a strobe. Held here,
// keyed by room id, like Cleaning, so a reload or a second console sees it.
const activeMine = new Map();

// Lantern light. A colour bulb gets amber - the JP Tapo bulbs only go down to
// 2500 K, hardly warmer than the 2700 K they sit at, so a white alone would not
// read as a lamp. A white-only bulb gets its warmest white, down to MINE_KELVIN.
const MINE_AMBER = [30, 85];
const MINE_KELVIN = 2200;

// What a bulb does next. Mostly lit and drifting, with quick dips and, now and
// then, a near-blackout - the power to the lamps faltering. A dip or blackout
// is always followed by a snap back up, so the room is never dark for long.
// Brightness is HA's 0-255; transition is seconds, holdMs is how long the step
// is left before the next one (on top of HA's own reply time).
function nextMineStep(random, previous) {
  const between = (min, max) => min + random() * (max - min);
  if (previous && previous.dark) {
    return { brightness: Math.round(between(170, 255)), transition: 0.2, holdMs: Math.round(between(300, 900)) };
  }
  const roll = random();
  if (roll < 0.1) {
    return { brightness: 3, transition: 0, holdMs: Math.round(between(500, 1500)), dark: true };
  }
  if (roll < 0.35) {
    return { brightness: Math.round(between(35, 110)), transition: 0, holdMs: Math.round(between(100, 350)), dark: true };
  }
  return {
    brightness: Math.round(between(140, 255)),
    transition: Math.round(between(0.5, 1.5) * 10) / 10,
    holdMs: Math.round(between(700, 2500)),
  };
}

// nextMineStep's levels run from 3 (the near-blackout) to 255. A bulb with its
// own limits in Configure gets the same flicker squeezed between them, so its
// blackout is its min and its brightest moment its max. Unset, nothing moves.
const MINE_DARKEST = 3;

function mineBrightness(brightness, limits = {}) {
  const low = limits.minPct != null ? pctToBrightness(limits.minPct) : MINE_DARKEST;
  const high = limits.maxPct != null ? pctToBrightness(limits.maxPct) : 255;
  if (low === MINE_DARKEST && high === 255) return brightness;
  const share = Math.min(1, Math.max(0, (brightness - MINE_DARKEST) / (255 - MINE_DARKEST)));
  return Math.max(1, Math.round(low + share * (high - low)));
}

function mineStepData(entityId, step, snapshot) {
  const data = {
    entity_id: entityId,
    brightness: mineBrightness(step.brightness, snapshot.limits),
    transition: step.transition,
  };
  if (snapshot.supportsColor) {
    data.hs_color = MINE_AMBER;
  } else if (snapshot.supportsColorTemp) {
    const min = snapshot.minKelvin || MINE_KELVIN;
    const max = snapshot.maxKelvin || MINE_KELVIN;
    data.color_temp_kelvin = Math.min(max, Math.max(min, MINE_KELVIN));
  }
  return data;
}

// Stops a room's flicker without touching the bulbs. Returns each bulb's
// snapshot from before it started, or null if it was not running.
function cancelMine(roomId) {
  const record = activeMine.get(roomId);
  if (!record) return null;
  record.stopped = true;
  for (const timer of record.timers.values()) record.clearTimer(timer);
  activeMine.delete(roomId);
  return record.snapshots;
}

// A bulb leaves the flicker - a GM switched it by hand, or (auto) it was
// switched off - and keeps whatever it was set to. The last one out ends the
// effect.
function releaseMineLight(roomId, entityId) {
  const record = activeMine.get(roomId);
  if (!record || !record.snapshots.has(entityId)) return;
  record.released.add(entityId);
  record.loops.delete(entityId);
  record.clearTimer(record.timers.get(entityId));
  record.timers.delete(entityId);
  if (record.released.size === record.snapshots.size) cancelMine(roomId);
}

function mineLightIds(room) {
  return room
    .loadLights()
    .filter((entry) => typeof entry.entityId === "string" && entry.entityId.startsWith("light."))
    .filter((entry) => !savedEffectOf(entry))
    // Flicker unticked in Configure: the bulb stays a plain bulb (2026-10-21).
    .filter((entry) => entry.flicker !== false)
    .map((entry) => entry.entityId);
}

function limitsFor(room, entityId) {
  return brightnessLimitsOf(room.loadLights().find((entry) => entry.entityId === entityId));
}

function mineSnapshot(haState, limits) {
  const attributes = (haState && haState.attributes) || {};
  return {
    ...snapshotFrom(haState),
    limits: limits || {},
    minKelvin: typeof attributes.min_color_temp_kelvin === "number" ? attributes.min_color_temp_kelvin : null,
    maxKelvin: typeof attributes.max_color_temp_kelvin === "number" ? attributes.max_color_temp_kelvin : null,
  };
}

function newMineRecord({ setTimer = setTimeout, clearTimer = clearTimeout, random = Math.random } = {}) {
  return {
    snapshots: new Map(),
    timers: new Map(),
    // The current loop of each bulb. A bulb that leaves and rejoins gets a new
    // one, so a step of the old loop still waiting on HA does not carry on
    // beside it.
    loops: new Map(),
    released: new Set(),
    stopped: false,
    setTimer,
    clearTimer,
    random,
  };
}

function runMineLight(haClient, room, entityId, record) {
  const loop = {};
  record.loops.set(entityId, loop);
  const alive = () => !record.stopped && record.loops.get(entityId) === loop;
  let previous = null;
  let failures = 0;
  const step = async () => {
    if (!alive()) return;
    const next = nextMineStep(record.random, previous);
    try {
      await haClient.callService("light", "turn_on", mineStepData(entityId, next, record.snapshots.get(entityId)));
      failures = 0;
      previous = next;
    } catch (error) {
      // A bulb that drops off the network for a moment should not end the
      // effect for the whole room; one that keeps failing is left alone.
      failures += 1;
      if (!alive()) return;
      console.error(`[room:${room.id}] Mine lights on ${entityId} failed:`, error.message);
      if (failures >= 5) return releaseMineLight(room.id, entityId);
    }
    if (!alive()) return;
    record.timers.set(entityId, record.setTimer(step, failures ? 2000 : next.holdMs));
  };
  // A random start, so the bulbs do not move in step from the first second.
  record.timers.set(entityId, record.setTimer(step, Math.round(record.random() * 600)));
}

async function startRoomMine(haClient, room, options = {}) {
  assertSpecialEffects(room);
  if (!haClient || !haClient.isAuthenticated) {
    throw new Error("Home Assistant is not connected.");
  }
  if (activeMine.has(room.id)) return { success: true, mine: true };
  if (activeCleaning.has(room.id)) {
    throw new Error("Cleaning is on - turn it off before starting Mine lights.");
  }
  const ids = mineLightIds(room);
  if (ids.length === 0) {
    throw new Error(
      "This room has no lights for Mine lights (lights with an effect, like Thunder, and lights with Flicker unticked in Configure are left out)."
    );
  }

  const states = await haClient.getStates();
  // Only bulbs HA can reach. HA takes a command for an unavailable bulb
  // without an error, so one switched off at the wall would otherwise be sent
  // a step every second or two for as long as the effect ran.
  const reachable = ids.filter((id) => {
    const haState = states.find((st) => st.entity_id === id);
    return haState && haState.state !== "unavailable" && haState.state !== "unknown";
  });
  if (reachable.length === 0) {
    throw new Error("None of this room's bulbs are reachable - are they switched on at the wall?");
  }
  const record = newMineRecord(options);
  for (const id of reachable) {
    record.snapshots.set(id, mineSnapshot(states.find((st) => st.entity_id === id), limitsFor(room, id)));
  }
  // Registered first, so a double tap sees it rather than taking a snapshot
  // of the flicker.
  activeMine.set(room.id, record);

  // Into the lamp light now, awaited so a refusal reaches the GM. Bulb by
  // bulb: one Tapo bulb slow to answer used to cancel the whole room and put
  // every bulb back to how it was - straight after Cleaning/Reset, its white
  // (2026-10-25). A bulb that missed this step still gets its loop, which
  // retries; only every bulb failing is a refusal.
  const results = await Promise.allSettled(
    reachable.map((id) =>
      haClient.callService(
        "light",
        "turn_on",
        mineStepData(id, { brightness: 200, transition: 0.5 }, record.snapshots.get(id))
      )
    )
  );
  if (results.every((result) => result.status === "rejected")) {
    const snapshots = cancelMine(room.id);
    if (snapshots) {
      await Promise.allSettled(
        [...snapshots].map(([id, snapshot]) => restoreLight(haClient, id, snapshot, { clearEffect: false }))
      );
    }
    throw results[0].reason;
  }
  results.forEach((result, i) => {
    if (result.status === "rejected") {
      console.error(`[room:${room.id}] Mine lights: first step on ${reachable[i]} failed:`, result.reason.message);
    }
  });
  for (const id of reachable) runMineLight(haClient, room, id, record);
  return { success: true, mine: true };
}

async function stopRoomMine(haClient, room) {
  // Stop all wins over Cleaning/Reset's re-checks, even with nothing running.
  cancelMineRechecks(room.id);
  const record = activeMine.get(room.id);
  if (!record) return { success: true, mine: false };
  if (!haClient || !haClient.isAuthenticated) {
    throw new Error("Home Assistant is not connected.");
  }
  const released = new Set(record.released);
  const snapshots = cancelMine(room.id);
  // Bulbs a GM already switched by hand, or that were switched off, keep that.
  await Promise.all(
    [...snapshots]
      .filter(([id]) => !released.has(id))
      .map(([id, snapshot]) => restoreLight(haClient, id, snapshot, { clearEffect: false }))
  );
  return { success: true, mine: false };
}

// ---- Mine lights, started by the bulbs ----------------------------------------
//
// The rooms keep their bulbs off, and the GMs wanted the flicker to begin when
// the bulbs are switched on (2026-10-15) - from the console, the Tapo app, an
// HA automation, or power coming back at the wall - with no button press. It
// comes with the room's Special effects switch: on, and the bulbs flicker
// whenever they are switched on (one setting, 2026-10-16). Each
// plain bulb flickers while it is on: switched on, it joins; switched off, it
// leaves and stays off.
//
// The flicker never switches a bulb off itself (its darkest step is
// brightness 3), so an "off" here is always someone else. While Cleaning is on
// its own 100% is left alone.
// Only the venue's server PC may start Mine lights by itself. A dev copy
// (`electron .`) reaches the same Home Assistant over Tailscale but keeps its
// own data/, so left running it flickered JP's bulbs on a theme the venue had
// already left (2026-10-16). Packaged: on unless AUTO_MINE_LIGHTS=false.
// Dev: off unless AUTO_MINE_LIGHTS=true. Only the auto-start - the button
// and stopping are unaffected.
function mineAutoStartAllowed({ packaged, env = {} } = {}) {
  if (env.AUTO_MINE_LIGHTS === "true") return true;
  if (env.AUTO_MINE_LIGHTS === "false") return false;
  return Boolean(packaged);
}

function mineAutoEnabled(room) {
  try {
    return specialEffectsEnabled(room);
  } catch {
    return false;
  }
}

function handleMineStateChanged(haClient, room, data, options = {}) {
  const entityId = data && data.entity_id;
  if (typeof entityId !== "string" || !entityId.startsWith("light.")) return null;
  const isOn = Boolean(data.new_state && data.new_state.state === "on");
  const record = activeMine.get(room.id);

  // A flickering bulb switched off, or gone unavailable (off at the wall),
  // leaves the flicker - whether it was started by the button or by being
  // switched on. Nothing is sent to it again until it comes back on.
  if (!isOn) {
    if (record && record.loops.has(entityId)) {
      releaseMineLight(room.id, entityId);
      console.log(`[room:${room.id}] Mine lights: ${entityId} is ${data.new_state ? data.new_state.state : "gone"}, left alone`);
      return "left";
    }
    return null;
  }

  const wasOn = Boolean(data.old_state && data.old_state.state === "on");
  if (wasOn) return null; // a flicker step or a GM's dimmer, not a switch-on
  if (!mineAutoEnabled(room) || activeCleaning.has(room.id)) return null;
  if (!mineLightIds(room).includes(entityId)) return null;
  if (!haClient || !haClient.isAuthenticated) return null;

  // Already flickering it (the button just switched it on): nothing to do.
  if (record && record.loops.has(entityId)) return "flickering";
  joinMine(haClient, room, entityId, data.new_state, options);
  console.log(`[room:${room.id}] Mine lights: ${entityId} switched on, flickering`);
  return "joined";
}

// One bulb into the room's flicker, starting the effect if it is the first.
function joinMine(haClient, room, entityId, haState, options) {
  const target = activeMine.get(room.id) || newMineRecord(options);
  target.released.delete(entityId);
  target.snapshots.set(entityId, mineSnapshot(haState, limitsFor(room, entityId)));
  activeMine.set(room.id, target);
  runMineLight(haClient, room, entityId, target);
}

// A clue file just switched Special effects on (localServer's
// afterClueFileSettings). Bulbs switched on from now join by themselves, but
// ones already on would sit there plain until someone switched them off and
// on again - so those join now (the GMs' call, 2026-10-19). Bulbs that are
// off, or off at the wall, are left as they are. Server PC only, like the
// switch-on start: the caller checks. Returns the bulbs that joined.
async function startMineOnLitBulbs(haClient, room, options = {}) {
  if (!mineAutoEnabled(room) || activeCleaning.has(room.id)) return [];
  if (!haClient || !haClient.isAuthenticated) return [];
  const ids = mineLightIds(room);
  if (ids.length === 0) return [];
  const states = await haClient.getStates();
  // Checked again after the wait: Cleaning, or Special effects off, may have
  // come in while HA answered.
  if (!mineAutoEnabled(room) || activeCleaning.has(room.id)) return [];
  const joined = [];
  for (const id of ids) {
    const haState = states.find((st) => st.entity_id === id);
    if (!haState || haState.state !== "on") continue;
    const record = activeMine.get(room.id);
    if (record && record.loops.has(id)) continue; // switched on meanwhile, already in
    joinMine(haClient, room, id, haState, options);
    joined.push(id);
  }
  if (joined.length) console.log(`[room:${room.id}] Mine lights: ${joined.join(", ")} already on, flickering`);
  return joined;
}

// ---- Mine lights, checked again after Cleaning/Reset --------------------------
//
// Some bulbs stayed in Cleaning's white after it was switched off (2026-10-25):
// one unavailable for a moment is left out of the start, and one that fails
// five steps in a row is dropped, and nothing brought either back while it
// stayed on. So Cleaning's Off looks again a few times: a plain bulb HA says
// is on but that is not flickering joins. One that is off, or off at the
// wall, is left alone - it may come back for the next look.
//
// Stop all, Cleaning on again or Special effects off cancel the looks; a bulb
// a GM switches by hand is left out of them. Keyed by room id.
const MINE_RECHECK_MS = [3000, 10000, 30000];
const mineRechecks = new Map();

function cancelMineRechecks(roomId) {
  const pending = mineRechecks.get(roomId);
  if (!pending) return;
  pending.cancelled = true;
  for (const timer of pending.timers) pending.clearTimer(timer);
  mineRechecks.delete(roomId);
}

function skipMineRecheck(roomId, entityId) {
  const pending = mineRechecks.get(roomId);
  if (pending) pending.skip.add(entityId);
}

function scheduleMineRechecks(haClient, room, options = {}) {
  cancelMineRechecks(room.id);
  const { setTimer = setTimeout, clearTimer = clearTimeout } = options;
  const pending = { timers: [], clearTimer, skip: new Set(), cancelled: false };
  mineRechecks.set(room.id, pending);
  MINE_RECHECK_MS.forEach((ms, index) => {
    const last = index === MINE_RECHECK_MS.length - 1;
    pending.timers.push(
      setTimer(async () => {
        try {
          await recheckMineBulbs(haClient, room, pending, options);
        } catch (error) {
          console.error(`[room:${room.id}] Mine lights check after Cleaning failed:`, error.message);
        } finally {
          if (last && mineRechecks.get(room.id) === pending) mineRechecks.delete(room.id);
        }
      }, ms)
    );
  });
}

async function recheckMineBulbs(haClient, room, pending, options) {
  const wanted = () => !pending.cancelled && mineAutoEnabled(room) && !activeCleaning.has(room.id);
  if (!wanted() || !haClient || !haClient.isAuthenticated) return [];
  const ids = mineLightIds(room).filter((id) => !pending.skip.has(id));
  if (ids.length === 0) return [];
  const states = await haClient.getStates();
  // Checked again after the wait: Stop all or Cleaning may have come in.
  if (!wanted()) return [];
  const joined = [];
  for (const id of ids) {
    if (pending.skip.has(id)) continue;
    const haState = states.find((st) => st.entity_id === id);
    if (!haState || haState.state !== "on") continue;
    const record = activeMine.get(room.id);
    if (record && record.loops.has(id)) continue;
    joinMine(haClient, room, id, haState, options);
    joined.push(id);
  }
  if (joined.length) {
    console.log(`[room:${room.id}] Mine lights: ${joined.join(", ")} missed the start after Cleaning, flickering now`);
  }
  return joined;
}

// Configure was just saved (server/localServer.js save-room-lights). What is
// running follows it at once rather than at the next start:
// - a bulb flickering that may no longer (Flicker unticked, or an effect
//   chosen, or taken out of the room) stops and goes back to how it was
//   before the flicker - the GMs could not stop it otherwise (2026-10-21);
// - the bulbs still flickering and a running Thunder take the new brightness
//   limits from their next step.
// Returns the bulbs taken out of the flicker.
async function applyLightSettings(haClient, room) {
  const saved = room.loadLights();
  const allowed = new Set(mineLightIds(room));
  const removed = [];
  const record = activeMine.get(room.id);
  if (record) {
    for (const [id, snapshot] of [...record.snapshots]) {
      if (allowed.has(id)) {
        snapshot.limits = limitsFor(room, id);
        continue;
      }
      const flickering = record.loops.has(id);
      releaseMineLight(room.id, id);
      if (flickering) removed.push([id, snapshot]);
    }
  }
  for (const entry of saved) {
    const running = activeEffects.get(entry.entityId);
    if (running) running.limits = brightnessLimitsOf(entry);
  }
  if (removed.length && haClient && haClient.isAuthenticated) {
    const results = await Promise.allSettled(
      removed.map(([id, snapshot]) => restoreLight(haClient, id, snapshot, { clearEffect: false }))
    );
    results.forEach((result, i) => {
      if (result.status === "rejected") {
        console.error(`[room:${room.id}] Could not put ${removed[i][0]} back after Mine lights:`, result.reason.message);
      }
    });
  }
  return removed.map(([id]) => id);
}

module.exports = {
  applyLightSettings,
  SPECIAL_EFFECTS_OFF_MESSAGE,
  specialEffectsEnabled,
  getRoomLights,
  getAvailableLights,
  saveRoomLights,
  setRoomLight,
  startRoomLightEffect,
  stopRoomLightEffect,
  startRoomCleaning,
  stopRoomCleaning,
  startRoomMine,
  stopRoomMine,
  handleMineStateChanged,
  mineAutoStartAllowed,
  startMineOnLitBulbs,
  normaliseRoomLights,
  nextMineStep,
  runThunder,
};
