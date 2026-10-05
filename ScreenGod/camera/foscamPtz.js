const http = require("http");

// Foscam camera control over the camera's own CGI API.
//
// WHY A SEPARATE TRANSPORT
//   Everything else in camera/ talks to MediaMTX, which only ever PULLS video
//   from the camera. Moving the camera, or changing how it sees, is a different
//   conversation entirely - an HTTP request straight to the device - so it
//   lives in its own module and MediaMTX is not involved in any way.
//
//   The file is still named for pan/tilt because that is what it started as and
//   what most of it still is; it now also carries the image, night-vision,
//   audio and preset controls that sit beside the pad in the console.
//
// THE API
//   Foscam devices expose CGIProxy.fcgi on their HTTP port (88 by default, and
//   on the single-port models that is the same port RTSP answers on):
//
//     http://<host>:<port>/cgi-bin/CGIProxy.fcgi?cmd=<command>&usr=<u>&pwd=<p>
//
//   The reply is a small XML document whose <result> is 0 on success. Verified
//   against the device on this system: an unauthenticated getDevInfo answers
//   `<CGI_Result><result>-2</result></CGI_Result>`, i.e. the API is live and
//   only wants credentials.
//
// CREDENTIALS
//   The password arrives here as plaintext from ipc/cameraHandlers.js, which
//   decrypts it through the store's single decryption point. It exists only for
//   the life of one request and:
//     * is never logged - buildUrl() is kept away from every console call, and
//       the error paths below deliberately report `error.message` only,
//     * never travels to a renderer,
//     * never leaves this machine's LAN.
//   Putting it in a query string is not a choice: it is the only authentication
//   CGIProxy.fcgi accepts, and it is exactly what the Foscam desktop client
//   this replaces already does over the same plain HTTP.
//
// MOVEMENT IS CONTINUOUS
//   ptzMove* starts the motor and it keeps going until ptzStopRun arrives, so
//   the UI is press-and-hold and every press is paired with a stop. The
//   renderer also runs a safety timer (see control_section/cameras.js) so a
//   lost mouseup cannot leave a camera panning forever.
//
// WHAT A RENDERER MAY SAY
//   A renderer sends an ACTION KEY from the tables below - never a CGI command,
//   and never a query string. Commands that take a value declare that value's
//   shape here and it is coerced and range-checked before it is formatted in.
//   So neither the command nor its arguments are ever renderer-controlled text.
//
// CAPABILITIES ARE ASKED FOR, NOT ASSUMED
//   CAMERA_PLAN.md is explicit that Foscam models differ ("Do not assume every
//   Foscam model is identical"), and these newer controls vary far more between
//   models than ptzMove* does. So every control has a matching READ, and
//   readControlState() runs them to find out what this particular device
//   actually supports. A camera that answers "not supported" (CGI -6/-8) simply
//   arrives at the console with that control disabled, instead of offering a
//   button that silently does nothing.

const LOG_PREFIX = "[Camera]";

const DEFAULT_HTTP_PORT = 88;
const REQUEST_TIMEOUT_MS = 5000;

// The complete set of MOVEMENT commands a renderer may ask for.
const PTZ_COMMANDS = {
  up: "ptzMoveUp",
  down: "ptzMoveDown",
  left: "ptzMoveLeft",
  right: "ptzMoveRight",
  "top-left": "ptzMoveTopLeft",
  "top-right": "ptzMoveTopRight",
  "bottom-left": "ptzMoveBottomLeft",
  "bottom-right": "ptzMoveBottomRight",
  stop: "ptzStopRun",
  reset: "ptzReset",
  // LEGACY. Verified against the venue's cameras (192.168.178.40/41/42) that
  // these are NOT what they answer to: their own web UI drives cruising with
  // ptzStartCruise&mapName=<name> / ptzStopCruise, and never mentions "patrol"
  // at all. The console therefore uses the CONTROL_COMMANDS pair below.
  //
  // Left in place rather than deleted because other Foscam models do use these,
  // and CAMERA_PLAN.md is explicit that the fleet is not homogeneous. Nothing
  // in the console reaches them today.
  "cruise-vertical": "startVerticalPatrol",
  "cruise-horizontal": "startHorizontalPatrol",
  "cruise-stop": "stopPatrol",
};

const PTZ_ACTIONS = Object.keys(PTZ_COMMANDS);

// ---------------------------------------------------------------------------
// Value shapes
//
// Every argument a renderer can influence passes through one of these. They
// return null for anything they do not recognise, and the caller turns that
// into a refusal - there is no "pass it through and hope" path.
// ---------------------------------------------------------------------------

const VALUE_KINDS = {
  // Foscam spells booleans as 0/1 in the query string.
  bool01(value) {
    if (value === true || value === 1 || value === "1" || value === "true") return "1";
    if (value === false || value === 0 || value === "0" || value === "false") return "0";
    return null;
  },

  // 0-100, integer. Anything outside that is a refusal rather than a clamp: a
  // slider that sends 400 is a bug worth surfacing, not one worth hiding.
  //
  // Deliberately not Number.parseInt, which reads "50; reboot" as 50 and
  // discards the rest. Truncating an argument we were asked to reject is how a
  // validator ends up certifying something nobody checked - the whole string
  // has to be a number, or it is not one.
  volume(value) {
    if (typeof value !== "number" && typeof value !== "string") return null;
    const text = String(value).trim();
    if (!/^\d{1,3}$/.test(text)) return null;
    const n = Number(text);
    if (!Number.isInteger(n) || n < 0 || n > 100) return null;
    return String(n);
  },

  // Preset names are echoed back to us by the camera and then sent again, so
  // they have to survive a round trip - but they are also the one field an
  // operator types. Letters, digits, space, dash and underscore only, which is
  // what the Foscam clients themselves accept, and short enough that it cannot
  // be used to smuggle a long query string.
  presetName(value) {
    const text = String(value == null ? "" : value).trim();
    if (!text || text.length > 32) return null;
    if (!/^[A-Za-z0-9 _-]+$/.test(text)) return null;
    return text;
  },
};

// ---------------------------------------------------------------------------
// Control commands (everything that is not a pan/tilt movement)
//
// `fixed` values are ours and never come from a renderer. `value` names the one
// argument a renderer may supply, with the shape it must satisfy. `steps` is
// for controls the camera splits into two commands - night vision On is "put
// the LED in manual mode" followed by "turn it on".
// ---------------------------------------------------------------------------

const CONTROL_COMMANDS = {
  // --- image -------------------------------------------------------------
  mirror: { cmd: "mirrorVideo", value: { name: "isMirror", kind: "bool01" }, capability: "mirrorFlip" },
  flip: { cmd: "flipVideo", value: { name: "isFlip", kind: "bool01" }, capability: "mirrorFlip" },
  wdr: { cmd: "setWdrMode", value: { name: "mode", kind: "bool01" }, capability: "wdr" },

  // --- night vision ------------------------------------------------------
  //
  // mode 0 = the camera decides, 1 = we decide, 2 = the camera's own schedule.
  // "On" and "Off" therefore have to claim manual mode first, or the camera
  // overrides us at the next light change.
  "night-auto": { cmd: "setInfraLedConfig", fixed: { mode: "0" }, capability: "infraLed" },
  "night-on": {
    steps: [{ cmd: "setInfraLedConfig", fixed: { mode: "1" } }, { cmd: "openInfraLed" }],
    capability: "infraLed",
  },
  "night-off": {
    steps: [{ cmd: "setInfraLedConfig", fixed: { mode: "1" } }, { cmd: "closeInfraLed" }],
    capability: "infraLed",
  },
  // The schedule itself is whatever was set in the camera's own app; this only
  // switches the camera into using it.
  "night-schedule": { cmd: "setInfraLedConfig", fixed: { mode: "2" }, capability: "infraLed" },

  // --- audio -------------------------------------------------------------
  "prompt-volume": {
    cmd: "setSpeakerVolume",
    value: { name: "volume", kind: "volume" },
    capability: "promptVolume",
  },

  // --- cruise ------------------------------------------------------------
  //
  // The camera owns the list of cruise patterns ("maps") and is asked for it,
  // exactly as with presets - the names are not ours to invent. Confirmed
  // against the device: cmd=ptzStartCruise&mapName=<name>, cmd=ptzStopCruise.
  //
  // These share their key names with the legacy patrol entries in PTZ_COMMANDS,
  // which is safe: the two tables are reached by different functions
  // (isKnownControl vs isKnownAction) and the console only calls this one.
  "cruise-start": {
    cmd: "ptzStartCruise",
    value: { name: "mapName", kind: "presetName" },
    capability: "cruise",
  },
  "cruise-stop": { cmd: "ptzStopCruise", capability: "cruise" },

  // --- presets -----------------------------------------------------------
  "preset-goto": {
    cmd: "ptzGotoPresetPoint",
    value: { name: "name", kind: "presetName" },
    capability: "presets",
  },
  "preset-add": {
    cmd: "ptzAddPresetPoint",
    value: { name: "name", kind: "presetName" },
    capability: "presets",
  },
  "preset-delete": {
    cmd: "ptzDeletePresetPoint",
    value: { name: "name", kind: "presetName" },
    capability: "presets",
  },
};

const CONTROL_ACTIONS = Object.keys(CONTROL_COMMANDS);

// ---------------------------------------------------------------------------
// Reads
//
// One per capability. These are what tell the console which controls this
// camera actually has, and what they are currently set to - the console never
// guesses a control's position, it asks.
// ---------------------------------------------------------------------------

const CONTROL_READS = {
  mirrorFlip: { cmd: "getMirrorAndFlipSetting", fields: ["isMirror", "isFlip"] },
  wdr: { cmd: "getWdrMode", fields: ["mode"] },
  infraLed: { cmd: "getInfraLedConfig", fields: ["mode"] },
  promptVolume: { cmd: "getSpeakerVolume", fields: ["volume"] },
  presets: { cmd: "getPTZPresetPointList", fields: null }, // point0..pointN
  cruise: { cmd: "getPTZCruiseMapList", fields: null }, // map0..mapN
};

const CAPABILITIES = Object.keys(CONTROL_READS);

// Foscam's two built-in cruise patterns.
//
// Used ONLY when the camera will not list its patterns over CGI. The venue's
// cameras are that case: their own web UI knows the list, but it gets it from
// the browser plugin rather than from a CGI call, so there is nothing for
// getPTZCruiseMapList to answer and the device refuses it. The start and stop
// commands themselves are confirmed - they are what that same UI sends.
//
// Offering these is a fallback, not a claim: if a camera does not have a
// pattern by one of these names it answers with its own error, which the
// console shows on the message line like any other refusal.
const CRUISE_DEFAULT_MAPS = ["Vertical", "Horizontal"];

// Foscam's documented CGI result codes, in the operator's language rather than
// the manual's.
const RESULT_MESSAGES = {
  "-1": "The camera rejected the command as malformed.",
  "-2": "The camera rejected the username or password. Re-enter this camera's password in settings.",
  // Wording kept command-neutral: this table used to serve pan/tilt only, and
  // said so, but it now answers for image, night-vision, audio and preset
  // commands too - "not allowed to move the camera" on a WDR read sent the
  // reader looking for a pan/tilt permission that has nothing to do with it.
  "-3": "This camera account is not allowed to do that. Use an admin account.",
  "-4": "The camera could not carry out the command. It may not support this feature.",
  "-5": "The camera timed out carrying out the command.",
  "-6": "The camera reported the command is not supported.",
  "-7": "The camera reported an unknown error.",
  "-8": "The camera reported the command is not supported.",
};

// The two codes that mean "this model simply does not have that feature", as
// opposed to "something went wrong". A control that comes back with one of
// these is switched off in the console rather than retried.
const UNSUPPORTED_CODES = new Set(["-6", "-8"]);

function isKnownAction(action) {
  return typeof action === "string" && Object.prototype.hasOwnProperty.call(PTZ_COMMANDS, action);
}

function isKnownControl(action) {
  return typeof action === "string" && Object.prototype.hasOwnProperty.call(CONTROL_COMMANDS, action);
}

// Kept deliberately small and free of logging: this is the only place the
// plaintext password is formatted into a string.
function buildUrl({ host, port, username, password, cmd, params }) {
  const query = [
    `cmd=${encodeURIComponent(cmd)}`,
    `usr=${encodeURIComponent(username)}`,
    `pwd=${encodeURIComponent(password)}`,
  ];
  for (const [name, value] of Object.entries(params || {})) {
    query.push(`${encodeURIComponent(name)}=${encodeURIComponent(value)}`);
  }
  return `http://${host}:${port}/cgi-bin/CGIProxy.fcgi?${query.join("&")}`;
}

function parseResult(body) {
  const match = /<result>\s*(-?\d+)\s*<\/result>/i.exec(String(body || ""));
  if (!match) return null;
  return match[1];
}

// Pulls one flat <name>value</name> out of a CGI reply. The replies are a
// single flat element, so this is enough - no XML parser is warranted, and not
// having one keeps a dependency out of the main process.
function readField(body, name) {
  const match = new RegExp(`<${name}>\\s*([^<]*)\\s*</${name}>`, "i").exec(String(body || ""));
  return match ? match[1].trim() : null;
}

// Both list replies have the same shape: <cnt>N</cnt> followed by <tag0>..
// <tagN>. The count is not trusted - the entries themselves are what is read,
// so a wrong or missing cnt cannot truncate the list or invent entries.
function parseNamedList(body, tag) {
  const names = [];
  const pattern = new RegExp(`<${tag}\\d+>\\s*([^<]*)\\s*</${tag}\\d+>`, "gi");
  let match;
  while ((match = pattern.exec(String(body || ""))) !== null) {
    const name = match[1].trim();
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

// getPTZPresetPointList -> <point0>..<pointN>
function parsePresetList(body) {
  return parseNamedList(body, "point");
}

// getPTZCruiseMapList -> <map0>..<mapN>
function parseCruiseList(body) {
  return parseNamedList(body, "map");
}

// ---------------------------------------------------------------------------
// The one request path
// ---------------------------------------------------------------------------

// Resolves { ok, body, code, unsupported, error } - never rejects, so one bad
// command cannot take down the IPC handler or leave a button stuck.
function request({ host, port, username, password, cmd, params, timeoutMs = REQUEST_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    if (!host || !username || !password) {
      resolve({ ok: false, error: "This camera has no stored address or credentials." });
      return;
    }

    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    let httpRequest;
    try {
      // NOTE: the URL carries the password. It is built inline and never
      // assigned to anything that is logged.
      httpRequest = http.get(
        buildUrl({ host, port: port || DEFAULT_HTTP_PORT, username, password, cmd, params }),
        (response) => {
          let body = "";
          response.setEncoding("utf8");
          response.on("data", (chunk) => {
            // Most replies are tens of bytes; a preset list is still small.
            // Cap anyway so a misbehaving device cannot stream into memory.
            if (body.length < 8192) body += chunk;
          });
          response.on("end", () => {
            if (response.statusCode !== 200) {
              finish({ ok: false, error: `The camera answered HTTP ${response.statusCode}.` });
              return;
            }
            const code = parseResult(body);
            if (code === null) {
              finish({ ok: false, error: "The camera sent an unrecognised reply." });
              return;
            }
            if (code === "0") {
              finish({ ok: true, body, code });
              return;
            }
            finish({
              ok: false,
              code,
              unsupported: UNSUPPORTED_CODES.has(code),
              error: RESULT_MESSAGES[code] || `The camera reported error ${code}.`,
            });
          });
        }
      );
    } catch (error) {
      finish({ ok: false, error: error.message || "Could not reach the camera." });
      return;
    }

    httpRequest.setTimeout(timeoutMs, () => {
      httpRequest.destroy();
      finish({ ok: false, error: "The camera did not answer in time." });
    });

    httpRequest.on("error", (error) => {
      // error.message is a Node socket message (ECONNREFUSED, EHOSTUNREACH and
      // friends) - it never contains the URL, so it never contains the password.
      console.error(`${LOG_PREFIX} Camera request failed:`, error.message);
      finish({ ok: false, error: `Could not reach the camera: ${error.message}` });
    });
  });
}

// ---------------------------------------------------------------------------
// Public operations
// ---------------------------------------------------------------------------

// Movement. Unchanged in shape from before the control table existed, because
// control_section/cameras.js's press-and-hold loop depends on it.
async function sendPtzCommand({ host, port, username, password, action, timeoutMs }) {
  if (!isKnownAction(action)) {
    return { ok: false, error: "Unknown camera control command." };
  }
  const result = await request({
    host,
    port,
    username,
    password,
    cmd: PTZ_COMMANDS[action],
    timeoutMs,
  });
  return result.ok ? { ok: true } : { ok: false, error: result.error, unsupported: !!result.unsupported };
}

// Everything else. `value` is only consulted when the command declares one, and
// only after the declared shape has accepted it.
async function sendControlCommand({ host, port, username, password, action, value, timeoutMs }) {
  if (!isKnownControl(action)) {
    return { ok: false, error: "Unknown camera control command." };
  }

  const spec = CONTROL_COMMANDS[action];
  const steps = spec.steps || [spec];

  let params = {};
  if (spec.value) {
    const coerced = VALUE_KINDS[spec.value.kind](value);
    if (coerced === null) {
      return { ok: false, error: "That value is not valid for this camera control." };
    }
    params[spec.value.name] = coerced;
  }

  for (const step of steps) {
    const result = await request({
      host,
      port,
      username,
      password,
      cmd: step.cmd,
      // A step's own fixed values are ours; the renderer-supplied one is only
      // attached to the step that declared it.
      params: { ...(step.fixed || {}), ...(step === spec ? params : {}) },
      timeoutMs,
    });
    if (!result.ok) {
      return { ok: false, error: result.error, unsupported: !!result.unsupported };
    }
  }

  return { ok: true };
}

// Asks the camera what it supports and how it is currently set.
//
// Every read runs, and a failure is recorded rather than thrown: a camera that
// has mirror/flip but no WDR must still report its mirror/flip state. The
// console renders exactly what comes back here.
async function readControlState({ host, port, username, password, timeoutMs }) {
  // `values` is keyed BY CAPABILITY, not flattened. getWdrMode and
  // getInfraLedConfig both answer with a field called <mode>, so a flat map
  // would have one silently overwrite the other - and the symptom would be a
  // WDR checkbox that quietly mirrors the night-vision setting.
  const state = {
    supported: {},
    values: {},
    presets: [],
    cruiseMaps: [],
    cruiseFallback: false,
    errors: {},
  };

  const reads = await Promise.all(
    CAPABILITIES.map(async (capability) => {
      const spec = CONTROL_READS[capability];
      const result = await request({ host, port, username, password, cmd: spec.cmd, timeoutMs });
      return { capability, spec, result };
    })
  );

  for (const { capability, spec, result } of reads) {
    if (!result.ok) {
      // Cruise is the one capability that stays offered when its READ fails:
      // the read and the commands are separate on this hardware (see
      // CRUISE_DEFAULT_MAPS). `cruiseFallback` tells the console the names are
      // ours rather than the camera's, so it can say so.
      if (capability === "cruise") {
        state.supported.cruise = true;
        state.cruiseFallback = true;
        state.cruiseMaps = CRUISE_DEFAULT_MAPS.slice();
        if (!result.unsupported) state.errors.cruise = result.error;
        continue;
      }

      // "Not supported" is a fact about the camera; anything else is a fault
      // worth showing. Both leave the control switched off, but only one of
      // them is worth an operator's attention.
      state.supported[capability] = false;
      if (!result.unsupported) state.errors[capability] = result.error;
      continue;
    }

    state.supported[capability] = true;

    if (capability === "presets") {
      state.presets = parsePresetList(result.body);
      continue;
    }

    if (capability === "cruise") {
      state.cruiseMaps = parseCruiseList(result.body);
      continue;
    }

    const readValues = {};
    for (const field of spec.fields) {
      readValues[field] = readField(result.body, field);
    }
    state.values[capability] = readValues;
  }

  return state;
}

// Just the preset list, for the tile's Presets panel. readControlState asks
// the camera six questions; the panel only needs this one, and it is asked on
// every open.
async function readPresets({ host, port, username, password, timeoutMs }) {
  const result = await request({ host, port, username, password, cmd: CONTROL_READS.presets.cmd, timeoutMs });
  if (!result.ok) return { ok: false, unsupported: !!result.unsupported, error: result.error };
  return { ok: true, names: parsePresetList(result.body) };
}

// The one rule for a preset name an operator types, whichever camera it is
// for - see VALUE_KINDS.presetName.
function cleanPresetName(value) {
  return VALUE_KINDS.presetName(value);
}

module.exports = {
  sendPtzCommand,
  sendControlCommand,
  readControlState,
  readPresets,
  cleanPresetName,
  isKnownAction,
  isKnownControl,
  PTZ_ACTIONS,
  PTZ_COMMANDS,
  CONTROL_ACTIONS,
  CONTROL_COMMANDS,
  CONTROL_READS,
  CAPABILITIES,
  CRUISE_DEFAULT_MAPS,
  DEFAULT_HTTP_PORT,
  // Exported for tests: these are the parts worth pinning down, since the
  // device itself cannot be in a test.
  VALUE_KINDS,
  buildUrl,
  readField,
  parsePresetList,
  parseCruiseList,
  parseNamedList,
  parseResult,
};
