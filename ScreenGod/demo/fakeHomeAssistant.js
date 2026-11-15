// An in-memory stand-in for automation/homeAssistantClient.js.
//
// main.js constructs this INSTEAD of HomeAssistantClient when demo mode is on
// (see the haClient line in app.whenReady), so no Home Assistant host, token
// or socket exists at all. It answers the same calls the handlers make
// (getStates, callService, the registries, events) from a small table of
// pretend lights and plugs, so the light, effect and plug buttons work and
// show the result.
//
// Every service call succeeds and is logged. Like the real thing, an effect
// the bulb does not list is refused.

const EventEmitter = require("events");

const { LIGHTS, PLUGS } = require("./demoCatalog.js");

const LOG_LIMIT = 200;

function initialStates(lights = LIGHTS, plugs = PLUGS) {
  const now = new Date().toISOString();
  const states = [];
  for (const light of lights) {
    states.push({
      entity_id: light.entityId,
      state: "on",
      attributes: {
        friendly_name: `${light.label} (demo)`,
        supported_color_modes: ["rgb", "color_temp"],
        color_mode: "rgb",
        brightness: 200,
        rgb_color: [255, 214, 153],
        hs_color: [36, 40],
        color_temp_kelvin: 2700,
        min_color_temp_kelvin: 2200,
        max_color_temp_kelvin: 6500,
        effect_list: light.effects,
        effect: "Off",
      },
      last_changed: now,
      last_updated: now,
    });
  }
  for (const plug of plugs) {
    states.push({
      entity_id: plug.entityId,
      state: "off",
      attributes: { friendly_name: `${plug.label} (demo)` },
      last_changed: now,
      last_updated: now,
    });
  }
  return states;
}

class FakeHomeAssistantClient extends EventEmitter {
  constructor({ lights, plugs, log = console.log } = {}) {
    super();
    this.config = { host: "demo", port: 0, ssl: false };
    this.states = new Map(initialStates(lights, plugs).map((state) => [state.entity_id, state]));
    this.authenticated = false;
    this.calls = [];
    this.log = log;
    this.isFake = true;
  }

  get isAuthenticated() {
    return this.authenticated;
  }

  setMainWindow() {}

  // "Connects" on the next tick, so listeners attached after construction
  // (main.js adds its own right after) still see the "authenticated" event.
  connect() {
    return new Promise((resolve) => {
      setImmediate(() => {
        this.authenticated = true;
        this.emit("authenticated");
        resolve();
      });
    });
  }

  subscribeEvents() {}

  send() {}

  disconnect() {
    this.authenticated = false;
    return Promise.resolve();
  }

  // The Settings tab is locked in demo mode; kept so a stray call is a no-op.
  reconfigure() {
    return Promise.resolve();
  }

  async getStates() {
    return [...this.states.values()].map((state) => JSON.parse(JSON.stringify(state)));
  }

  async getAreas() {
    return [];
  }

  async listRegistry() {
    return [];
  }

  async getEntityRegistry() {
    return [];
  }

  async getDeviceRegistry() {
    return [];
  }

  // Applies a light/switch service call to the pretend entity and announces
  // the change the way Home Assistant does (a state_changed event).
  async callService(domain, service, serviceData = {}) {
    const ids = [].concat(serviceData.entity_id || []);
    this.record({ domain, service, data: serviceData });

    if (domain !== "light" && domain !== "switch") return [];

    for (const entityId of ids) {
      const old = this.states.get(entityId);
      if (!old) throw new Error(`Entity ${entityId} not found`);
      const next = JSON.parse(JSON.stringify(old));

      if (service === "turn_off") {
        next.state = "off";
      } else if (service === "turn_on" || service === "toggle") {
        next.state = service === "toggle" && old.state === "on" ? "off" : "on";
        if (next.state === "on" && domain === "light") this.applyLightData(next, serviceData);
      } else {
        throw new Error(`Service ${domain}.${service} not found`);
      }

      const stamp = new Date().toISOString();
      next.last_updated = stamp;
      if (next.state !== old.state) next.last_changed = stamp;
      this.states.set(entityId, next);
      this.emit("event", {
        event_type: "state_changed",
        data: { entity_id: entityId, old_state: old, new_state: next },
      });
    }
    return [];
  }

  applyLightData(next, data) {
    const attrs = next.attributes;
    if (typeof data.brightness === "number") attrs.brightness = Math.max(1, Math.min(255, Math.round(data.brightness)));
    if (typeof data.brightness_pct === "number") attrs.brightness = Math.max(1, Math.round((data.brightness_pct / 100) * 255));
    if (Array.isArray(data.rgb_color)) {
      attrs.rgb_color = data.rgb_color.slice(0, 3);
      attrs.color_mode = "rgb";
    }
    if (Array.isArray(data.hs_color)) attrs.hs_color = data.hs_color.slice(0, 2);
    if (typeof data.color_temp_kelvin === "number") {
      attrs.color_temp_kelvin = data.color_temp_kelvin;
      attrs.color_mode = "color_temp";
    }
    if (typeof data.effect === "string") {
      const allowed = attrs.effect_list || [];
      if (!allowed.includes(data.effect)) {
        throw new Error(`Effect ${data.effect} is not supported by ${next.entity_id}`);
      }
      attrs.effect = data.effect;
    }
  }

  record(call) {
    this.calls.push({ at: new Date().toISOString(), ...call });
    if (this.calls.length > LOG_LIMIT) this.calls.shift();
    this.log(`[demo-ha] ${call.domain}.${call.service} ${JSON.stringify(call.data)}`);
  }
}

// Stand-in for camera/homeAssistantWebrtc.js. Demo cameras are simulated in
// the browser, so no WebRTC session is ever negotiated.
class FakeHaWebrtcSessions {
  setConfig() {}

  async startSession() {
    throw new Error("Home Assistant cameras are not available in the demo.");
  }

  async sendCandidate() {}

  closeSession() {}

  closeAll() {}

  listSessions() {
    return [];
  }
}

module.exports = { FakeHomeAssistantClient, FakeHaWebrtcSessions, initialStates };
