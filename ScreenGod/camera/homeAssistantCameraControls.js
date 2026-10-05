// Works out what a Home Assistant DEVICE lets a camera settings panel show,
// for the Electron MAIN process. No DOM, never require("electron"), no
// network calls of its own.
//
// WHY THIS EXISTS
//   A camera record only knows one thing about Home Assistant: its
//   camera.* entity id. Everything a settings panel might want to draw -
//   a motion-detection switch, a speaker volume slider, a privacy toggle,
//   pan/tilt buttons - lives on OTHER entities that merely happen to share
//   the same Home Assistant DEVICE as that camera entity. Which of those
//   entities exist, and what they are called, differs by camera brand and
//   by which Home Assistant integration produced them: a Tapo device might
//   expose "switch.tapo_c212_motion_detection", a Foscam integration might
//   expose "switch.foscam_motion_detect", and a third brand might not
//   expose motion detection as a switch at all. Hardcoding any one brand's
//   entity ids would make the panel wrong for every other brand, so this
//   module DISCOVERS controls by pattern-matching entity ids and names
//   against what each control is typically called, never by assuming a
//   fixed entity id.
//
// WHY PLAIN DATA IN, PLAIN DATA OUT
//   Home Assistant's entity registry, device registry and states are each
//   fetched by the caller (a HomeAssistantClient websocket round trip) and
//   handed in as arrays. This function does no fetching itself, so it is
//   pure, synchronous in all but name, and trivially unit-testable with
//   fixtures - see homeAssistantCameraControls.test.js. It is declared
//   async only so a caller can `await` it uniformly alongside other
//   Home-Assistant-backed calls without caring which ones actually do I/O.
//
// MATCHING, NOT MEMORIZING
//   Each recognised control is a (domain, regex) pair tested against BOTH
//   the entity id's suffix (the part after "domain.") and its registry
//   names, so a user renaming an entity in Home Assistant does not silently
//   break the panel. Rules are tried in a fixed priority order - a number
//   entity is preferred over a switch for the same control (it gets a
//   volume slider instead of a plain on/off), and the first entity to match
//   a still-unclaimed key wins; anything left over that matches nothing is
//   ignored rather than guessed at.
//
// PAN/TILT IS FOUND THE SAME WAY
//   button.* entities on the same device are matched against up/down/left/
//   right by TOKEN, not substring - "group_up" must not be read as an "up"
//   button just because the letters appear in it - and all four directions
//   must be present or the camera is treated as having no PTZ at all,
//   since a panel with only some of the four arrows is worse than none.

const { cleanPresetName } = require("./foscamPtz.js");

const UNAVAILABLE_STATES = new Set(["unavailable", "unknown"]);

// The option a detection select uses for "not detecting".
const OFF_OPTION = "off";

// A real mute switch beside a microphone volume (Tapo's
// "Microphone - Mute"). Preferred over setting the volume to 0, because
// muting through it leaves the level where staff set it, ready for unmute.
const MICROPHONE_MUTE = /microphone.*mute|mute.*microphone|(^|[_ ])mic([_ ]).*mute/i;

// Priority order matters: within a key, an earlier rule wins over a later
// one (see the number-before-switch speaker/microphone pair below), and a
// key already claimed by an earlier rule is never reconsidered by a later
// one.
// Detection controls come in two shapes. Some integrations give a plain
// on/off switch. Tapo (tapo_control) gives a select whose options are the
// sensitivity levels plus "off" - ["high","normal","low","off"] on a C212 -
// so "on" there is not one state but three. Both shapes are listed; the
// panel draws the select one as a switch with a level picker beside it.
const RULES = [
  { key: "motion", domain: "switch", regex: /motion.*detect|detect.*motion/i, label: "Motion detection", kind: "toggle" },
  { key: "motion", domain: "select", regex: /motion.*detect|detect.*motion/i, label: "Motion detection", kind: "toggle+select" },
  { key: "person", domain: "switch", regex: /person/i, label: "Person detection", kind: "toggle" },
  { key: "person", domain: "select", regex: /person/i, label: "Person detection", kind: "toggle+select" },
  { key: "pet", domain: "switch", regex: /(^|[_ ])pet([_ ]|$)/i, label: "Pet detection", kind: "toggle" },
  { key: "pet", domain: "select", regex: /(^|[_ ])pet([_ ]|$)/i, label: "Pet detection", kind: "toggle+select" },
  { key: "babyCry", domain: "switch", regex: /baby|cry/i, label: "Baby cry detection", kind: "toggle" },
  { key: "babyCry", domain: "select", regex: /baby|cry/i, label: "Baby cry detection", kind: "toggle+select" },
  { key: "tamper", domain: "select", regex: /tamper/i, label: "Tamper detection", kind: "toggle+select" },
  { key: "speaker", domain: "number", regex: /speaker/i, label: "Speaker", kind: "toggle+slider" },
  { key: "microphone", domain: "number", regex: /microphone|(^|[_ ])mic([_ ]|$)/i, label: "Microphone", kind: "toggle+slider" },
  { key: "speaker", domain: "switch", regex: /speaker/i, label: "Speaker", kind: "toggle" },
  { key: "microphone", domain: "switch", regex: /microphone|(^|[_ ])mic([_ ]|$)/i, label: "Microphone", kind: "toggle" },
  { key: "privacy", domain: "switch", regex: /privacy/i, label: "Privacy mode", kind: "toggle" },
  { key: "led", domain: "switch", regex: /led|indicator/i, label: "Status LED", kind: "toggle" },
  { key: "siren", domain: "switch", regex: /siren|alarm/i, label: "Siren", kind: "toggle" },
  { key: "siren", domain: "siren", regex: /siren|alarm/i, label: "Siren", kind: "toggle" },
  { key: "autoTrack", domain: "switch", regex: /track/i, label: "Auto track", kind: "toggle" },
  { key: "nightVision", domain: "select", regex: /night.*vision|day.*night/i, label: "Night vision", kind: "select" },
  { key: "sensitivity", domain: "select", regex: /sensitiv/i, label: "Motion sensitivity", kind: "select" },
];

const PTZ_DIRECTIONS = ["up", "down", "left", "right"];

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function domainOf(entityId) {
  const dot = entityId.indexOf(".");
  return dot === -1 ? "" : entityId.slice(0, dot);
}

function suffixOf(entityId) {
  const dot = entityId.indexOf(".");
  return dot === -1 ? entityId : entityId.slice(dot + 1);
}

// Text a rule's regex is allowed to match against: the entity id's own
// suffix plus whatever the registry calls it, so a rename never breaks
// discovery.
function matchTexts(entity) {
  return [suffixOf(entity.entity_id || ""), entity.original_name || "", entity.name || ""];
}

function ruleMatches(rule, entity) {
  if (domainOf(entity.entity_id || "") !== rule.domain) return false;
  return matchTexts(entity).some((text) => rule.regex.test(text));
}

// button.* ids/names are tokenized (split on anything that is not a letter
// or digit) rather than substring-matched, because a direction word is only
// meaningful as a whole word - "group_up" contains the letters "up" but is
// not an up button, and only a token match rules that out reliably.
function tokensOf(text) {
  return String(text || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function entityHasToken(entity, token) {
  return matchTexts(entity).some((text) => tokensOf(text).includes(token));
}

function lookupState(states, entityId) {
  return asArray(states).find((s) => s && s.entity_id === entityId) || null;
}

function isUnavailable(stateRecord) {
  if (!stateRecord) return true;
  const raw = stateRecord.state;
  return raw == null || UNAVAILABLE_STATES.has(raw);
}

// Of several entities that match the same control, the ones that are still
// alive - or all of them, when none are or no states were given.
//
// One device can carry TWO entities per control: tapo_control renamed its
// entity ids at some point (button.jp1_move_up became
// button.tapo_camera_jp_1_tapo_move_up), and Home Assistant keeps the old
// registry entry, same device and all, restored as "unavailable" forever.
// Every name-based tie-break then favours the dead one - it has the shorter
// id - so liveness has to be decided first.
//
// "Dead" is stricter than isUnavailable: only "unavailable", or no state at
// all. A button that has never been pressed reads "unknown" and is perfectly
// alive - it is the live move buttons that read "unknown" on a C212.
function preferLive(matches, states) {
  if (!asArray(states).length) return matches;
  const live = matches.filter((e) => {
    const record = lookupState(states, e.entity_id);
    return record && record.state != null && record.state !== "unavailable";
  });
  return live.length ? live : matches;
}

function buildControl(rule, entity, states) {
  const stateRecord = lookupState(states, entity.entity_id);
  const attributes = (stateRecord && stateRecord.attributes) || {};
  const unavailable = isUnavailable(stateRecord);
  const raw = stateRecord ? stateRecord.state : undefined;

  const control = {
    key: rule.key,
    label: rule.label,
    kind: rule.kind,
    entityId: entity.entity_id,
    domain: rule.domain,
    state: null,
    unavailable,
  };

  if (unavailable) return control;

  if (rule.kind === "toggle") {
    control.state = raw === "on";
  } else if (rule.kind === "toggle+slider" || rule.kind === "slider") {
    const numeric = Number(raw);
    control.state = Number.isFinite(numeric) ? numeric : null;
    control.min = typeof attributes.min === "number" ? attributes.min : 0;
    control.max = typeof attributes.max === "number" ? attributes.max : 100;
    control.step = typeof attributes.step === "number" ? attributes.step : 1;
  } else if (rule.kind === "select") {
    control.state = typeof raw === "string" ? raw : null;
    control.options = Array.isArray(attributes.options) ? attributes.options : [];
  } else if (rule.kind === "toggle+select") {
    control.state = typeof raw === "string" ? raw : null;
    control.options = Array.isArray(attributes.options) ? attributes.options : [];
    // Only known while it is on - Home Assistant does not remember the
    // level a select was at before someone chose "off". The panel falls
    // back to "normal" for that case.
    if (control.state && control.state !== OFF_OPTION) control.level = control.state;
  } else {
    control.state = raw == null ? null : raw;
  }

  return control;
}

// Of the entities that match a rule, the live ones (preferLive) first, and
// of those the one with the SHORTEST id suffix.
// Registry order is not something Home Assistant promises, and a C212 has
// both switch.jp1_privacy and switch.jp1_privacy_zones: the bare name is
// the control itself, the longer one a sub-feature of it. Shortest-first
// picks the bare one whichever order the registry lists them in.
function bestMatch(rule, entities, states) {
  const matches = preferLive(entities.filter((e) => ruleMatches(rule, e)), states);
  if (!matches.length) return null;
  return matches.reduce((best, e) =>
    suffixOf(e.entity_id || "").length < suffixOf(best.entity_id || "").length ? e : best
  );
}

// Folds a microphone mute switch into the microphone volume control, so the
// panel shows ONE microphone row: its switch drives the mute, its slider
// the level. While muted, `state` reads 0 (the row shows off) and `level`
// carries the untouched volume so the slider still shows it.
function attachMicrophoneMute(controls, entities, states) {
  const microphone = controls.find((c) => c.key === "microphone" && c.domain === "number");
  if (!microphone) return;
  const [mute] = preferLive(
    entities.filter(
      (e) => domainOf(e.entity_id || "") === "switch" && matchTexts(e).some((t) => MICROPHONE_MUTE.test(t))
    ),
    states
  );
  if (!mute) return;

  microphone.muteEntityId = mute.entity_id;
  const muteState = lookupState(states, mute.entity_id);
  if (microphone.unavailable || isUnavailable(muteState)) return;
  if (muteState.state === "on") {
    microphone.level = microphone.state;
    microphone.state = 0;
  }
}

// The binary sensor that says someone is in front of this camera, for the
// tile's presence badge. A person sensor is preferred over a plain motion
// one - a C212 has both (tapo_control's "Person Detection" beside "Cell
// Motion Detection" and "Motion Alarm"), and staff asked to be told about
// people, not about a curtain moving. A camera with only motion sensors
// still gets a badge, marked as motion so it does not claim to know more.
const PERSON_SENSOR = /person|people|human/i;
const MOTION_SENSOR = /motion/i;

function discoverPresence(deviceEntities, states) {
  const sensors = deviceEntities.filter((e) => domainOf(e.entity_id || "") === "binary_sensor");
  const [person] = preferLive(
    sensors.filter((e) => matchTexts(e).some((t) => PERSON_SENSOR.test(t))),
    states
  );
  if (person) return { entityId: person.entity_id, kind: "person" };
  const [motion] = preferLive(
    sensors.filter((e) => {
      const deviceClass = (lookupState(states, e.entity_id) || { attributes: {} }).attributes?.device_class;
      return deviceClass === "motion" || matchTexts(e).some((t) => MOTION_SENSOR.test(t));
    }),
    states
  );
  return motion ? { entityId: motion.entity_id, kind: "motion" } : null;
}

// Finds this device's four directional button entities - live ones first
// (preferLive), then registry order - requiring every direction to be
// present: a panel missing an arrow is worse than one with no pan/tilt at all.
function discoverPtz(deviceEntities, states) {
  const buttons = {};
  for (const direction of PTZ_DIRECTIONS) {
    const [entity] = preferLive(
      deviceEntities.filter((e) => domainOf(e.entity_id || "") === "button" && entityHasToken(e, direction)),
      states
    );
    if (entity) buttons[direction] = entity.entity_id;
  }
  if (PTZ_DIRECTIONS.every((direction) => buttons[direction])) {
    return { kind: "buttons", buttons };
  }
  return null;
}

// The camera's saved positions. tapo_control lists them as the options of a
// select ("Move to Preset" - select.jp_1_move_to_preset), and choosing an
// option is what moves the camera, so the list and "go to" are one entity.
// Saving and deleting are services aimed at the CAMERA entity instead
// (tapo_control.save_preset / delete_preset), and only that integration has
// them - so they are offered only when the camera entity is tapo_control's.
//
// The select normally reads "unknown": nothing has been chosen since Home
// Assistant started. Only "unavailable" (or no state at all) means the device
// is gone - the JP 1 C212's old registry entries, left behind by the same
// rename preferLive works around, read exactly that, with no options.
const PRESET_SELECT = /move.*preset|(^|[_ ])presets?$/i;
const SAVES_PRESETS = new Set(["tapo_control"]);

function discoverPresets(cameraEntity, deviceEntities, states) {
  const [entity] = preferLive(
    deviceEntities.filter(
      (e) => domainOf(e.entity_id || "") === "select" && matchTexts(e).some((t) => PRESET_SELECT.test(t))
    ),
    states
  );
  if (!entity) return null;

  const record = lookupState(states, entity.entity_id);
  const unavailable = !record || record.state == null || record.state === "unavailable";
  const options = !unavailable && Array.isArray(record.attributes && record.attributes.options)
    ? record.attributes.options.filter((o) => typeof o === "string" && o)
    : [];
  const canSave = SAVES_PRESETS.has(cameraEntity.platform);

  return {
    entityId: entity.entity_id,
    cameraEntityId: cameraEntity.entity_id,
    names: options,
    unavailable,
    canSave,
    canDelete: canSave,
  };
}

async function discoverCameraControls({ entityRegistry, deviceRegistry, states, entityId } = {}) {
  const empty = { ok: false, error: "", deviceId: null, deviceName: null, controls: [], ptz: null, presence: null, presets: null };

  if (typeof entityId !== "string" || !entityId) {
    return { ...empty, error: "No camera entity id was given." };
  }

  const entities = asArray(entityRegistry);
  const devices = asArray(deviceRegistry);

  const cameraEntity = entities.find((e) => e && e.entity_id === entityId);
  if (!cameraEntity) {
    return { ...empty, error: `${entityId} is not a known Home Assistant entity.` };
  }

  const deviceId = cameraEntity.device_id || null;
  if (!deviceId) {
    return { ...empty, error: `${entityId} has no Home Assistant device to discover controls from.` };
  }

  const device = devices.find((d) => d && d.id === deviceId) || null;
  const deviceName = device ? device.name_by_user || device.name || device.model || null : null;

  const deviceEntities = entities.filter((e) => e && e.device_id === deviceId && !e.disabled_by);

  const controls = [];
  const claimedKeys = new Set();
  for (const rule of RULES) {
    if (claimedKeys.has(rule.key)) continue;
    const entity = bestMatch(rule, deviceEntities, states);
    if (!entity) continue;
    claimedKeys.add(rule.key);
    controls.push(buildControl(rule, entity, states));
  }

  attachMicrophoneMute(controls, deviceEntities, states);

  const ptz = discoverPtz(deviceEntities, states);
  const presence = discoverPresence(deviceEntities, states);
  const presets = discoverPresets(cameraEntity, deviceEntities, states);

  return { ok: true, deviceId, deviceName, controls, ptz, presence, presets };
}

// Turns one Presets panel action into the Home Assistant service call that
// does it. Pure, and like planControlCall the descriptor must come from a
// fresh discovery on the server: the renderer names an action and a preset,
// never an entity.
//
// "goto" and "delete" only accept a name the camera already lists, so the
// only free text that ever reaches Home Assistant is a NEW preset's name, and
// that goes through the same rule a Foscam preset name does.
function planPresetCall(presets, action, name) {
  if (!presets) return { ok: false, error: "This camera has no presets in Home Assistant." };
  if (presets.unavailable) return { ok: false, error: "Home Assistant says this camera's presets are unavailable right now." };

  const names = Array.isArray(presets.names) ? presets.names : [];

  switch (action) {
    case "goto":
      if (typeof name !== "string" || !names.includes(name)) {
        return { ok: false, error: "This camera has no preset by that name." };
      }
      return { ok: true, calls: [{ domain: "select", service: "select_option", data: { entity_id: presets.entityId, option: name } }] };

    case "save": {
      if (!presets.canSave) return { ok: false, error: "This camera cannot save presets from ScreenGOD." };
      const clean = cleanPresetName(name);
      if (clean === null) {
        return { ok: false, error: "A preset name is up to 32 letters, numbers, spaces, dashes or underscores." };
      }
      if (names.includes(clean)) return { ok: false, error: `There is already a preset called "${clean}".` };
      return {
        ok: true,
        name: clean,
        calls: [{ domain: "tapo_control", service: "save_preset", data: { entity_id: presets.cameraEntityId, name: clean } }],
      };
    }

    case "delete":
      if (!presets.canDelete) return { ok: false, error: "This camera cannot delete presets from ScreenGOD." };
      if (typeof name !== "string" || !names.includes(name)) {
        return { ok: false, error: "This camera has no preset by that name." };
      }
      return {
        ok: true,
        calls: [{ domain: "tapo_control", service: "delete_preset", data: { entity_id: presets.cameraEntityId, preset: name } }],
      };

    default:
      return { ok: false, error: "Unknown preset action." };
  }
}

// Turns one panel change - a control descriptor this module produced, and
// the value the panel sent for it - into the Home Assistant service calls
// that make it so, in order. Pure: the caller runs the calls.
//
// The descriptor MUST come from a fresh discoverCameraControls() on the
// server, looked up by `key`, never from the renderer. That is what keeps a
// console page from steering ScreenGod into calling an arbitrary entity: the
// renderer names a control, it never names an entity id.
//
// Returns { ok: true, calls: [{ domain, service, data }] } or
// { ok: false, error }.
function planControlCall(control, value) {
  if (!control || typeof control !== "object") return { ok: false, error: "Unknown camera setting." };
  if (control.unavailable) return { ok: false, error: `${control.label} is unavailable right now.` };
  const entity_id = control.entityId;

  switch (control.kind) {
    case "toggle": {
      if (typeof value !== "boolean") return { ok: false, error: `${control.label} needs on or off.` };
      const domain = control.domain === "siren" ? "siren" : "switch";
      return { ok: true, calls: [{ domain, service: value ? "turn_on" : "turn_off", data: { entity_id } }] };
    }

    case "button":
      return { ok: true, calls: [{ domain: "button", service: "press", data: { entity_id } }] };

    case "select":
    case "toggle+select": {
      const options = Array.isArray(control.options) ? control.options : [];
      if (typeof value !== "string" || !options.includes(value)) {
        return { ok: false, error: `${control.label} has no "${value}" setting.` };
      }
      return { ok: true, calls: [{ domain: "select", service: "select_option", data: { entity_id, option: value } }] };
    }

    case "slider":
    case "toggle+slider": {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        return { ok: false, error: `${control.label} needs a number.` };
      }
      const level = snapToRange(value, control);
      // Off on a muteable microphone is the mute switch, leaving the volume
      // alone; on is unmute, then the level. Without a mute switch (a
      // speaker), off is simply volume 0.
      if (control.kind === "toggle+slider" && control.muteEntityId) {
        // The raw value, not `level`: an entity whose min is above 0 would
        // clamp an "off" of 0 up to that min and never mute.
        if (value <= 0) {
          return { ok: true, calls: [{ domain: "switch", service: "turn_on", data: { entity_id: control.muteEntityId } }] };
        }
        return {
          ok: true,
          calls: [
            { domain: "switch", service: "turn_off", data: { entity_id: control.muteEntityId } },
            { domain: "number", service: "set_value", data: { entity_id, value: level } },
          ],
        };
      }
      return { ok: true, calls: [{ domain: "number", service: "set_value", data: { entity_id, value: level } }] };
    }

    default:
      return { ok: false, error: `${control.label || "That setting"} cannot be changed from here.` };
  }
}

// Clamps to the entity's own min/max and snaps to its step, so a stale or
// hand-crafted panel value can never ask Home Assistant for a level the
// entity would reject.
function snapToRange(value, control) {
  const min = typeof control.min === "number" ? control.min : 0;
  const max = typeof control.max === "number" ? control.max : 100;
  const step = typeof control.step === "number" && control.step > 0 ? control.step : 1;
  const clamped = Math.min(max, Math.max(min, value));
  const snapped = min + Math.round((clamped - min) / step) * step;
  return Math.min(max, snapped);
}

// How long the entity and device registries are trusted before a re-fetch.
// They change only when someone edits Home Assistant, but PTZ asks for a
// camera's buttons on EVERY pad press, and two registry round trips per
// press would put a visible lag between the press and the camera moving.
const REGISTRY_TTL_MS = 60 * 1000;

// The one place the process asks Home Assistant what a camera's device
// offers. Registries are cached (REGISTRY_TTL_MS). The settings panel always
// reads fresh states, so it shows what the camera is doing now, not a minute
// ago; the PTZ and presence lookups read a states snapshot cached on the same
// ttl instead, because they only need to know which of two duplicate
// entities is alive (see preferLive), and a pad press must not wait on a
// get_states round trip to learn that.
// `getClient` returns the long-lived HomeAssistantClient or null, injected
// like homeAssistantPtz.js's callService so tests never open a connection.
class CameraControlsDirectory {
  constructor({ getClient, now = Date.now, ttlMs = REGISTRY_TTL_MS } = {}) {
    this.getClient = getClient;
    this.now = now;
    this.ttlMs = ttlMs;
    this.registries = null; // { at, entities, devices }
    this.statesSnapshot = null; // { at, states }
  }

  client() {
    const client = typeof this.getClient === "function" ? this.getClient() : null;
    if (!client) throw new Error("Home Assistant is not connected.");
    return client;
  }

  async loadRegistries() {
    if (this.registries && this.now() - this.registries.at < this.ttlMs) return this.registries;
    const client = this.client();
    const [entities, devices] = await Promise.all([client.getEntityRegistry(), client.getDeviceRegistry()]);
    this.registries = { at: this.now(), entities, devices };
    return this.registries;
  }

  // Cached states for preferLive. A failed fetch yields [] - preferLive then
  // keeps every match, which is exactly how discovery behaved before it
  // looked at liveness at all - and is not cached, so the next call retries.
  async cachedStates() {
    if (this.statesSnapshot && this.now() - this.statesSnapshot.at < this.ttlMs) return this.statesSnapshot.states;
    try {
      const states = await this.client().getStates();
      this.statesSnapshot = { at: this.now(), states };
      return states;
    } catch {
      return [];
    }
  }

  // Full discovery with live states: what the settings panel draws, and
  // what a setting change is checked against.
  async discover(entityId) {
    try {
      const { entities, devices } = await this.loadRegistries();
      const states = await this.client().getStates();
      this.statesSnapshot = { at: this.now(), states };
      return discoverCameraControls({ entityRegistry: entities, deviceRegistry: devices, states, entityId });
    } catch (error) {
      return { ok: false, error: (error && error.message) || "Could not reach Home Assistant.", controls: [], ptz: null };
    }
  }

  // Just the move buttons, from the cached registries and states snapshot, so
  // a pad press costs no round trip once the cache is warm. Shaped for
  // HomeAssistantPtz's resolveButtons.
  async ptzButtons(entityId) {
    const { entities, devices } = await this.loadRegistries();
    const states = await this.cachedStates();
    const result = await discoverCameraControls({ entityRegistry: entities, deviceRegistry: devices, states, entityId });
    return result.ok && result.ptz && result.ptz.kind === "buttons" ? result.ptz.buttons : null;
  }

  // This camera's presence sensor ({ entityId, kind } or null), from the
  // cached registries and states snapshot - the same shortcut ptzButtons
  // takes.
  async presenceSensor(entityId) {
    const { entities, devices } = await this.loadRegistries();
    const states = await this.cachedStates();
    const result = await discoverCameraControls({ entityRegistry: entities, deviceRegistry: devices, states, entityId });
    return result.ok ? result.presence : null;
  }
}

module.exports = { discoverCameraControls, planControlCall, planPresetCall, CameraControlsDirectory, REGISTRY_TTL_MS };
