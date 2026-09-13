const crypto = require("crypto");

// PLAN.md Phase 4: a single shared access token, as the plan specifies
// ("shared token/passphrase minimum"). Everything the server exposes is behind
// it - pages, the WebSocket, and the upload endpoint.
//
// The safety property that matters most here is the refusal in
// `assertSafeToBind()`: the server will not listen on a non-loopback interface
// unless a token is configured. Binding the LAN without auth would expose room
// control AND a remote file-write (POST /upload) to anyone on the network, so
// that combination is made impossible rather than merely discouraged.

const COOKIE_NAME = "sg_session";

let token = null;
let cookieValue = null;
let trustLoopback = true;

// --- admin elevation --------------------------------------------------------
//
// A SECOND secret, deliberately not the one that gets a cookie.
//
// ACCESS_TOKEN says "you may operate a room" - run the clock, show hints, watch
// the cameras - and its cookie is long-lived on purpose, so a kiosk display
// survives a reboot with no keyboard attached. That is the wrong property for
// the actions that change what a room IS, which is why those get their own
// secret with the opposite property: it is never written down anywhere.
//
// Elevation lives in this map and nowhere else. Not a cookie, not localStorage,
// not a file. It is keyed by the WebSocket connection, so it dies when the page
// is reloaded, when the tab closes, when the server restarts, and after
// ADMIN_IDLE_MS with no admin action. There is nothing to steal at rest and
// nothing for a browser to offer to remember.
const ADMIN_IDLE_MS = 15 * 60 * 1000;

let adminPassword = null;
const elevated = new Map(); // ws -> last admin action timestamp

function configureAdmin(password) {
  adminPassword = password && password.length > 0 ? password : null;
}

function adminEnabled() {
  return adminPassword !== null;
}

// --- the first-run password, in transit --------------------------------------
//
// A password ScreenGod generated for itself is the one secret in the system
// that nobody has seen yet, so it must be shown once or the machine is locked
// away from its own operator. It lives here for exactly that long: one process
// lifetime, cleared the moment someone confirms they have it. localServer
// reveals it only to a loopback client, so binding the LAN does not hand the
// admin password to every operator who can reach a room.
let pendingGenerated = null; // { password, path }

function noteGeneratedAdminPassword(password, filePath) {
  pendingGenerated = password ? { password, path: filePath || null } : null;
}

// Returns { password, path } on the run that generated them, else null. The
// path rides along because "where is this file?" is the next question after
// "what is the password?", and a venue PC is rarely somewhere convenient.
function generatedAdminPassword() {
  return pendingGenerated;
}

function clearGeneratedAdminPassword() {
  pendingGenerated = null;
}

// True if this connection has unlocked admin and has not gone idle.
function isElevated(ws) {
  if (!adminEnabled()) return false;
  const last = elevated.get(ws);
  if (last === undefined) return false;

  if (Date.now() - last > ADMIN_IDLE_MS) {
    elevated.delete(ws);
    return false;
  }
  return true;
}

// Verifies the password and elevates this connection. Returns false without
// elevating on a wrong password, so callers can report a failure without
// having to know anything about how elevation is stored.
function elevate(ws, supplied) {
  if (!adminEnabled()) return false;
  if (typeof supplied !== "string" || !timingSafeEqual(supplied, adminPassword)) return false;

  elevated.set(ws, Date.now());
  return true;
}

// Called after each successful admin action so an active session does not
// expire under someone mid-task.
function touchElevation(ws) {
  if (elevated.has(ws)) elevated.set(ws, Date.now());
}

function dropElevation(ws) {
  elevated.delete(ws);
}

// Seconds until this connection's elevation lapses, for the UI countdown.
function elevationRemainingMs(ws) {
  const last = elevated.get(ws);
  if (last === undefined) return 0;
  return Math.max(0, ADMIN_IDLE_MS - (Date.now() - last));
}

// The cookie carries a hash of the token, not the token itself: it survives a
// server restart (kiosk displays must not need re-authenticating when the
// venue PC reboots), while never putting the passphrase itself in a header.
function deriveCookieValue(secret) {
  return crypto.createHash("sha256").update(`screengod:${secret}`).digest("hex");
}

function configure({ accessToken, requireAuthOnLoopback = false }) {
  token = accessToken && accessToken.length > 0 ? accessToken : null;
  cookieValue = token ? deriveCookieValue(token) : null;
  trustLoopback = !requireAuthOnLoopback;

  return { enabled: isEnabled() };
}

function isEnabled() {
  return token !== null;
}

// Refuses the dangerous combination outright. Called before listen().
function assertSafeToBind(host) {
  const loopbackOnly = host === "127.0.0.1" || host === "::1" || host === "localhost";
  if (loopbackOnly || isEnabled()) return;

  throw new Error(
    `Refusing to bind ${host} without an access token.\n` +
      `  Binding beyond localhost exposes room control and file upload to the network.\n` +
      `  Set ACCESS_TOKEN in .env (see .env.example), or leave LOCAL_SERVER_HOST unset ` +
      `to stay on localhost.`
  );
}

function timingSafeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isLoopback(req) {
  const address = req.socket && req.socket.remoteAddress;
  if (!address) return false;
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

function readCookie(req, name) {
  const header = req.headers && req.headers.cookie;
  if (!header) return null;

  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return null;
}

// A request is authorised if auth is off, if it came from the machine the
// server runs on (the Electron windows - already inside the trust boundary),
// or if it carries a valid cookie or ?token=.
function isAuthorised(req, url) {
  if (!isEnabled()) return true;
  if (trustLoopback && isLoopback(req)) return true;

  const cookie = readCookie(req, COOKIE_NAME);
  if (cookie && timingSafeEqual(cookie, cookieValue)) return true;

  // ?token= lets a kiosk display be pointed at a URL once and authenticate
  // itself, with no keyboard attached.
  const supplied = url && url.searchParams.get("token");
  if (supplied && timingSafeEqual(supplied, token)) return true;

  return false;
}

// True when the request authenticated via ?token= and should be given a cookie.
function shouldIssueCookie(req, url) {
  if (!isEnabled()) return false;
  const supplied = url && url.searchParams.get("token");
  return Boolean(supplied && timingSafeEqual(supplied, token));
}

function verifyToken(supplied) {
  return isEnabled() && Boolean(supplied) && timingSafeEqual(supplied, token);
}

// Session cookie: HttpOnly so page scripts cannot read it, Lax so it is sent on
// normal navigation, and long-lived so kiosk displays stay signed in.
//
// Secure when the request came in over HTTPS, so the browser never sends the
// cookie back over plain HTTP. Not unconditionally: over HTTP a Secure cookie
// is dropped on arrival and nobody could ever sign in.
function sessionCookieHeader({ secure = false } = {}) {
  const oneYear = 365 * 24 * 60 * 60;
  return (
    `${COOKIE_NAME}=${cookieValue}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${oneYear}` +
    (secure ? "; Secure" : "")
  );
}

function describe(host) {
  if (!isEnabled()) {
    return `auth DISABLED (localhost only - set ACCESS_TOKEN before binding ${host === "127.0.0.1" ? "the LAN" : host})`;
  }
  return `auth enabled${trustLoopback ? " (requests from this machine are trusted)" : ""}`;
}

module.exports = {
  COOKIE_NAME,
  // Exported for the relay channels (RELAY_PLAN.md R5), which must stamp every
  // command as on-site or remote from the socket's real address. The `local=1`
  // query parameter cannot be used for that: it is client-supplied, which is
  // fine for choosing where venue audio plays and useless as a security signal.
  isLoopback,
  configure,
  isEnabled,
  assertSafeToBind,
  isAuthorised,
  configureAdmin,
  adminEnabled,
  noteGeneratedAdminPassword,
  generatedAdminPassword,
  clearGeneratedAdminPassword,
  isElevated,
  elevate,
  touchElevation,
  dropElevation,
  elevationRemainingMs,
  ADMIN_IDLE_MS,
  shouldIssueCookie,
  verifyToken,
  sessionCookieHeader,
  describe,
};
