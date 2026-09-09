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
function sessionCookieHeader() {
  const oneYear = 365 * 24 * 60 * 60;
  return `${COOKIE_NAME}=${cookieValue}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${oneYear}`;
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
  shouldIssueCookie,
  verifyToken,
  sessionCookieHeader,
  describe,
};
