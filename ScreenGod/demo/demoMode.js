// The ONE place that knows whether ScreenGOD is running as a hosted demo.
//
// Everything else asks this module - main.js, path.js, server/localServer.js -
// instead of reading process.env.DEMO_MODE itself, so "what does demo mode
// change" has one answer and a normal start (DEMO_MODE unset) takes none of
// these code paths.
//
// This file is Electron-free on purpose: scripts/demo-reset.js and the tests
// load it under plain node.
//
// WHAT DEMO MODE IS
//   - a separate data folder (demo-data/, built from seed/demo/), never data/
//   - fakes for Home Assistant, cameras and relay boards, swapped in where
//     main.js constructs the real ones (see demo/fake*.js)
//   - a DEMO badge on every page, an expiry date, and a list of locked
//     actions (LOCKED_CHANNELS below) that the server refuses outright
//
// WHAT IT IS NOT: a security boundary for a public site. The demo has no
// admin password; put the hosting behind ACCESS_TOKEN (server/auth.js).

const TRUTHY = new Set(["1", "true", "yes", "on"]);

// Env vars live here so the names are not scattered.
const ENV_MODE = "DEMO_MODE";
const ENV_EXPIRES = "DEMO_EXPIRES";

function isDemo(env = process.env) {
  return TRUTHY.has(String((env && env[ENV_MODE]) || "").trim().toLowerCase());
}

// ---------------------------------------------------------------------------
// Expiry
// ---------------------------------------------------------------------------

// DEMO_EXPIRES=YYYY-MM-DD. The demo works for the whole of that day (server's
// local time) and is refused from the following midnight, so "2026-12-01"
// means "last day 1 December".
//
// Returns { ok: true, date: "YYYY-MM-DD", endsAt: Date } or { ok: false, error }.
function parseExpiry(raw) {
  const text = String(raw == null ? "" : raw).trim();
  if (!text) {
    return { ok: false, error: `${ENV_EXPIRES} is required in demo mode (format YYYY-MM-DD, for example 2026-12-31).` };
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) {
    return { ok: false, error: `${ENV_EXPIRES} must look like YYYY-MM-DD, but it is "${text}".` };
  }
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  // Midnight at the START of the day after: Date normalises 31 -> next month,
  // and the round trip below catches an impossible date such as 2026-02-31.
  const start = new Date(year, month - 1, day);
  if (start.getFullYear() !== year || start.getMonth() !== month - 1 || start.getDate() !== day) {
    return { ok: false, error: `${ENV_EXPIRES} "${text}" is not a real calendar date.` };
  }
  return { ok: true, date: text, endsAt: new Date(year, month - 1, day + 1) };
}

function expiry(env = process.env) {
  return parseExpiry(env && env[ENV_EXPIRES]);
}

// True once the expiry has passed. Outside demo mode nothing ever expires.
// A demo whose DEMO_EXPIRES is bad counts as expired: refusing is the safe
// answer (the server would not have started, so this only guards a test or a
// value changed at runtime).
function isExpired(now = new Date(), env = process.env) {
  if (!isDemo(env)) return false;
  const parsed = expiry(env);
  if (!parsed.ok) return true;
  return now.getTime() >= parsed.endsAt.getTime();
}

// The reason a demo start must be refused, or null if it may go ahead.
// Null when demo mode is off - a normal start is never refused here.
function startupProblem(env = process.env, now = new Date()) {
  if (!isDemo(env)) return null;
  const parsed = expiry(env);
  if (!parsed.ok) return parsed.error;
  if (now.getTime() >= parsed.endsAt.getTime()) {
    return `This demo expired on ${parsed.date}. Set ${ENV_EXPIRES} to a later date to run it again.`;
  }
  return null;
}

const EXPIRED_TITLE = "This demo has expired";
const EXPIRED_TEXT =
  "This ScreenGOD demo is no longer available. Please contact the person who sent you the link.";

function expiredPageHtml() {
  return (
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${EXPIRED_TITLE}</title>` +
    `<meta name="viewport" content="width=device-width, initial-scale=1"></head>` +
    `<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;` +
    `background:#0d0b09;color:#f1e7d6;font-family:system-ui,sans-serif;text-align:center;padding:24px">` +
    `<div><h1 style="margin:0 0 12px">${EXPIRED_TITLE}</h1><p style="margin:0;opacity:.8">${EXPIRED_TEXT}</p></div>` +
    `${badgeHtml()}</body></html>`
  );
}

// ---------------------------------------------------------------------------
// The DEMO badge
// ---------------------------------------------------------------------------

const BADGE_ID = "screengod-demo-badge";

// A vertical tab on the left edge, mid-height: the corners and the top and
// bottom bars of the console hold controls (the relay bar sits bottom-left).
// One inline snippet, injected server-side into every HTML page that
// serveFile sends (server/localServer.js), so no page is edited by hand.
function badgeHtml() {
  return (
    `<div id="${BADGE_ID}" aria-label="Demo mode" style="position:fixed;left:0;top:50%;transform:translateY(-50%);writing-mode:vertical-rl;` +
    `z-index:2147483647;pointer-events:none;background:#b3261e;color:#fff;font:700 14px/1 system-ui,sans-serif;` +
    `letter-spacing:.2em;padding:12px 5px;border-radius:0 4px 4px 0;box-shadow:0 2px 8px rgba(0,0,0,.45);opacity:.94">DEMO</div>`
  );
}

// Adds the badge once, just before </body>. Injecting twice is a no-op.
function injectBadge(html) {
  const text = String(html);
  if (text.includes(`id="${BADGE_ID}"`)) return text;
  const index = text.toLowerCase().lastIndexOf("</body>");
  return index === -1 ? text + badgeHtml() : text.slice(0, index) + badgeHtml() + text.slice(index);
}

// ---------------------------------------------------------------------------
// The guided tour
// ---------------------------------------------------------------------------
//
// demo/tour.js is one script that walks a visitor through the real pages. It
// is served from a demo-only route (server/localServer.js) and added to a page
// by this tag, next to the badge. Only the four pages the tour talks about get
// it: never the guest display (secondWindow.html), never a ?preview=1 page.

const TOUR_SCRIPT_URL = "/demo-tour.js";
const TOUR_TAG_ID = "screengod-demo-tour";
const TOUR_PAGES = new Set(["rooms.html", "index.html", "command.html", "leaderboard.html"]);

function tourTag() {
  return `<script id="${TOUR_TAG_ID}" src="${TOUR_SCRIPT_URL}" defer></script>`;
}

// file: the page's file name (index.html); search: its query string.
function wantsTour(file, search) {
  const name = String(file || "").split(/[\\/]/).pop().toLowerCase();
  if (!TOUR_PAGES.has(name)) return false;
  try {
    return new URLSearchParams(String(search || "")).get("preview") !== "1";
  } catch {
    return false;
  }
}

// Adds the tour tag once, just before </body>, to a page that gets the tour.
// Any other page comes back unchanged.
function injectTour(html, file, search) {
  const text = String(html);
  if (!wantsTour(file, search) || text.includes(`id="${TOUR_TAG_ID}"`)) return text;
  const index = text.toLowerCase().lastIndexOf("</body>");
  return index === -1 ? text + tourTag() : text.slice(0, index) + tourTag() + text.slice(index);
}

// ---------------------------------------------------------------------------
// Venue branding
// ---------------------------------------------------------------------------
//
// The staff pages carry the owner's venue name and logo. A demo is shown to
// other venues, so served pages swap them for ScreenGOD's own icon and name.
// Done to the HTML on its way out (serveFile), like the badge, so no page is
// edited and a normal start is untouched.

const VENUE_LOGO_FILE = "escape-quest-logo.png";
const DEMO_LOGO_URL = "/assets/icons/icon-192.png";

function debrand(html) {
  return String(html)
    // The logo is 46x36; the stand-in icon is square.
    .replace(
      /src="\/assets\/icons\/escape-quest-logo\.png" alt="Escape Quest" width="46" height="36"/g,
      `src="${DEMO_LOGO_URL}" alt="ScreenGOD" width="36" height="36"`
    )
    .replace(/\/assets\/icons\/escape-quest-logo\.png/g, DEMO_LOGO_URL)
    .replace(/Escape Quest Rooms/g, "Rooms")
    .replace(/Escape Quest/g, "ScreenGOD");
}

// A direct request for the venue logo file gets the stand-in too.
function isVenueLogo(filePath) {
  return isDemo() && String(filePath).replace(/\\/g, "/").endsWith(`/${VENUE_LOGO_FILE}`);
}

// ---------------------------------------------------------------------------
// Locks
// ---------------------------------------------------------------------------
//
// Refused server-side, in one place (the WebSocket dispatcher and the upload
// endpoint in server/localServer.js), so a channel cannot be added later and
// quietly miss the check. Running a game - clock, hints, intro, escaped/failed
// screen, relays, effects, session record, leaderboard, export - is NOT here.

const MSG_CLUES = "Saving, importing or uploading clue files and media is switched off in the demo.";
const MSG_ROOMS = "Creating or editing rooms is switched off in the demo.";
const MSG_UPDATE = "Updates are switched off in the demo.";
const MSG_BACKUP = "Backups and restore are switched off in the demo.";
const MSG_CONNECTIONS =
  "Camera, relay and Home Assistant connection settings are switched off in the demo.";
const MSG_AGENT = "The AI assistant is switched off in the demo.";

const LOCK_GROUPS = {
  clues: {
    message: MSG_CLUES,
    channels: [
      "save-clues",
      "create-clue-file",
      "assign-clue-file",
      "save-clue-file-settings",
      "add-language",
      "assign-room-media",
      "set-room-wallpaper",
      "delete-media",
      "delete-document",
    ],
  },
  rooms: { message: MSG_ROOMS, channels: ["create-room", "set-room-description"] },
  update: { message: MSG_UPDATE, channels: ["update-install", "update-check"] },
  backup: {
    message: MSG_BACKUP,
    channels: ["backup-save-settings", "backup-run-now", "backup-restore"],
  },
  connections: {
    message: MSG_CONNECTIONS,
    channels: [
      "save-camera",
      "delete-camera",
      "restart-camera-service",
      "save-relay-board",
      "remove-relay-board",
      "save-relay-channel",
      "delete-relay-channel",
      "save-ha-links",
      "save-room-lights",
      "save-room-plugs",
      "settings-test-ha",
      "settings-save-ha",
      "settings-reset-ha",
      "settings-test-update",
      "settings-save-update",
      "settings-reset-update",
      "settings-save-camera-stream",
      "settings-reset-camera-stream",
      "settings-save-startup",
      "settings-reset-startup",
    ],
  },
  agent: {
    message: MSG_AGENT,
    channels: ["agent-ask", "settings-test-agent", "settings-save-agent", "settings-reset-agent"],
  },
};

const LOCKED_CHANNELS = new Map();
for (const group of Object.values(LOCK_GROUPS)) {
  for (const channel of group.channels) LOCKED_CHANNELS.set(channel, group.message);
}

// The refusal message for a WebSocket channel, or null when it is allowed (or
// demo mode is off).
function lockMessageFor(channel, env = process.env) {
  if (!isDemo(env)) return null;
  return LOCKED_CHANNELS.get(channel) || null;
}

// What an invoke-reply carries for a locked channel. Every field the existing
// pages look at (success / ok / error / errors / message) says no, so each UI
// shows the sentence in whichever way it already reports a failure.
function lockedResult(message) {
  return { success: false, ok: false, error: message, errors: [message], message, demoLocked: true };
}

// POST /upload/<room>: media and clue files.
function uploadLockMessage(env = process.env) {
  return isDemo(env) ? MSG_CLUES : null;
}

module.exports = {
  isDemo,
  parseExpiry,
  expiry,
  isExpired,
  startupProblem,
  expiredPageHtml,
  EXPIRED_TITLE,
  badgeHtml,
  injectBadge,
  BADGE_ID,
  TOUR_SCRIPT_URL,
  TOUR_TAG_ID,
  tourTag,
  wantsTour,
  injectTour,
  debrand,
  isVenueLogo,
  LOCKED_CHANNELS,
  lockMessageFor,
  lockedResult,
  uploadLockMessage,
  ENV_MODE,
  ENV_EXPIRES,
};
