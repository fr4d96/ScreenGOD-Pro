// Home Assistant light bulbs, scoped per room.
//
// Follows ipc/relayHandlers.js and ipc/haHandlers.js: plain functions that take
// the HA client and room as parameters, so server/localServer.js runs exactly
// this logic for web clients instead of duplicating it.
//
// The allow-list in setRoomLight is a security boundary, not a convenience: the
// console can only ever be pointed at a bulb the room's own config names, never
// at an arbitrary HA entity id a client happens to send.

function clampBrightnessPct(value) {
  return Math.min(100, Math.max(1, Math.round(value)));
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
  return { entityId, label };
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
      name,
    };
  });

  return { connected, lights };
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
  if (wanted === "off") {
    await haClient.callService("light", "turn_off", { entity_id: id });
    return { success: true };
  }

  const serviceData = { entity_id: id };
  if (Number.isFinite(command.brightnessPct)) {
    serviceData.brightness_pct = clampBrightnessPct(command.brightnessPct);
  }
  await haClient.callService("light", "turn_on", serviceData);
  return { success: true };
}

module.exports = {
  getRoomLights,
  getAvailableLights,
  saveRoomLights,
  setRoomLight,
};
