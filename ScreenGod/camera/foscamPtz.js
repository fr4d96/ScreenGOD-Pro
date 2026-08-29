const http = require("http");

// Foscam pan/tilt/cruise control over the camera's own CGI API.
//
// WHY A SEPARATE TRANSPORT
//   Everything else in camera/ talks to MediaMTX, which only ever PULLS video
//   from the camera. Moving the camera is a different conversation entirely -
//   an HTTP request straight to the device - so it lives in its own module and
//   MediaMTX is not involved in any way.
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

const LOG_PREFIX = "[Camera]";

const DEFAULT_HTTP_PORT = 88;
const REQUEST_TIMEOUT_MS = 5000;

// The complete set of commands a renderer may ask for. A renderer sends one of
// THESE KEYS, never a CGI command, so nothing it can say reaches the device as
// an arbitrary cmd= value.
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
  "cruise-vertical": "startVerticalPatrol",
  "cruise-horizontal": "startHorizontalPatrol",
  "cruise-stop": "stopPatrol",
};

const PTZ_ACTIONS = Object.keys(PTZ_COMMANDS);

// Foscam's documented CGI result codes, in the operator's language rather than
// the manual's.
const RESULT_MESSAGES = {
  "-1": "The camera rejected the command as malformed.",
  "-2": "The camera rejected the username or password. Re-enter this camera's password in settings.",
  "-3": "This camera account is not allowed to move the camera. Use an admin account.",
  "-4": "The camera could not carry out the command. It may not support pan/tilt.",
  "-5": "The camera timed out carrying out the command.",
  "-6": "The camera reported the command is not supported.",
  "-7": "The camera reported an unknown error.",
  "-8": "The camera reported the command is not supported.",
};

function isKnownAction(action) {
  return typeof action === "string" && Object.prototype.hasOwnProperty.call(PTZ_COMMANDS, action);
}

// Kept deliberately small and free of logging: this is the only place the
// plaintext password is formatted into a string.
function buildUrl({ host, port, username, password, action }) {
  const query = [
    `cmd=${encodeURIComponent(PTZ_COMMANDS[action])}`,
    `usr=${encodeURIComponent(username)}`,
    `pwd=${encodeURIComponent(password)}`,
  ].join("&");
  return `http://${host}:${port}/cgi-bin/CGIProxy.fcgi?${query}`;
}

function parseResult(body) {
  const match = /<result>\s*(-?\d+)\s*<\/result>/i.exec(String(body || ""));
  if (!match) return null;
  return match[1];
}

// Resolves { ok, error } - never rejects, so one bad command cannot take down
// the IPC handler or leave a button stuck.
function sendPtzCommand({
  host,
  port,
  username,
  password,
  action,
  timeoutMs = REQUEST_TIMEOUT_MS,
}) {
  return new Promise((resolve) => {
    if (!isKnownAction(action)) {
      resolve({ ok: false, error: "Unknown camera control command." });
      return;
    }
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

    let request;
    try {
      // NOTE: the URL carries the password. It is built inline and never
      // assigned to anything that is logged.
      request = http.get(
        buildUrl({ host, port: port || DEFAULT_HTTP_PORT, username, password, action }),
        (response) => {
          let body = "";
          response.setEncoding("utf8");
          response.on("data", (chunk) => {
            // The replies are tens of bytes; cap anyway so a misbehaving device
            // cannot stream into memory.
            if (body.length < 4096) body += chunk;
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
              finish({ ok: true });
              return;
            }
            finish({
              ok: false,
              error: RESULT_MESSAGES[code] || `The camera reported error ${code}.`,
            });
          });
        }
      );
    } catch (error) {
      finish({ ok: false, error: error.message || "Could not reach the camera." });
      return;
    }

    request.setTimeout(timeoutMs, () => {
      request.destroy();
      finish({ ok: false, error: "The camera did not answer in time." });
    });

    request.on("error", (error) => {
      // error.message is a Node socket message (ECONNREFUSED, EHOSTUNREACH and
      // friends) - it never contains the URL, so it never contains the password.
      console.error(`${LOG_PREFIX} PTZ request failed:`, error.message);
      finish({ ok: false, error: `Could not reach the camera: ${error.message}` });
    });
  });
}

module.exports = {
  sendPtzCommand,
  isKnownAction,
  PTZ_ACTIONS,
  PTZ_COMMANDS,
  DEFAULT_HTTP_PORT,
};
