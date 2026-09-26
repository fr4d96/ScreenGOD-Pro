// Tells a room's consoles when a camera sees someone, for the Electron MAIN
// process. No DOM, never require("electron").
//
// WHY THIS EXISTS
//   A Home Assistant camera's device can carry a presence sensor - a Tapo
//   C212's "Person Detection" binary sensor, found by
//   homeAssistantCameraControls.js's discoverPresence. Staff want the tile to
//   say so when someone walks past. Home Assistant already pushes every
//   state_changed over the one long-lived websocket; this turns the ones that
//   belong to a camera's presence sensor into a message for the consoles of
//   the room that camera is in, and only that room.
//
// PULSES, NOT PRESENCE
//   The sensor does not stay on while someone is in view. A C212 turns it on
//   for about a second per detection and straight back off, and someone who
//   stands still is not detected again. So only the rising edge ("on") is
//   forwarded, as "seen at", and the console holds its badge for a while after
//   the last one; mirroring the sensor would flash the badge for a second.
//   The "off" that follows each pulse carries nothing worth sending.
//
// FINDING THE CAMERA FOR A SENSOR
//   Every binary_sensor in the venue raises a state_changed - door contacts,
//   other cameras - so the sensor-to-camera map is built once and reused for
//   MAP_TTL_MS, never rebuilt on a miss: a miss is the common case, not a
//   sign the map is stale. A camera added in settings is picked up at the
//   next rebuild, within MAP_TTL_MS.
//
// WHAT REACHES THE RENDERER
//   A camera id, "person" or "motion", and how long ago - never an entity id,
//   the same rule the settings panel follows. The age is worked out here
//   rather than sent as a timestamp, so a console whose clock disagrees with
//   the server's still holds the badge for the right length of time.
//
// DEPENDENCIES ARE INJECTED
//   `listCameras()` yields every { room, camera }; `presenceSensor(haEntityId)`
//   is CameraControlsDirectory#presenceSensor; `push(room, payload)` is
//   displayHub.toControl bound to a channel. All of them, and the clock, are
//   fakes in cameraPresence.test.js.

const MAP_TTL_MS = 60 * 1000;

// How far back a console that opens now is told about. Longer than any
// console's badge hold, so a console never misses a sighting it would still
// be showing; the console's own hold decides what is actually drawn.
const SNAPSHOT_WINDOW_MS = 60 * 1000;

class CameraPresence {
  constructor({ listCameras, presenceSensor, push, now = Date.now, mapTtlMs = MAP_TTL_MS } = {}) {
    this.listCameras = listCameras;
    this.presenceSensor = presenceSensor;
    this.push = push;
    this.now = now;
    this.mapTtlMs = mapTtlMs;

    this.sensorMap = null; // { at, targets: Map<entityId, [{ room, cameraId, kind }]> }
    this.building = null; // the in-flight rebuild, shared by concurrent callers
    this.lastSeen = new Map(); // `${roomId}\n${cameraId}` -> { room, cameraId, kind, at }
  }

  // Home Assistant's state_changed `data`. Resolves once handled; never
  // rejects, because it runs off an event listener with nobody to catch it.
  async handleStateChanged(data) {
    try {
      const entityId = data && data.entity_id;
      if (typeof entityId !== "string" || !entityId.startsWith("binary_sensor.")) return;
      if (!data.new_state || data.new_state.state !== "on") return;
      if (data.old_state && data.old_state.state === "on") return;

      const targets = (await this.targetsFor(entityId)) || [];
      const at = this.now();
      for (const target of targets) {
        this.lastSeen.set(seenKey(target.room, target.cameraId), { ...target, at });
        this.push(target.room, { cameraId: target.cameraId, kind: target.kind, ageMs: 0 });
      }
    } catch (error) {
      console.error("[CameraPresence] Could not handle a sensor change:", error && error.message);
    }
  }

  // What a console that has just opened should show: this room's sightings
  // within SNAPSHOT_WINDOW_MS, each with its age.
  snapshot(room) {
    const roomId = room && room.id;
    const now = this.now();
    const seen = [];
    for (const entry of this.lastSeen.values()) {
      if (entry.room.id !== roomId) continue;
      const ageMs = now - entry.at;
      if (ageMs <= SNAPSHOT_WINDOW_MS) seen.push({ cameraId: entry.cameraId, kind: entry.kind, ageMs });
    }
    return seen;
  }

  async targetsFor(entityId) {
    if (!this.sensorMap || this.now() - this.sensorMap.at >= this.mapTtlMs) {
      if (!this.building) {
        this.building = this.buildMap().finally(() => {
          this.building = null;
        });
      }
      await this.building;
    }
    return this.sensorMap ? this.sensorMap.targets.get(entityId) : null;
  }

  // One sensor can serve two rooms' cameras (the same Home Assistant camera
  // added to both), so each entity maps to a list. A camera whose lookup
  // fails is left out of this map rather than failing the whole rebuild.
  async buildMap() {
    const targets = new Map();
    let anyFailed = false;
    for (const { room, camera } of this.listCameras() || []) {
      if (!camera || !camera.enabled || camera.source !== "homeassistant" || !camera.haEntityId) continue;
      let sensor = null;
      try {
        sensor = await this.presenceSensor(camera.haEntityId);
      } catch {
        anyFailed = true;
      }
      if (!sensor) continue;
      if (!targets.has(sensor.entityId)) targets.set(sensor.entityId, []);
      targets.get(sensor.entityId).push({ room, cameraId: camera.id, kind: sensor.kind });
    }
    // A lookup that threw (Home Assistant mid-reconnect) leaves this map
    // incomplete; kept, it would hide that camera's sightings for a whole
    // MAP_TTL_MS after the link came back. Marked stale instead, so the next
    // sensor change rebuilds - cheap, since the registries behind it are
    // cached by the directory.
    this.sensorMap = { at: anyFailed ? -Infinity : this.now(), targets };
  }
}

function seenKey(room, cameraId) {
  return `${room && room.id}\n${cameraId}`;
}

module.exports = { CameraPresence, MAP_TTL_MS, SNAPSHOT_WINDOW_MS };
