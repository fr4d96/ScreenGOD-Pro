// Phase C2 (CAMERA_PLAN.md): the ONE temporary source of camera configuration.
//
// TEMPORARY BY DESIGN. This module exists only to prove the transport chain
//
//     Foscam -> RTSP -> MediaMTX -> WebRTC/WHEP
//
// before any UI is built. Phase C3 deletes it and replaces it with
// camera/cameraConfigStore.js: persisted camera records, safeStorage-encrypted
// passwords, and generated `cam-<id>-sub` / `cam-<id>-main` paths.
//
// The seam is deliberate: cameraService.js only ever asks for
// `{ paths, describe() }`. C3 swaps this module for the real store without
// touching the service's shape.
//
// Credentials come from the gitignored `.env` (loaded by dotenv in main.js),
// never from a committed file. Nothing here ever returns a credentialed URL to
// a caller that logs - use `redactedSource` for that.

const { redactStreamUrl } = require("./mediamtxConfig.js");

// The exact path name Phase C2 requires.
const TEST_PATH_NAME = "camera-test-sub";

const DEFAULT_SUB_PATH = "videoSub";

function readEnvValue(env, key) {
  const value = env[key];
  return typeof value === "string" ? value.trim() : "";
}

// Foscam passwords routinely contain characters that are not legal in a URL
// userinfo component (@ : / ? #). Percent-encode both halves so the assembled
// RTSP URL parses the way MediaMTX expects.
function encodeUserInfo(value) {
  return encodeURIComponent(value);
}

// Reads the temporary Foscam test camera out of the environment.
//
// Returns either:
//   { configured: false, reason }                     - nothing to do, app starts normally
//   { configured: true, pathName, paths, redactedSource, whepUrl, playerUrl }
//
// Never throws, and never puts a credential anywhere but inside `paths`.
function readTestCamera(env = process.env) {
  const host = readEnvValue(env, "FOSCAM_TEST_HOST");
  const portRaw = readEnvValue(env, "FOSCAM_TEST_RTSP_PORT");
  const username = readEnvValue(env, "FOSCAM_TEST_USERNAME");
  const password = readEnvValue(env, "FOSCAM_TEST_PASSWORD");
  const subPath = readEnvValue(env, "FOSCAM_TEST_SUB_PATH") || DEFAULT_SUB_PATH;

  // A missing or half-filled .env is a completely normal state (a fresh clone,
  // or a machine with no test camera). It must never be an error.
  const missing = [];
  if (!host) missing.push("FOSCAM_TEST_HOST");
  if (!portRaw) missing.push("FOSCAM_TEST_RTSP_PORT");
  if (!username) missing.push("FOSCAM_TEST_USERNAME");
  if (!password) missing.push("FOSCAM_TEST_PASSWORD");

  if (missing.length > 0) {
    return {
      configured: false,
      reason: `no test camera configured (missing or blank in .env: ${missing.join(", ")})`,
    };
  }

  const port = Number.parseInt(portRaw, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return {
      configured: false,
      // portRaw is a port number, not a secret - safe to echo.
      reason: `FOSCAM_TEST_RTSP_PORT is not a valid port ("${portRaw}")`,
    };
  }

  const streamPath = subPath.replace(/^\/+/, "");
  const source = `rtsp://${encodeUserInfo(username)}:${encodeUserInfo(password)}@${host}:${port}/${streamPath}`;

  return {
    configured: true,
    pathName: TEST_PATH_NAME,

    // Exactly what mediamtxConfig.renderPathsBlock() expects.
    //
    // Option names are the v1.20.1 path-level names:
    //   source          - the RTSP URL MediaMTX pulls from
    //   rtspTransport   - "tcp". NOT `sourceProtocol`: that name is deprecated
    //                     in this version and renamed to rtspTransport.
    //   sourceOnDemand  - false, so the substream is pulled continuously and
    //                     is ready the instant a viewer connects (the Game
    //                     Master grid behaviour C3 wants for substreams).
    paths: {
      [TEST_PATH_NAME]: {
        source,
        rtspTransport: "tcp",
        sourceOnDemand: false,
      },
    },

    // Safe to log / show in diagnostics.
    redactedSource: redactStreamUrl(source),
    host,
    port,
    streamPath,
  };
}

module.exports = {
  TEST_PATH_NAME,
  readTestCamera,
};
