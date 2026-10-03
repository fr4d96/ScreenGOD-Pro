const fs = require("fs");
const path = require("path");

// Generates the MediaMTX configuration ScreenGod runs with, and owns every
// path under the user-data MediaMTX directory.
//
// The generated config is written under Electron's app.getPath("userData") -
// NEVER into the application directory (CAMERA_PLAN.md Phase C1). In a
// packaged Windows build the app directory may not even be writable, and the
// vendored binary folder must stay exactly as shipped.
//
// The option names below are taken from the reference `mediamtx.yml` shipped
// inside the pinned MediaMTX release archive (see
// vendor/mediamtx/<target>/VERSION), not from an arbitrary version's docs.

// Endpoints.
//
// The Control API and the RTSP listener stay on loopback permanently: only this
// process uses them, so there is nothing to gain by exposing them and a great
// deal to lose.
//
// WebRTC/WHEP is different - the room PCs and any remote operator have to reach
// it, so it can be told to bind every interface. That is opt-in and it REQUIRES
// a password, because what it serves is live video and microphone audio of
// paying customers in a locked room. See requireStreamAuth() below: the config
// generator refuses to produce a LAN-bound config without credentials, the same
// way server/auth.js refuses to bind the app itself without ACCESS_TOKEN.
const LOOPBACK = "127.0.0.1";
const ALL_INTERFACES = "0.0.0.0";

const ENDPOINTS = {
  host: LOOPBACK,
  apiPort: 9997, // MediaMTX Control API (always loopback)
  webrtcPort: 8889, // WebRTC / WHEP
  webrtcIcePort: 8189, // WebRTC ICE (UDP)
  rtspPort: 8554, // RTSP server (loopback; see RTSP_SERVER_ENABLED below)
};

// Set by configureStreamAccess() from main.js before any config is written.
let streamAccess = { lanExposed: false, user: null, pass: null };

function configureStreamAccess({ lanExposed = false, user = null, pass = null } = {}) {
  streamAccess = { lanExposed: !!lanExposed, user: user || null, pass: pass || null };
  return streamAccess;
}

// When the app itself is served over HTTPS (server/tlsConfig.js), the WHEP
// endpoint must be too. The page rebuilds each WHEP URL with its OWN protocol
// (control_section/cameraStream.js resolveWhepUrl), and an https:// page is not
// allowed to fetch from http:// - so without this every camera tile goes black
// the moment HTTPS is switched on. Same certificate as the app: it already
// names the addresses a browser reaches this machine by.
//
// Only the WHEP listener. The Control API and RTSP stay loopback-only and are
// used by this process alone, so they have nothing to gain from TLS.
let webrtcTls = null;

function configureWebrtcTls({ certPath = null, keyPath = null } = {}) {
  webrtcTls = certPath && keyPath ? { certPath, keyPath } : null;
  return webrtcTls;
}

// A JSON string is a valid YAML double-quoted scalar, which keeps Windows
// backslashes and any spaces in the path intact without hand-rolled escaping.
function webrtcTlsLines() {
  if (!webrtcTls) return "webrtcEncryption: false";
  return [
    "webrtcEncryption: true",
    `webrtcServerKey: ${JSON.stringify(webrtcTls.keyPath)}`,
    `webrtcServerCert: ${JSON.stringify(webrtcTls.certPath)}`,
  ].join("\n");
}

// Where the WebRTC listener binds: this machine only, or every interface.
function webrtcHost() {
  return streamAccess.lanExposed ? ALL_INTERFACES : ENDPOINTS.host;
}

// ICE candidates. Loopback-only advertises just 127.0.0.1; exposed, MediaMTX
// enumerates the real interfaces (webrtcIPsFromInterfaces) so a room PC gets a
// candidate it can actually route to.
function webrtcAdditionalHosts() {
  return streamAccess.lanExposed ? "[]" : `["${ENDPOINTS.host}"]`;
}

// MediaMTX internal auth. Without exposure there is one anonymous rule, which
// is what the app has always run with. With exposure, reads require the
// configured user - and the loopback rule is kept so this process's own Control
// API calls and the server PC's own windows carry on working unchanged.
function authBlock() {
  if (!streamAccess.lanExposed) {
    return [
      "authMethod: internal",
      "authInternalUsers:",
      "  - user: any",
      "    ips: []",
      "    permissions:",
      "      - action: publish",
      "      - action: read",
      "      - action: playback",
      "      - action: api",
      "      - action: metrics",
      "      - action: pprof",
    ].join("\n");
  }

  return [
    "authMethod: internal",
    "authInternalUsers:",
    "  # Anything on this machine keeps full access - the app's own Control API",
    "  # calls and the server PC's windows depend on it.",
    "  - user: any",
    "    ips: [127.0.0.1, ::1]",
    "    permissions:",
    "      - action: publish",
    "      - action: read",
    "      - action: playback",
    "      - action: api",
    "      - action: metrics",
    "      - action: pprof",
    "  # Everyone else must authenticate, and may only watch.",
    // Quoted as JSON (a valid YAML double-quoted scalar), like the TLS paths
    // above: typed into the Settings tab, a password with "#" or ": " in it
    // would otherwise cut the line short or break the whole file.
    `  - user: ${JSON.stringify(String(streamAccess.user))}`,
    `    pass: ${JSON.stringify(String(streamAccess.pass))}`,
    "    ips: []",
    "    permissions:",
    "      - action: read",
  ].join("\n");
}

// The credentials a viewing client needs to authenticate to MediaMTX.
//
// Handing these to the renderer is deliberate. The client has already proven
// itself to ScreenGod (server/auth.js), and these grant nothing beyond WATCHING
// streams that client is entitled to watch anyway - the LAN user has `read`
// permission only. They are returned only when LAN exposure is actually on:
// with loopback-only there is no auth to satisfy.
function streamCredentials() {
  if (!streamAccess.lanExposed) return null;
  if (!streamAccess.user || !streamAccess.pass) return null;
  return { user: streamAccess.user, pass: streamAccess.pass };
}

function requireStreamAuth() {
  if (!streamAccess.lanExposed) return;
  if (streamAccess.user && streamAccess.pass) return;

  throw new Error(
    "Refusing to expose camera streams on the network without a password.\n" +
      "  This serves live video and microphone audio from your rooms.\n" +
      "  Set a user and password under Admin > Settings > Camera streaming (or\n" +
      "  CAMERA_STREAM_USER and CAMERA_STREAM_PASSWORD in .env), or keep streams\n" +
      "  on this machine only."
  );
}

const CONTROL_API_BASE = `http://${ENDPOINTS.host}:${ENDPOINTS.apiPort}`;
// Runtime state of the paths (is a camera actually connected right now?).
const CONTROL_API_PATHS_LIST = `${CONTROL_API_BASE}/v3/paths/list`;
// What MediaMTX believes it is *configured* with. Phase C3 uses this to prove
// a hot reload actually landed rather than assuming it did.
const CONTROL_API_CONFIG_PATHS_LIST = `${CONTROL_API_BASE}/v3/config/paths/list`;
const WEBRTC_BASE = `http://${ENDPOINTS.host}:${ENDPOINTS.webrtcPort}`;

// MediaMTX pulls RTSP camera sources with its own internal RTSP *client*,
// which does not depend on the RTSP *server* listener. The listener is kept
// enabled (bound to loopback, TCP only) so that a locally published RTSP
// stream stays possible for diagnostics; flip this to false if the extra
// listener is ever unwanted - camera pulling in Phase C2 does not need it.
const RTSP_SERVER_ENABLED = true;

// ---------------------------------------------------------------------------
// Paths under userData
// ---------------------------------------------------------------------------

// All MediaMTX runtime state lives in one directory so it can be inspected or
// deleted as a unit.
function getMediaMtxDir(userDataPath) {
  return path.join(userDataPath, "mediamtx");
}

function getConfigPath(userDataPath) {
  return path.join(getMediaMtxDir(userDataPath), "mediamtx.yml");
}

// Records the PID of the MediaMTX process ScreenGod started, so a subsequent
// ScreenGod run can detect and clean up a process orphaned by an unclean exit
// (e.g. Electron being SIGKILLed) instead of starting a second MediaMTX.
function getPidFilePath(userDataPath) {
  return path.join(getMediaMtxDir(userDataPath), "mediamtx.pid");
}

function ensureMediaMtxDir(userDataPath) {
  const dir = getMediaMtxDir(userDataPath);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// ---------------------------------------------------------------------------
// YAML generation
// ---------------------------------------------------------------------------

// Only what the camera feature actually needs is enabled:
//   - Control API      (process health + path status)
//   - WebRTC / WHEP    (how the renderer will consume video from Phase C5)
//   - RTSP             (how Foscam cameras are pulled, Phase C2 onwards)
// Everything else (HLS, RTMP, SRT, MoQ, playback, metrics, pprof) is off.
//
// `paths` is supplied by the caller. It is empty when no camera is configured;
// in Phase C2 it carries the single `camera-test-sub` path, and from Phase C3
// the generated `cam-<id>-sub` / `cam-<id>-main` paths.
//
// Path values arriving here contain the credentialed RTSP source URL. That is
// unavoidable - MediaMTX needs it - and this file is written under userData,
// outside the repository. It must never be logged or copied elsewhere.
function buildConfigYaml({ paths = {} } = {}) {
  const pathsBlock = renderPathsBlock(paths);

  return `# GENERATED BY ScreenGod - DO NOT EDIT BY HAND.
# This file is rewritten by ScreenGod/camera/mediamtxConfig.js on every start.
# Written to Electron's userData directory, never into the app directory.
#
# Option names target the pinned MediaMTX version in
# vendor/mediamtx/<target>/VERSION.

###############################################
# Logging

logLevel: info
logDestinations: [stdout]

###############################################
# Control API - used by ScreenGod for health checks and camera status.

api: true
apiAddress: ${ENDPOINTS.host}:${ENDPOINTS.apiPort}
apiEncryption: false

###############################################
# Disabled servers - not needed by ScreenGod.

metrics: false
pprof: false
playback: false
rtmp: false
hls: false
srt: false
moq: false

###############################################
# RTSP - used to pull Foscam cameras (Phase C2 onwards).
# Bound to loopback, TCP only: no UDP/multicast listeners are opened.

rtsp: ${RTSP_SERVER_ENABLED}
rtspTransports: [tcp]
rtspEncryption: "no"
rtspAddress: ${ENDPOINTS.host}:${ENDPOINTS.rtspPort}

###############################################
# WebRTC / WHEP - how ScreenGod's renderer will consume camera video.
#
# webrtcIPsFromInterfaces is off and only 127.0.0.1 is advertised, so ICE
# candidates never include this machine's LAN addresses.

webrtc: true
webrtcAddress: ${webrtcHost()}:${ENDPOINTS.webrtcPort}
${webrtcTlsLines()}
webrtcLocalUDPAddress: ${webrtcHost()}:${ENDPOINTS.webrtcIcePort}
webrtcLocalTCPAddress: ""
webrtcIPsFromInterfaces: ${streamAccess.lanExposed}
webrtcIPsFromInterfacesList: []
webrtcAdditionalHosts: ${webrtcAdditionalHosts()}
webrtcICEServers2: []

###############################################
# Authentication.
#
# Loopback-only needs none: reaching it already means being on this machine.
# LAN-exposed REQUIRES it - these paths carry live room video and audio.
${authBlock()}

###############################################
# Default path settings.

pathDefaults:
  source: publisher
  sourceOnDemand: false
  rtspTransport: tcp

###############################################
# Paths - one entry per camera stream ScreenGod pulls.

${pathsBlock}
`;
}

// Minimal YAML emitter for the path map: `{ name: { option: value } }`.
// Phase C3 can feed it many cameras without changing anything here.
function renderPathsBlock(paths) {
  const names = Object.keys(paths);
  if (names.length === 0) return "paths: {}";

  const lines = ["paths:"];
  for (const name of names) {
    lines.push(`  ${name}:`);
    for (const [key, value] of Object.entries(paths[name])) {
      if (value === undefined || value === null) continue;
      lines.push(`    ${key}: ${formatScalar(value)}`);
    }
  }
  return lines.join("\n");
}

function formatScalar(value) {
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  // Quote strings: camera sources are URLs containing ":" and "/", which YAML
  // would otherwise try to interpret.
  return JSON.stringify(String(value));
}

// Writes the config atomically (temp file + rename) so MediaMTX can never
// observe a half-written file - it watches this path for hot reload from
// Phase C3 onwards.
function writeConfig(userDataPath, options) {
  // Enforced here rather than at configure() time: this is the last point
  // before a LAN-exposed config reaches disk, so nothing can bypass it by
  // building the YAML another way.
  requireStreamAuth();

  ensureMediaMtxDir(userDataPath);
  const configPath = getConfigPath(userDataPath);
  const tempPath = `${configPath}.tmp`;

  fs.writeFileSync(tempPath, buildConfigYaml(options), "utf8");
  fs.renameSync(tempPath, configPath);

  return configPath;
}

// ---------------------------------------------------------------------------
// Credential safety
// ---------------------------------------------------------------------------

// Foscam RTSP URLs carry credentials in the userinfo component. Nothing in
// ScreenGod may log one verbatim (CAMERA_PLAN.md). Everything that logs a
// stream URL must send it through here first:
//
//   rtsp://user:pass@192.168.1.50:88/videoSub  ->  rtsp://***:***@192.168.1.50:88/videoSub
function redactStreamUrl(url) {
  if (typeof url !== "string" || !url) return url;
  return url.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@]*@/, "$1***:***@");
}

// Same idea, but for text that merely *contains* URLs rather than being one -
// notably MediaMTX's own stdout/stderr, which is forwarded into ScreenGod's log
// and can quote a source URL back at us in an error message
// ("failed to connect to rtsp://user:pass@host..."). Every line of MediaMTX
// output goes through here before it is printed (Phase C2).
function redactCredentialsInText(text) {
  if (typeof text !== "string" || !text) return text;
  return text.replace(/\b([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^\s/@]*@/g, "$1***:***@");
}

module.exports = {
  ENDPOINTS,
  configureStreamAccess,
  configureWebrtcTls,
  requireStreamAuth,
  streamCredentials,
  CONTROL_API_BASE,
  CONTROL_API_PATHS_LIST,
  CONTROL_API_CONFIG_PATHS_LIST,
  WEBRTC_BASE,
  getMediaMtxDir,
  getConfigPath,
  getPidFilePath,
  ensureMediaMtxDir,
  buildConfigYaml,
  writeConfig,
  redactStreamUrl,
  redactCredentialsInText,
};
