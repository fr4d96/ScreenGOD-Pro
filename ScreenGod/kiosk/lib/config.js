// What the kiosk remembers, and the rules for turning what someone types into
// something safe to load.
//
// Kept free of Electron so it can be tested with plain `node --test`. Everything
// here is a decision; main.js only carries them out.
//
// THE ONE PRINCIPLE: the kiosk knows an address and nothing else. Every page,
// every feature and every fix lives on the server, so this app is built once
// and never has to change when ScreenGOD does. Anything that would tie it to a
// particular server version - a room list, a page it expects to exist, a
// credential - does not belong in here.

"use strict";

const { sanitizeScreens } = require("./screens.js");

// ScreenGOD's port (LOCAL_SERVER_PORT's default in the server's main.js). Used
// only when an address is typed without one, which is how people type IPs.
const DEFAULT_PORT = 4173;

// Bumped when a setting's meaning or default changes in a way a config file
// written by an older kiosk needs adjusting for. See migrateConfig().
const CONFIG_VERSION = 2;

// The pages a kiosk may open at startup by name.
const START_PAGES = {
  rooms: "/rooms.html",
  command: "/command.html",
};

// The pages worth reopening after a restart. A kiosk that last showed a PDF
// from a room's documents, or the sign-in page, should not come back to that.
const REMEMBERABLE_PAGES = new Set([
  "/rooms.html",
  "/command.html",
  "/index.html",
  "/secondWindow.html",
]);

// Query parameters that must never be written to disk or carried into a start
// URL.
//
//   token - the operator passphrase. The server strips it from the address once
//           it has set a cookie, but a pasted link can still carry it, and the
//           kiosk would otherwise save it in plain text in its config file.
//   local - marks a client as running ON the server PC. A kiosk is by
//           definition somewhere else, and must never claim otherwise.
const STRIPPED_PARAMS = ["token", "local"];

// Whether the typed address named a port, which the URL parser cannot tell us:
// `new URL("https://host:443").port` is "" exactly as if nothing were typed, so
// ":443" would be silently replaced by 4173.
function hasExplicitPort(authority) {
  if (authority.startsWith("[")) return /\]:\d+$/.test(authority); // IPv6
  return /:\d+$/.test(authority);
}

// Turns what someone typed into the server's origin.
//
// Accepts "100.116.119.57", "100.116.119.57:4173", "http://host:4173" and a
// whole pasted page address such as "http://host:4173/command.html" - the last
// also yields the page, so a display PC can be set up by pasting its display
// URL and nothing else.
//
// @returns {{ok: true, origin: string, path: string|null} | {ok: false, error: string}}
function normalizeServer(input) {
  const raw = typeof input === "string" ? input.trim() : "";
  if (!raw) return { ok: false, error: "Enter the ScreenGOD server's address." };

  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
  const text = hasScheme ? raw : `http://${raw}`;

  let url;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, error: "That does not look like an address." };
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, error: "The address must start with http:// or https://." };
  }
  if (!url.hostname) return { ok: false, error: "The address has no host." };
  if (url.username || url.password) {
    // A password in the address would be saved in plain text.
    return { ok: false, error: "Leave any username or password out of the address." };
  }

  const authority = text.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split(/[/?#]/)[0];
  if (!hasExplicitPort(authority)) url.port = String(DEFAULT_PORT);

  const origin = url.origin;
  const path = rememberablePath(url.toString(), origin);
  return { ok: true, origin, path };
}

// True when `value` is exactly an http(s) origin - the form this file stores.
//
// Deliberately NOT normalizeServer: a stored "https://host" means port 443 (the
// origin serialiser drops default ports), and running it back through the
// typed-address rules would turn it into :4173.
function isOrigin(value) {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.origin === value;
  } catch {
    return false;
  }
}

// True when `url` is on the configured server.
function isServerUrl(url, origin) {
  if (!isOrigin(origin)) return false;
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

// True when `url` is a guest display on the configured server.
function isDisplayUrl(url, origin) {
  if (!isServerUrl(url, origin)) return false;
  return new URL(url).pathname === "/secondWindow.html";
}

// The part of `url` worth reopening next time, or null.
function rememberablePath(url, origin) {
  if (!isServerUrl(url, origin)) return null;
  const parsed = new URL(url);
  if (!REMEMBERABLE_PAGES.has(parsed.pathname)) return null;

  for (const name of STRIPPED_PARAMS) parsed.searchParams.delete(name);
  const search = parsed.searchParams.toString();
  return `${parsed.pathname}${search ? `?${search}` : ""}`;
}

// A config read from disk, made safe whatever state the file is in. Never
// throws: a corrupt file means "set this kiosk up again", not a crash on a
// screen nobody is standing at.
function sanitizeConfig(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const server = isOrigin(source.server) ? source.server : null;

  const startPage = ["last", "rooms", "command"].includes(source.startPage)
    ? source.startPage
    : "last";

  let lastPath = null;
  if (server && typeof source.lastPath === "string" && source.lastPath.startsWith("/")) {
    lastPath = rememberablePath(`${server}${source.lastPath}`, server);
  }

  return {
    configVersion: CONFIG_VERSION,
    server,
    startPage,
    lastPath,
    // Windowed by default. On a room PC the console is the Game Master's own
    // screen - they move it, switch away from it, look things up beside it -
    // while the PLAYERS' screen, on the TV, is always fullscreen regardless of
    // this. Fullscreen stays one tick-box (or F11) away.
    fullscreen: typeof source.fullscreen === "boolean" ? source.fullscreen : false,
    // A kiosk whose screen goes to sleep mid-game is a kiosk that has failed.
    keepAwake: typeof source.keepAwake === "boolean" ? source.keepAwake : true,
    // Which monitor is the console's and which is the guest screen - see
    // lib/screens.js. Belongs to the machine, not the server, so it survives a
    // change of server.
    screens: sanitizeScreens(source.screens),
  };
}

// Adjusts a config file written by an older kiosk. Applied only to what is read
// from DISK - never to settings being saved - so it runs once per machine.
//
// Version 2: the console became windowed by default. Kiosks 1.0.0-1.1.1 wrote
// `fullscreen: true` into every config because that was the default then, not
// because anyone chose it, so an existing install is moved to windowed once.
// Anyone who wants fullscreen ticks it again and it stays.
function migrateConfig(raw) {
  if (!raw || typeof raw !== "object") return { config: raw, migrated: false };
  if (raw.configVersion === CONFIG_VERSION) return { config: raw, migrated: false };
  return { config: { ...raw, fullscreen: false, configVersion: CONFIG_VERSION }, migrated: true };
}

// Where the kiosk goes when it opens, or null when it has no server yet.
function startUrl(config) {
  if (!config || !isOrigin(config.server)) return null;

  let path = START_PAGES.rooms;
  if (config.startPage === "last" && config.lastPath) path = config.lastPath;
  else if (START_PAGES[config.startPage]) path = START_PAGES[config.startPage];

  return `${config.server}${path}`;
}

// What saving the setup form produces. The remembered page belongs to a
// server, so it is dropped when the server changes - a room id from one server
// means nothing on another.
function applySetup(current, form) {
  const normalized = normalizeServer(form && form.server);
  if (!normalized.ok) return normalized;

  const sameServer = current && current.server === normalized.origin;
  const lastPath = normalized.path || (sameServer ? current.lastPath : null);

  return {
    ok: true,
    config: sanitizeConfig({
      server: normalized.origin,
      startPage: form.startPage,
      lastPath,
      fullscreen: form.fullscreen,
      keepAwake: form.keepAwake,
      // The setup form does not show the screens; saving it must not forget them.
      screens: current && current.screens,
    }),
  };
}

// --- choosing a room ----------------------------------------------------------
//
// The rooms come from the server at the moment of choosing - never from this
// file - so a room added, renamed or removed on the server shows up here with
// no change to the kiosk.

// A room's console page, or null for an id that could not be one.
function consolePath(roomId) {
  if (typeof roomId !== "string" || !roomId || roomId.length > 200) return null;
  return `/index.html?room=${encodeURIComponent(roomId)}`;
}

// The server's list-rooms reply, reduced to what the setup page shows. Every
// field is re-typed here rather than passed through: the setup page has the
// kiosk bridge, so nothing from the network reaches it unchecked.
function roomChoices(reply) {
  const rooms = reply && Array.isArray(reply.rooms) ? reply.rooms : [];
  return rooms
    .filter((room) => room && consolePath(room.id))
    .map((room) => {
      const timer = room.timer || {};
      let state = "idle";
      if (timer.isRunning) state = "running";
      else if (room.introPlaying) state = "intro";
      return {
        id: String(room.id),
        name: typeof room.name === "string" && room.name.trim() ? room.name : String(room.id),
        state,
        time: typeof timer.timeString === "string" ? timer.timeString : "",
      };
    });
}

// What picking a room in setup saves: the form's server and preferences, with
// this room's console as the page to reopen. The start page becomes "where it
// was last", because a screen someone has just made a room's console should
// come back as that room's console.
function applyRoomChoice(current, form, roomId) {
  const path = consolePath(roomId);
  if (!path) return { ok: false, error: "That room could not be opened." };

  const result = applySetup(current, { ...form, startPage: "last" });
  if (!result.ok) return result;

  const config = sanitizeConfig({ ...result.config, lastPath: path });
  return { ok: true, config, url: `${config.server}${path}` };
}

// Whether the sign-in page that answered is actually ScreenGOD. Older builds
// were called Screen Human, and the product name changed in 1.8.0.
function looksLikeScreenGod(html) {
  return /ScreenGOD|ScreenGod|Screen Human/.test(String(html || ""));
}

module.exports = {
  CONFIG_VERSION,
  DEFAULT_PORT,
  START_PAGES,
  normalizeServer,
  isOrigin,
  isServerUrl,
  isDisplayUrl,
  rememberablePath,
  sanitizeConfig,
  migrateConfig,
  startUrl,
  applySetup,
  consolePath,
  roomChoices,
  applyRoomChoice,
  looksLikeScreenGod,
};
