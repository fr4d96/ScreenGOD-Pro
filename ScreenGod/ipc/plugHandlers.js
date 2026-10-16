// Home Assistant smart plugs, scoped per room: the Special Effects page's
// on/off buttons (control_section/soundEffects.js). A plug powers a mechanism
// in the room (e.g. JP's dropping prop), so switching it off is what sets the
// mechanism off.
//
// Kept apart from lights.json on purpose: Cleaning/Reset, Mine lights and
// the Special effects switch walk every saved light and send it light.*
// commands, and a plug must never be caught up in that.
//
// As in ipc/lightHandlers.js, the saved list is the allow-list: setRoomPlug
// only ever switches an entity the room's own plugs.json names.

// Integrations whose switches are settings on something else, never a plug:
// camera options (flip, siren, privacy...) and Home Assistant's own add-ons -
// switch.tailscale among them, which is how this Mac reaches HA at all.
const NOT_PLUG_PLATFORMS = new Set(["foscam", "tapo_control", "hassio", "hacs"]);

function sanitisePlug(entry) {
  if (!entry || typeof entry !== "object") {
    throw new Error("Each plug must be an object.");
  }
  const entityId = entry.entityId;
  if (typeof entityId !== "string" || !entityId.startsWith("switch.") || /\s/.test(entityId)) {
    throw new Error(`Invalid plug entity id: ${JSON.stringify(entityId)}`);
  }
  const label = typeof entry.label === "string" ? entry.label.trim() : "";
  return { entityId, label };
}

function saveRoomPlugs(room, plugs) {
  if (!Array.isArray(plugs)) {
    throw new Error("Plugs must be an array.");
  }
  const seen = new Set();
  const cleaned = [];
  for (const raw of plugs) {
    const plug = sanitisePlug(raw);
    if (seen.has(plug.entityId)) continue;
    seen.add(plug.entityId);
    cleaned.push(plug);
  }
  room.savePlugs(cleaned);
  return cleaned;
}

async function getRoomPlugs(haClient, room) {
  const saved = room.loadPlugs();
  const connected = Boolean(haClient && haClient.isAuthenticated);

  let byId = new Map();
  if (connected && saved.length > 0) {
    try {
      const states = await haClient.getStates();
      byId = new Map(states.map((state) => [state.entity_id, state]));
    } catch (error) {
      console.error(`[room:${room.id}] Could not read HA states for plugs:`, error.message);
    }
  }

  const plugs = saved.map((entry) => {
    const haState = byId.get(entry.entityId);
    const name = (haState && haState.attributes && haState.attributes.friendly_name) || entry.entityId;
    return {
      entityId: entry.entityId,
      label: entry.label || name,
      name,
      state: connected && haState ? haState.state : "unknown",
    };
  });
  return { connected, plugs };
}

// The admin's choice list. get_states alone cannot tell a plug from the ~200
// camera setting switches, so the entity registry decides: a plug is a
// switch with no entity category (config/diagnostic switches are settings)
// from an integration that is not a camera's or HA's own.
async function getAvailablePlugs(haClient) {
  if (!haClient || !haClient.isAuthenticated) return [];
  try {
    const [states, registry] = await Promise.all([
      haClient.getStates(),
      typeof haClient.getEntityRegistry === "function" ? haClient.getEntityRegistry() : [],
    ]);
    const entries = new Map((registry || []).map((entry) => [entry.entity_id, entry]));
    return states
      .filter((state) => state.entity_id.split(".")[0] === "switch")
      .filter((state) => {
        const entry = entries.get(state.entity_id);
        if (!entry) return true;
        return !entry.entity_category && !NOT_PLUG_PLATFORMS.has(entry.platform);
      })
      .map((state) => ({
        entityId: state.entity_id,
        name: (state.attributes && state.attributes.friendly_name) || state.entity_id,
        state: state.state,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (error) {
    console.error("Error getting available plugs:", error);
    return [];
  }
}

async function setRoomPlug(haClient, room, entityId, wanted) {
  const id = typeof entityId === "string" ? entityId : "";
  const configured = id.startsWith("switch.") && room.loadPlugs().some((entry) => entry.entityId === id);
  if (!configured) {
    throw new Error("That plug is not configured for this room.");
  }
  // Strict on purpose: an unrecognised command is refused, not read as "off" -
  // off is the one that sets a mechanism off.
  if (wanted !== "on" && wanted !== "off") {
    throw new Error("A plug command must be on or off.");
  }
  if (!haClient || !haClient.isAuthenticated) {
    throw new Error("Home Assistant is not connected.");
  }
  await haClient.callService("switch", wanted === "on" ? "turn_on" : "turn_off", { entity_id: id });
  return { success: true };
}

module.exports = {
  sanitisePlug,
  saveRoomPlugs,
  getRoomPlugs,
  getAvailablePlugs,
  setRoomPlug,
  NOT_PLUG_PLATFORMS,
};
