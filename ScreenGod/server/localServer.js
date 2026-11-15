const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { promisify } = require("util");
const { WebSocketServer, WebSocket } = require("ws");

const { getOrCreateThumbnail } = require("../thumbnailLoader.js");
const clueHandlers = require("../ipc/clueHandlers.js");
const mediaHandlers = require("../ipc/mediaHandlers.js");
const haHandlers = require("../ipc/haHandlers.js");
const lightHandlers = require("../ipc/lightHandlers.js");
const plugHandlers = require("../ipc/plugHandlers.js");
const cameraHandlers = require("../ipc/cameraHandlers.js");
const cameraRecorder = require("../camera/cameraRecorder.js");
const { serveRangeFile } = require("./rangeFile.js");
const { HomeAssistantPtz } = require("../camera/homeAssistantPtz.js");
const { CameraControlsDirectory } = require("../camera/homeAssistantCameraControls.js");
const { CameraPresence } = require("../camera/cameraPresence.js");
const relayHandlers = require("../ipc/relayHandlers.js");
const sessionHandlers = require("../ipc/sessionHandlers.js");
const inventoryHandlers = require("../ipc/inventoryHandlers.js");
const issueHandlers = require("../ipc/issueHandlers.js");
const todoHandlers = require("../ipc/todoHandlers.js");
const backupHandlers = require("../ipc/backupHandlers.js");
const { buildSettingsHandlers } = require("../ipc/settingsHandlers.js");
const agentHandlers = require("../ipc/agentHandlers.js");
const backupScheduler = require("../backup/backupScheduler.js");
const displayHub = require("./displayHub.js");
const roomRegistry = require("./roomRegistry.js");
const { mediaUrl } = require("./mediaUrl.js");
const { DOCUMENT_CATEGORIES } = require("./room.js");
const roomTheme = require("./roomTheme.js");
const languages = require("./languages.js");
const roomTimer = require("./roomTimer.js");
const auth = require("./auth.js");
const pendingChanges = require("./pendingChanges.js");
const updater = require("./updater.js");
// Hosted demo mode (demo/demoMode.js): every hook below is a no-op unless
// DEMO_MODE=1, so a normal start behaves exactly as it did.
const demoMode = require("../demo/demoMode.js");
const { buildDemoCameraChannels } = require("../demo/demoChannels.js");

// Phase 1 proved the HTTP+WebSocket transport, running ALONGSIDE the existing
// Electron IPC path (not replacing it). Binds to localhost only - no
// authentication yet. See PLAN.md Phase 4 for the hard requirement to add
// auth before any LAN/remote rollout.
//
// PLAN.md Phase 2: every request and every socket is now scoped to a room.
// - HTTP media URLs are /media/<roomId>/<path>, resolved inside that room's
//   own folder (rooms are fully isolated - see server/room.js).
// - WS clients declare their room at connect time (?room=<id>), and may
//   override it per message via a `room` field on the envelope.
// - Clients that send no room at all fall back to the active room, so Phase 1
//   clients keep working unchanged.

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  // PDF.js ships as ES modules. Without this the extension falls through
  // to application/octet-stream, and because serveFile also sends
  // X-Content-Type-Options: nosniff the browser refuses to execute it -
  // the viewer then fails with nothing useful in the console.
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".ttf": "font/ttf",
  ".mp4": "video/mp4",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".pdf": "application/pdf",
};

// Only these root-level files and top-level directories are servable -
// deliberately not a generic static server over the whole app folder
// (which would also expose node_modules, package.json, .env, etc).
//
// Phase C5 adds vendor/mediamtx/reader.js as an EXACT path, not as another
// entry in STATIC_ROOT_DIRS: vendor/mediamtx also holds the MediaMTX binaries,
// which have no business being downloadable.
const STATIC_ROOT_FILES = [
  "index.html",
  "secondWindow.html",
  "haAutomiser.html",
  "rooms.html",
  // The Rooms page's "Edit hints" - one clue file's board, not live.
  "hints.html",
  "login.html",
  "command.html",
  "inventory.html",
  "leaderboard.html",
  "webShim.js",
  "vendor/mediamtx/reader.js",
  // PWA. sw.js must be served from the root or its scope cannot cover the
  // whole app - a worker at /js/sw.js only controls /js/.
  "manifest.webmanifest",
  "sw.js",
];
const STATIC_ROOT_DIRS = ["styles", "clues_section", "control_section", "automation", "assets"];

// Whole subtrees that are servable. vendor/pdfjs earns this where
// vendor/mediamtx above deliberately does not, and the difference is what else
// shares the folder: vendor/pdfjs holds nothing but PDF.js web assets, while
// vendor/mediamtx also holds the MediaMTX binaries. PDF.js fetches its worker
// and its sixteen font files itself, at paths it chooses, so listing them one
// by one would be a list that breaks silently on the next upgrade.
const STATIC_ROOT_PREFIXES = ["vendor/pdfjs/"];

function resolveStaticFile(appRootPath, urlPath) {
  let rel = decodeURIComponent(urlPath.split("?")[0]);
  if (rel === "/") rel = "/index.html";
  rel = rel.replace(/^\/+/, "");

  // Refuse traversal BEFORE consulting the allowlist, because the allowlist
  // only ever looks at the FIRST segment. decodeURIComponent above turns "%2F"
  // back into a separator, so a request for "/styles/..%2F.env" arrives here as
  // "styles/../.env": the first segment is an allowlisted directory, and
  // path.join() then walks it straight back up to the very file this list
  // exists to hide. The containment check below does not catch it either - the
  // .env really is inside the app folder. Nothing legitimate needs "..".
  //
  // Backslash is rejected for the same reason on Windows, which is where this
  // ships: there path.join treats "styles\..\.env" as an escape too, and it
  // would sail past a check that only split on "/".
  if (rel.includes("\\")) return null;
  const segments = rel.split("/");
  if (segments.includes("..") || segments.includes(".")) return null;

  const topSegment = segments[0];
  const allowed =
    STATIC_ROOT_FILES.includes(rel) ||
    STATIC_ROOT_DIRS.includes(topSegment) ||
    STATIC_ROOT_PREFIXES.some((prefix) => rel.startsWith(prefix));
  if (!allowed) return null;

  const resolved = path.join(appRootPath, rel);
  if (!resolved.startsWith(appRootPath + path.sep) && resolved !== appRootPath) return null;
  return resolved;
}

// Resolves `candidate` and confirms it really is inside `roomFolder`.
//
// The lexical `startsWith` check alone is NOT enough: a symlink inside a room
// folder satisfies it while pointing anywhere on disk (verified - a symlink to
// /etc/hosts was served through /media/). fs.realpathSync resolves symlinks on
// both sides, so the comparison is between real locations. Returns null if the
// path escapes, does not exist, or cannot be read.
function containedRealPath(roomFolder, candidate) {
  if (!candidate.startsWith(roomFolder + path.sep)) return null;

  try {
    const realRoot = fs.realpathSync(roomFolder);
    const realTarget = fs.realpathSync(candidate);
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) return null;
    return realTarget;
  } catch {
    // Missing file, broken symlink, or no permission - all are a 404 here.
    return null;
  }
}

// /media/<roomId>/<relative path> -> absolute path inside that room's folder.
// Returns null for an unknown room or anything that escapes the room folder.
function resolveMediaFile(urlPath) {
  const rel = decodeURIComponent(urlPath.split("?")[0]).replace(/^\/media\/?/, "");
  if (!rel) return null;

  const segments = rel.split("/");
  const roomId = segments.shift();
  const room = roomRegistry.getRoom(roomId);
  if (!room) return null;

  const relativePath = segments.join("/");
  if (!relativePath) return null;

  return containedRealPath(room.folderPath, path.join(room.folderPath, relativePath));
}

// Same containment requirement as the HTTP route: this feeds a client-supplied
// path straight to sharp. Unguarded, `get-thumbnail-path` with a traversal read
// an image from outside the room, wrote a downscaled copy INTO the room's
// thumbnails folder, and returned a servable URL for it - i.e. arbitrary image
// exfiltration. Returns null if the path escapes the room.
function mediaUrlToAbsolute(mediaUrl, room) {
  const rel = decodeURIComponent(String(mediaUrl).replace(/^\/media\//, ""));
  const segments = rel.split("/");
  // Tolerate both "/media/<roomId>/x.png" and a bare "x.png".
  if (segments[0] === room.id) segments.shift();

  return containedRealPath(room.folderPath, path.join(room.folderPath, segments.join("/")));
}

function absoluteToMediaUrl(absolutePath, room) {
  return mediaUrl(room, path.relative(room.folderPath, absolutePath));
}

// ---------------------------------------------------------------------------
// Uploads (PLAN.md: replaces the native file dialog, which cannot work over the
// web transport - a remote operator has no file picker on the server PC).
//
// Deliberately a raw-body POST rather than multipart/form-data: the browser can
// send a File as the request body directly, which streams to disk with no
// parser and no whole-file-in-memory step. A room's intro video can be large.
// ---------------------------------------------------------------------------

const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;

// A translation travels as text over the socket (add-language), not through
// /upload. Real ones are ~20 KB; this only stops a mis-picked video.
const MAX_TRANSLATION_BYTES = 5 * 1024 * 1024;

// Only media (plus .json for clue/translation files). This allowlist is a
// SECURITY control, not a convenience: room folders are served from /media/ on
// the same origin as the control page, so an uploaded .html or .js would be
// stored XSS with a direct path to controlling every room.
const UPLOADABLE_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp",
  ".mp4", ".mp3", ".wav", ".ogg", ".m4a",
  ".json",
]);

// Staff documents (training material, room reset guides). A SEPARATE allowlist
// from UPLOADABLE_EXTENSIONS on purpose - this is the only place .pdf is
// accepted, so a PDF can never be uploaded into the room folder proper and end
// up in the media picker.
//
// .pdf is safe to add where .html and .docx are not. The stored-XSS risk above
// is about a file the browser executes AS the control page's origin: an .html
// upload becomes a same-origin document with full access to every room. A PDF
// is handed to the browser's built-in viewer, which runs any embedded script in
// its own isolated context with no reach into the embedding document.
//
// Two layers back that up: the extension check above means an .html or .js file
// never reaches the documents folder in the first place, and serveFile sends an
// exact Content-Type with nosniff so a browser cannot decide a stored file is
// really something executable. Images need none of this; they are inert.
//
// The viewer iframe carries no `sandbox` attribute: Chromium implements the PDF
// viewer as an internal extension that relies on scripting, so a restrictive
// sandbox risks breaking rendering for no gain over the two layers above. That
// tradeoff is a judgement call, not a measurement - if it is ever revisited,
// test that PDFs still render in BOTH the Electron window and a browser tab.
const DOCUMENT_EXTENSIONS = new Set([
  ".pdf",
  ".png", ".jpg", ".jpeg", ".gif", ".webp",
]);

// What each media slot in the console will accept. Narrower than
// UPLOADABLE_EXTENSIONS on purpose: the upload endpoint takes anything a room
// might hold, but offering a .png in the Music picker only invites a silent
// failure on the display client.
//
// Sound is still menu-only - see the menu audit in PLAN.md. Wallpaper is the
// players' display background, set from the Rooms page's "Room setup"
// (get-room-wallpaper / set-room-wallpaper). Same images the console's
// "Browse Image" accepts (webShim.js pickAndUploadImage).
const MEDIA_KIND_EXTENSIONS = {
  music: new Set([".mp3", ".wav", ".ogg", ".m4a"]),
  video: new Set([".mp4"]),
  wallpaper: new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]),
};

// The event each slot broadcasts when it changes. The display client plays the
// file; control panels update their label.
const MEDIA_KIND_CHANNEL = {
  music: "music-selected",
  video: "video-selected",
  wallpaper: "wallpaper-selected",
};

const WINDOWS_RESERVED_STEM = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

// Channels that may NOT be redirected to another room by the message envelope.
//
// A message can carry `room` to target a room the socket is not connected to -
// the Rooms admin page needs that to administer rooms from one place. But it
// applied to every channel, so any authenticated control client could drive any
// room's LIVE GAME: a console connected to one room was able to take ten
// minutes off another room's clock mid-play.
//
// These channels change what players are experiencing right now, or move a
// physical camera, so they are pinned to the room the connection actually
// belongs to. Administrative and read-only channels keep the override.
// Changing what a room IS, as opposed to running one. Refused outright without
// the admin password (server/auth.js) - there is no sensible "propose" for
// creating a room or pointing a machine at a different one.
//
// Deliberately NOT here: everything that runs a game - timer, hints, clue
// state, camera viewing and PTZ, history, documents, volumes. Cameras' own
// CONFIGURATION is here because it holds credentials and is not something a
// shift needs to touch.
//
// reorder-cameras is the exception that proves that rule, and it used to be on
// this list by association with the other camera channels. It carries no
// credentials and defines nothing: its whole payload is a list of camera ids
// the room already has, and the only thing it changes is which order the wall
// is drawn in on the operator's own screen. Dragging a tile is how a GM makes
// the wall match the room in front of them, mid-shift, and asking for the
// admin password to do it was friction protecting nothing. It is pinned to the
// connected room instead - see ROOM_LOCKED_CHANNELS.
//
// A refusal here is not a dead end. Both the Rooms page and the console turn a
// `needsAdmin` reply into a password prompt and retry the same call, so an
// admin standing at any console can do the thing immediately. That is the
// difference between this list and PROPOSAL_CHANNELS below: these actions are
// small, immediate and easily judged on the spot ("play this video tonight"),
// so waiting on a queue would be friction for no benefit. Authoring a clue
// board is not that, and stays a proposal.
const ADMIN_ONLY_CHANNELS = new Set([
  "create-room",
  "set-room-description",
  "set-active-room",
  "create-clue-file",
  "assign-clue-file",
  "save-clue-file-settings",
  "add-language",
  "assign-room-media",
  // assign-room-media's wallpaper slot, for the Rooms page, which names the
  // room rather than being connected to one.
  "set-room-wallpaper",
  // The per-room Special effects switch (Rooms page, Room setup).
  "set-room-special-effects",
  // Room setup's Reset lights. Takes any room by id, like the switch above.
  "reset-room-lights",
  // save-camera is deliberately NOT here: adding and editing a room's cameras
  // is a Game Master job, the same as deleting one (see PROPOSAL_CHANNELS).
  // The password travels in only - nothing in the camera API returns it - so
  // opening the channel exposes no stored credential. It is pinned to the
  // sender's own room in ROOM_LOCKED_CHANNELS instead.
  "restart-camera-service",
  "save-ha-links",
  // Which Home Assistant bulbs a room may touch at all. The saved list IS the
  // allow-list light-set checks against, so writing it is the same class of
  // statement as save-ha-links: it defines what the console can reach, not
  // what it does tonight. Switching and dimming stay open to the operator.
  "save-room-lights",
  // Same for the room's smart plugs: plugs.json is plug-set's allow-list.
  "save-room-plugs",
  "list-pending",
  "get-pending",
  "approve-pending",
  "reject-pending",
  // Stops a game in a room the caller is not in, with a team still inside it.
  // An operator ends their own room's game from that room's console, where
  // they can see what they are ending; doing it to someone else's room from
  // the office is an admin act.
  "force-end-game",
  // Reporting only, and still admin-only: it names the release repo and the
  // exact build this venue runs, and it is read beside the button that will
  // one day restart the place.
  "update-status",
  "update-check",
  // Downloads a release, closes ScreenGod and replaces its exe. Never from an
  // operator: this ends every game on every console connected to the venue.
  "update-install",
  // Permanently destroys the journal record of a game that was already
  // played - sessionStore.js's own header explains why that record cannot be
  // re-derived from anywhere once it's gone. A Game Master runs games; an
  // admin is the one who edits the permanent record of games already run.
  "delete-session",
  // Permanently removes a troubleshooting report, the same class of act as
  // delete-session: a GM works the issue list, an admin edits the permanent
  // record. resolve-issue and unresolve-issue are deliberately NOT here -
  // resolving keeps the record, and, like every inventory channel, they are
  // left open to the operator at the console.
  "delete-issue",
  // No inventory channel is in this list - see the note below it.
  // Backups. Saving settings names the folder the zips go to and how
  // many copies survive; running one reads the whole data folder, .env
  // included, and drops a zip somewhere. Both are venue-wide statements, not
  // running-a-room actions. Reading the status is deliberately open: the
  // card is the only place anyone learns a backup has been failing.
  "backup-save-settings",
  "backup-run-now",
  // Overwrites the venue's live data with an older copy and restarts the
  // app. The most consequential button on the page after update-install,
  // and gated the same way.
  "backup-restore",
  // The Settings tab (ipc/settingsHandlers.js). Reading is gated too, unlike
  // backup-status: it names the Home Assistant host, the way into every bulb
  // and camera in the venue. Saving repoints Home Assistant for every room
  // at once, mid-game included.
  "settings-get",
  "settings-test-ha",
  "settings-save-ha",
  "settings-reset-ha",
  // Which repo the venue installs its exe from, and the token that reads it.
  // Pointing it somewhere else is choosing what update-install would run.
  "settings-test-update",
  "settings-save-update",
  "settings-reset-update",
  // The Base44 key spends the venue's quota, and the agent fields decide
  // whose SOPs answer the staff.
  "settings-test-agent",
  "settings-save-agent",
  "settings-reset-agent",
  // Opens the camera streams - live video and microphone audio of players -
  // to the network or closes them, and restarts every room's camera wall.
  "settings-save-camera-stream",
  "settings-reset-camera-stream",
  // How the server PC boots: hidden, with every relay re-asserted, and
  // whether a guest window opens. Venue-wide consequences at the next start.
  "settings-save-startup",
  "settings-reset-startup",
]);

// DELIBERATELY NOT ADMIN-ONLY: every inventory channel - "add-inventory-item",
// "update-inventory-item" and "delete-inventory-item" included.
//
// Inventory is the operational half of running the venue and the half that
// only works if it is kept current: a GM resetting a room finds the padlock
// jammed, marks it broken, and moves on; a delivery arrives and whoever signs
// for it adds the spares; a snapped hasp goes in the bin and off the list.
// Making any of that ask for the admin password would mean the honest answer
// to "did anyone log it?" is usually no, and an inventory nobody maintains is
// worse than none - it reads as authoritative while being wrong. Same
// reasoning as "reorder-cameras" (see the comment above this list): small,
// immediate, easily judged on the spot, and protecting nothing by being gated.
//
// Adding and deleting used to be gated on the grounds that they change WHAT
// THE VENUE OWNS rather than the state of a thing already on the list. In
// practice that meant the list only changed when an admin happened to be
// standing there, so it drifted. The event log in analytics/inventoryService.js
// still records every quantity, minimum and status transition and survives the
// item's deletion, so the history of a prop is kept either way.

// Generous - a room's story runs to a few paragraphs - but bounded, because it
// is written into config.json and sent with every list-rooms reply.
const MAX_ROOM_DESCRIPTION_CHARS = 10000;

// Actions an operator may START but not COMPLETE. Without the admin password
// these become proposals (server/pendingChanges.js) rather than refusals: a
// Game Master who spots a typo mid-shift should be able to fix it and have the
// work kept, just not have it become the room's reality unreviewed.
// A save-clues payload: the plain board a console sends, or `{ containers,
// fileName }` from hints.html editing a named clue file (webShim saveClues).
function clueSavePayload(data) {
  if (Array.isArray(data)) return { containers: data, fileName: null };
  if (data && typeof data === "object" && Array.isArray(data.containers)) {
    return { containers: data.containers, fileName: data.fileName || null };
  }
  return { containers: data, fileName: null };
}

// A clue file name a client asked for, checked: a .json in the room's own
// folder that exists. Null for anything else.
function resolveClueFile(room, fileName) {
  const safe = sanitiseClueFileName(fileName, room);
  if (!safe) return null;
  const full = containedRealPath(room.folderPath, path.join(room.folderPath, safe));
  return full && fs.existsSync(full) ? safe : null;
}

// The "clues-changed" notice. `live` says whether the saved file is the one
// the room is playing: a console only cares about that one, while an edit tab
// (hints.html) cares about its own file whatever the room is playing.
function cluesChangedNotice(room, fileName) {
  return { fileName, live: fileName === room.loadConfig().lastOpenedFile };
}

const PROPOSAL_CHANNELS = {
  // The file is pinned NOW - the one being edited, or the one the room is
  // playing - so approving later writes the board where it was made.
  "save-clues": (room, args) => {
    const { containers, fileName } = clueSavePayload(args[0]);
    const target = (fileName && resolveClueFile(room, fileName)) || room.loadConfig().lastOpenedFile || null;
    return {
      kind: "clues",
      summary: target ? `Clue board for ${room.name} (${target})` : `Clue board for ${room.name}`,
      payload: containers,
      fileName: target,
    };
  },
  "delete-media": (room, args) => ({
    kind: "delete-media",
    summary: `Delete media "${args[1]}"`,
    payload: { roomId: args[0], fileName: args[1] },
  }),
  // delete-camera is deliberately NOT here. It used to propose like the other
  // deletions above, but a camera is room hardware, not shift-facing content -
  // there is nothing for an admin to review that the "Delete?" confirm in
  // control_section/cameraSettings.js hasn't already covered. It goes straight
  // through cameraHandlers.deleteCamera instead (see the dispatch table below).
  "delete-document": (room, args) => ({
    kind: "delete-document",
    summary: `Delete document "${args[2]}" (${args[1]})`,
    payload: { roomId: args[0], category: args[1], fileName: args[2] },
  }),
};

const ROOM_LOCKED_CHANNELS = new Set([
  // live game state
  "timer-command",
  "end-reset-now",
  "clue-state",
  "save-clues",
  "to-second-window",
  "to-main-window",
  "display-ready",
  "save-volumes",
  // physically steers a camera in a room
  "camera-ptz",
  // A camera's own settings: its siren, speaker and microphone act on the
  // players in the room, so the same pin as camera-ptz.
  "camera-setting-set",
  // Going to a preset points a camera, exactly as camera-ptz does.
  "camera-preset",
  // Starts and stops a recording of a camera in that room.
  "camera-recording",
  // Lists only the connected room's recordings.
  "camera-recordings-list",
  // Deletes a file from the connected room's recordings only.
  "camera-recording-delete",
  // Switches a real bulb in front of the players. Same reasoning as camera-ptz:
  // an operator changes the room they are standing in, not one down the hall.
  "light-set",
  // Starts or stops a bulb's saved effect (the thunder button). Same pin as
  // light-set.
  "light-effect",
  // The Sounds panel: starts and stops a looping sound on the connected room's
  // display, and reads which are playing. Same pin as light-effect.
  "sfx-toggle",
  "sfx-state",
  "sfx-enabled",
  // The Cleaning button: every light in the room to 100% and back. Same pin
  // as light-set.
  "light-cleaning",
  // The Mine lights button: the room's plain bulbs flicker until pressed
  // again. Same pin as light-cleaning.
  "light-mine",
  // Switches a smart plug that powers a mechanism in the room. Same pin as
  // light-set.
  "plug-set",
  // Rearranges a room's camera wall. Not a live-game channel, but it stopped
  // being admin-only (see ADMIN_ONLY_CHANNELS), and the room override was only
  // ever safe there because an admin was holding it. Any operator can send this
  // now, so pin it: a GM rearranges the wall of the room they are looking at,
  // not one down the corridor that another GM is mid-game on. The only caller
  // is that room's own console (control_section/cameras.js), so nothing needs
  // the override.
  "reorder-cameras",
  // Adding, editing and deleting a camera left the admin gate for the same
  // reason and get the same pin: the only caller is the Cameras window in a
  // room's own console (control_section/cameraSettings.js).
  "save-camera",
  "delete-camera",
  "history-record",
  "history-clear",
  "assign-room-media",
  "end-result-shown",
]);

// A room's own bookkeeping. These are not media and not clue files: they must
// never be listed as either, assigned, uploaded over, or deleted from the
// admin UI. `cameras.json` in particular holds the room's camera identities -
// deleting it silently un-defines every camera in that room.
const ROOM_SYSTEM_FILES = new Set([
  "config.json",
  "cameras.json",
  "active-room.json",
  // The room's Home Assistant bulbs, and light-set's allow-list.
  "lights.json",
  // The room's smart plugs, and plug-set's allow-list.
  "plugs.json",
]);

// The Thunder light effect's sound, played on the room display
// (control_section/secondWindow.js, "light-effect-sound"). `fileName` is
// already a bare name (ipc/lightHandlers.js sanitiseThunder); the checks here
// are the ones only the server can make, worded for the GM who pressed it.
function thunderSoundFor(room) {
  return {
    play(fileName) {
      if (room.displayClients.size === 0) {
        throw new Error("The room display is not connected, so the thunder cannot play.");
      }
      if (!fs.existsSync(path.join(room.folderPath, fileName))) {
        throw new Error(`${fileName} is not in this room's media. Upload it to the room first.`);
      }
      displayHub.toDisplay("light-effect-sound", { action: "play", url: mediaUrl(room, fileName) }, room);
    },
    stop() {
      displayHub.toDisplay("light-effect-sound", { action: "stop" }, room);
    },
  };
}

// The Sounds panel's effects (ipc/mediaHandlers.js, which also hands the
// display their URLs to preload). The client sends a key, never a path: the
// file is looked up there, so only these four shipped files can ever be played.
const { SOUND_EFFECTS, soundEffectUrl } = mediaHandlers;

// Which effects each room is playing, so the panel can show it. In memory
// only; a display that reconnects starts silent, which sfxPlaying() accounts for.
const playingSoundEffects = new WeakMap();

function sfxPlaying(room) {
  // No display, nothing is playing, whatever was last sent.
  if (room.displayClients.size === 0) playingSoundEffects.delete(room);
  return playingSoundEffects.get(room) || new Set();
}

// Silences every effect the room's display is playing. Sound only - no light
// is touched. For Special effects being switched off.
function stopAllSfx(room) {
  const playing = sfxPlaying(room);
  for (const name of [...playing]) displayHub.toDisplay("sfx", { action: "stop", name }, room);
  playing.clear();
}

// Special effects switched off - by the Rooms page or by a clue file without
// them: silence the sounds, end every light effect and set the room's lights
// that are on to normal white at 100% (lightHandlers.normaliseRoomLights), so
// a room moved off a Halloween file is plainly lit.
function endSpecialEffects(room, haClient) {
  stopAllSfx(room);
  lightHandlers.normaliseRoomLights(haClient, room).then(
    ({ lights }) => {
      if (lights.length) console.log(`[room:${room.id}] Special effects off: ${lights.join(", ")} set to normal at 100%`);
    },
    (error) => console.error(`[room:${room.id}] Lights could not be set back to normal:`, error.message)
  );
}

// Whether this server may start Mine lights by itself - set by
// startLocalServer from its autoMineLights (lightHandlers.mineAutoStartAllowed).
let mineAutoStartOn = false;

// After a clue file's record is applied (roomTheme.applyClueFileSettings):
// the consequences roomTheme cannot reach from there. Special effects off ends
// them; on starts Mine lights on the bulbs already on, on the server PC only -
// the same rule as a bulb switched on.
function afterClueFileSettings(room, applied, haClient, { autoMineLights = mineAutoStartOn } = {}) {
  if (!applied) return;
  if (applied.changed.special_effects === false) endSpecialEffects(room, haClient);
  if (applied.changed.special_effects === true && autoMineLights) {
    lightHandlers
      .startMineOnLitBulbs(haClient, room)
      .catch((error) => console.error(`[room:${room.id}] Mine lights could not start:`, error.message));
  }
}

// Configure saved: running effects follow the new settings now
// (lightHandlers.applyLightSettings) - a bulb with Flicker unticked stops
// flickering and is put back. A bulb ticked again that is already on joins the
// flicker, on the server PC only, as afterClueFileSettings does.
function afterLightsSaved(room, haClient, { autoMineLights = mineAutoStartOn } = {}) {
  lightHandlers
    .applyLightSettings(haClient, room)
    .then((removed) => {
      if (removed.length) console.log(`[room:${room.id}] Mine lights: ${removed.join(", ")} taken out in Configure`);
      if (autoMineLights) return lightHandlers.startMineOnLitBulbs(haClient, room);
      return null;
    })
    .catch((error) => console.error(`[room:${room.id}] Lights could not follow Configure:`, error.message));
}

function sfxState(room) {
  return { success: true, playing: Object.keys(SOUND_EFFECTS).filter((k) => sfxPlaying(room).has(k)) };
}

function sfxToggle(room, name, action) {
  // Starting is blocked while the room's Special effects switch is off;
  // stopping is always allowed.
  if (action === "play" && !lightHandlers.specialEffectsEnabled(room)) {
    throw new Error(lightHandlers.SPECIAL_EFFECTS_OFF_MESSAGE);
  }
  if (!Object.prototype.hasOwnProperty.call(SOUND_EFFECTS, name)) {
    throw new Error("That sound is not one of the room's sound effects.");
  }
  const playing = sfxPlaying(room);
  if (action === "play") {
    if (room.displayClients.size === 0) {
      throw new Error("The room display is not connected, so the sound cannot play.");
    }
    // One effect at a time: starting this one stops any other that is playing,
    // here and on the display, so the panel repaints with only this one lit.
    for (const other of playing) {
      if (other !== name) displayHub.toDisplay("sfx", { action: "stop", name: other }, room);
    }
    playing.clear();
    playing.add(name);
    displayHub.toDisplay(
      "sfx",
      { action: "play", name, url: soundEffectUrl(name) },
      room
    );
  } else if (action === "stop") {
    playing.delete(name);
    displayHub.toDisplay("sfx", { action: "stop", name }, room);
  } else {
    throw new Error("Unknown sound action.");
  }
  playingSoundEffects.set(room, playing);
  return sfxState(room);
}

function isRoomSystemFile(name, room) {
  const lower = String(name).toLowerCase();
  if (ROOM_SYSTEM_FILES.has(lower)) return true;
  const haLinksFile = (room.loadConfig().haLinksFile || "ha-links.json").toLowerCase();
  return lower === haLinksFile;
}

function sendJson(res, statusCode, body) {
  if (res.headersSent) return;
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

// Never hand a raw fs error to a client: the message carries the absolute path
// of the server's data folder, and these handlers are reachable from the LAN
// once Phase 4 lands. The full error goes to the server log; the client gets
// the errno, which is diagnostic without disclosing anything.
function safeFailure(room, action, error) {
  console.error(`[room:${room ? room.id : "?"}] ${action} failed:`, error);
  return { success: false, error: `${action} failed (${error.code || "unexpected error"})` };
}

// Returns a safe bare filename, or null. Never returns anything with a
// directory part - the result is always joined onto the room folder and then
// re-checked with containedRealPath().
function safeRoomFileName(raw, room, allowedExtensions) {
  if (typeof raw !== "string") return null;

  const trimmed = raw.trim();
  const name = path.basename(trimmed);

  // basename() would silently turn "../escape.png" into "escape.png", which is
  // contained but surprising. A browser sends a bare filename, so anything
  // carrying a directory part is bogus - reject rather than rewrite it.
  if (name !== trimmed) return null;
  if (!name || name === "." || name === "..") return null;
  if (name.startsWith(".")) return null;            // no hidden files
  if (name.length > 120) return null;
  if (/[\/\\\0]/.test(name)) return null;

  const ext = path.extname(name).toLowerCase();
  if (!allowedExtensions.has(ext)) return null;

  const stem = path.basename(name, path.extname(name));
  if (!stem || WINDOWS_RESERVED_STEM.test(stem)) return null;   // unusable on Windows

  // Never let an upload clobber a room's own bookkeeping.
  if (isRoomSystemFile(name, room)) return null;

  return name;
}

// Validates a name that names a file the room ALREADY holds, as opposed to one
// a client is creating.
//
// The distinction matters and got this wrong once: safeRoomFileName() is an
// upload validator, and its rules - a 120-character cap, no Windows-reserved
// stems - exist to stop a client writing a file that is awkward or unusable
// later. Applied to a file that is already on disk they protect nothing and
// simply lock the operator out of it: the room's own intro video, a YouTube
// rip with a 140-character name, was listed by the picker and then refused by
// the assign, which is a worse failure than never offering it.
//
// What still has to hold is containment, which is checked here AND by the
// caller through containedRealPath(): no directory part, no traversal, the
// right kind of file, and never one of the room's own bookkeeping files.
function existingRoomFileName(raw, room, allowedExtensions) {
  if (typeof raw !== "string") return null;

  const trimmed = raw.trim();
  const name = path.basename(trimmed);

  if (name !== trimmed) return null;                // carries a directory part
  if (!name || name === "." || name === "..") return null;
  if (name.startsWith(".")) return null;            // no hidden files
  if (/[\/\\\0]/.test(name)) return null;

  if (!allowedExtensions.has(path.extname(name).toLowerCase())) return null;
  if (isRoomSystemFile(name, room)) return null;

  return name;
}

const sanitiseUploadName = (raw, room) => safeRoomFileName(raw, room, UPLOADABLE_EXTENSIONS);

// Clue files are the same rules, restricted to .json. This is what stopped
// `create-clue-file("..")` from producing a hidden file literally named
// "...json" and assigning it as the room's clue file.
const CLUE_FILE_EXTENSIONS = new Set([".json"]);
const sanitiseClueFileName = (raw, room) => safeRoomFileName(raw, room, CLUE_FILE_EXTENSIONS);

const sanitiseDocumentName = (raw, room) => safeRoomFileName(raw, room, DOCUMENT_EXTENSIONS);

// "clue.png" -> "clue-2.png" -> "clue-3.png" ... used by the clue-image picker,
// where an operator adding a second photo of the same name should not have to
// stop and rename it.
function uniqueName(folder, fileName) {
  const ext = path.extname(fileName);
  const stem = path.basename(fileName, ext);

  let candidate = fileName;
  let n = 2;
  while (fs.existsSync(path.join(folder, candidate))) {
    candidate = `${stem}-${n}${ext}`;
    n += 1;
  }
  return candidate;
}

// POST /upload/<roomId>?name=<file>&onExists=error|overwrite|rename
//                       [&category=training|reset]
//
// `category` switches the destination to that room's documents folder and the
// name to the document allowlist. The client sends a category NAME, never a
// path: room.documentCategoryFolder() is the only thing that turns it into a
// folder, and it accepts nothing outside DOCUMENT_CATEGORIES. That keeps the
// rule safeRoomFileName() already enforces - a client can never contribute a
// directory part to a path on this server.
function handleUpload(req, res, urlPath) {
  const url = new URL(urlPath, "http://localhost");
  const roomId = decodeURIComponent(url.pathname.replace(/^\/upload\/?/, ""));
  const room = roomRegistry.getRoom(roomId);
  if (!room) return sendJson(res, 404, { success: false, error: `Unknown room: ${roomId}` });

  const category = url.searchParams.get("category");
  const isDocument = category !== null;

  if (isDocument && !room.documentCategoryFolder(category)) {
    return sendJson(res, 400, { success: false, error: `Unknown document category: ${category}` });
  }

  const fileName = isDocument
    ? sanitiseDocumentName(url.searchParams.get("name"), room)
    : sanitiseUploadName(url.searchParams.get("name"), room);

  if (!fileName) {
    return sendJson(res, 400, {
      success: false,
      error: isDocument
        ? "Unsupported or unsafe file name. Allowed: .pdf and images"
        : "Unsupported or unsafe file name. Allowed: images, audio, video, .json",
    });
  }

  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES) {
    return sendJson(res, 413, { success: false, error: "File exceeds the upload limit" });
  }

  room.ensureFolder();

  // Everything below works against targetFolder, which is inside the room
  // folder either way, so the containment check at the end is unchanged.
  const targetFolder = isDocument ? room.ensureDocumentFolder(category) : room.folderPath;
  const urlFolder = isDocument ? `documents/${category}/` : "";

  const onExists = url.searchParams.get("onExists") || "error";
  let targetName = fileName;

  if (fs.existsSync(path.join(targetFolder, fileName))) {
    if (onExists === "rename") targetName = uniqueName(targetFolder, fileName);
    else if (onExists !== "overwrite") {
      return sendJson(res, 409, { success: false, error: `${fileName} already exists`, exists: true });
    }
  }

  // Write to a temp file and rename on success, so an aborted upload can never
  // leave a half-written file that looks usable. Same folder as the target so
  // the rename stays on one filesystem and is therefore atomic.
  const tempPath = path.join(
    targetFolder,
    `.upload-${Date.now()}-${Math.random().toString(16).slice(2)}.part`
  );

  const out = fs.createWriteStream(tempPath);
  let received = 0;
  let failed = false;

  const fail = (code, message) => {
    if (failed) return;
    failed = true;
    out.destroy();
    fs.rm(tempPath, { force: true }, () => {});
    sendJson(res, code, { success: false, error: message });
    req.destroy();
  };

  req.on("data", (chunk) => {
    received += chunk.length;
    if (received > MAX_UPLOAD_BYTES) fail(413, "File exceeds the upload limit");
  });
  req.on("aborted", () => fail(400, "Upload aborted"));
  out.on("error", () => fail(500, "Could not write the file"));

  out.on("finish", () => {
    if (failed) return;

    const finalPath = path.join(targetFolder, targetName);
    try {
      fs.renameSync(tempPath, finalPath);
    } catch (error) {
      return fail(500, "Could not save the file");
    }

    // Same containment requirement as every other filesystem path here.
    if (!containedRealPath(room.folderPath, finalPath)) {
      fs.rm(finalPath, { force: true }, () => {});
      return fail(400, "Rejected: resolved outside the room folder");
    }

    console.log(`[room:${room.id}] Uploaded ${urlFolder}${targetName} (${received} bytes)`);
    sendJson(res, 200, {
      success: true,
      fileName: targetName,
      url: mediaUrl(room, `${urlFolder}${targetName}`),
      size: received,
    });
  });

  req.pipe(out);
}

// GET /camera-recordings/<roomId>/<file>   (Range supported)
//
// Plays back a recording in the console's own <video>. Behind the auth gate.
// <file> is matched against a strict name pattern and must be a regular file
// directly inside that room's recordings folder (cameraRecorder.js
// resolveRecordingFile); no client string is ever used as a path.
function handleRecordingDownload(req, res, url, cameraService) {
  const parts = url.pathname.replace(/^\/camera-recordings\/?/, "").split("/");
  let roomId;
  let name;
  try {
    if (parts.length !== 2) throw new Error("shape");
    roomId = decodeURIComponent(parts[0]);
    name = decodeURIComponent(parts[1]);
  } catch {
    res.writeHead(404);
    return res.end("Not found");
  }
  const room = roomRegistry.getRoom(roomId);
  const recorder = cameraService && cameraService.recorder;
  const file = room && recorder ? cameraRecorder.resolveRecordingFile(recorder.recordingsDir(room.id), name) : null;
  if (!file) {
    res.writeHead(404);
    return res.end("Not found");
  }
  serveRangeFile(req, res, file, file.endsWith(".mp4") ? "video/mp4" : "video/webm");
}

// POST /camera-recording/<roomId>/<recordingId>[?newFile=1]   (raw body)
//
// One piece (~3s) of a Home Assistant camera's recording, made by the browser
// (MediaRecorder) and appended to the file the SERVER chose when it issued
// <recordingId> through the camera-recording channel. Behind the same auth gate
// as /upload. The id is bound to the room it was issued for, so it is worthless
// against any other room, and no client value ever becomes part of a path.
function handleRecordingChunk(req, res, url, cameraService) {
  const parts = url.pathname.replace(/^\/camera-recording\/?/, "").split("/");
  if (parts.length !== 2) return sendJson(res, 404, { success: false, error: "Not found" });

  let roomId;
  let recordingId;
  try {
    roomId = decodeURIComponent(parts[0]);
    recordingId = decodeURIComponent(parts[1]);
  } catch {
    return sendJson(res, 400, { success: false, error: "Bad request" });
  }

  const room = roomRegistry.getRoom(roomId);
  const recorder = cameraService && cameraService.recorder;
  if (!room || !recorder) return sendJson(res, 404, { success: false, stopped: true, error: "This recording has ended." });

  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > cameraRecorder.MAX_CHUNK_BYTES) {
    return sendJson(res, 413, { success: false, error: "That piece is too large." });
  }

  const pieces = [];
  let received = 0;
  let refused = false;
  req.on("data", (chunk) => {
    if (refused) return;
    received += chunk.length;
    if (received > cameraRecorder.MAX_CHUNK_BYTES) {
      refused = true;
      sendJson(res, 413, { success: false, error: "That piece is too large." });
      req.destroy();
      return;
    }
    pieces.push(chunk);
  });
  req.on("end", () => {
    if (refused) return;
    const result = recorder.appendChunk(room.id, recordingId, Buffer.concat(pieces), {
      newFile: url.searchParams.get("newFile") === "1",
    });
    sendJson(res, result.status || (result.ok ? 200 : 400), {
      success: !!result.ok,
      ...(result.stopped ? { stopped: true } : {}),
      ...(result.error ? { error: result.error } : {}),
    });
  });
  req.on("error", () => {
    if (!refused) sendJson(res, 400, { success: false, error: "Upload aborted" });
  });
}

const gzipAsync = promisify(zlib.gzip);

// Text types worth compressing. Images, audio, video, fonts and PDFs are
// already compressed, so gzip would only burn CPU for nothing.
const GZIP_EXTENSIONS = new Set([".html", ".js", ".mjs", ".css", ".json", ".svg", ".webmanifest", ".txt"]);
const GZIP_MIN_BYTES = 1024;
const GZIP_MAX_BYTES = 5 * 1024 * 1024;

// absolutePath -> { etag, buffer }. Static files are few and small, so this
// stays bounded in practice; an entry is recomputed whenever the ETag moves.
const gzipCache = new Map();

function acceptsGzip(req) {
  return /\bgzip\b/i.test(String((req && req.headers && req.headers["accept-encoding"]) || ""));
}

function etagMatches(req, etag) {
  const header = req && req.headers && req.headers["if-none-match"];
  if (!header) return false;
  if (header.trim() === "*") return true;
  // Weak comparison: ignore a W/ prefix on either side.
  const bare = (tag) => tag.trim().replace(/^W\//, "");
  return header.split(",").some((tag) => bare(tag) === bare(etag));
}

function serveFile(req, res, absolutePath) {
  // Demo mode: the venue's logo file is never sent (demo/demoMode.js).
  if (demoMode.isVenueLogo(absolutePath)) {
    absolutePath = path.join(path.dirname(absolutePath), "icon-192.png");
  }
  fs.stat(absolutePath, async (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }

    const ext = path.extname(absolutePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || "application/octet-stream";

    // Demo mode: every page carries the DEMO badge, injected here once rather
    // than edited into each page. Sent uncached and uncompressed so the badge
    // can never be skipped by a stale copy.
    if (ext === ".html" && demoMode.isDemo()) {
      fs.readFile(absolutePath, "utf8", (readError, html) => {
        if (readError) {
          res.writeHead(404);
          res.end("Not found");
          return;
        }
        let reqSearch = "";
        try {
          reqSearch = new URL(req.url || "/", "http://x").search;
        } catch {
          /* no query */
        }
        const page = demoMode.injectBadge(demoMode.debrand(html));
        const body = Buffer.from(demoMode.injectTour(page, path.basename(absolutePath), reqSearch), "utf8");
        res.writeHead(200, {
          "Content-Type": contentType,
          "Content-Length": body.length,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(body);
      });
      return;
    }

    // no-cache (not max-age): the browser may keep a copy but must revalidate
    // every time, so after an app update clients get the new code at once and
    // otherwise pay only for a 304.
    const etag = `W/"${stats.size}-${Math.floor(stats.mtimeMs)}"`;
    const cacheHeaders = { ETag: etag, "Cache-Control": "no-cache" };

    // nosniff: MIME_TYPES is authoritative here, so never let a browser second-
    // guess it. Room folders hold operator-uploaded files and are served from
    // the same origin as the control page - content sniffing is exactly how a
    // file that passed an extension allowlist gets re-interpreted as something
    // executable.
    if (etagMatches(req, etag)) {
      res.writeHead(304, { ...cacheHeaders, "X-Content-Type-Options": "nosniff" });
      res.end();
      return;
    }

    const compressible =
      GZIP_EXTENSIONS.has(ext) && stats.size >= GZIP_MIN_BYTES && stats.size <= GZIP_MAX_BYTES;
    if (compressible) {
      // Vary on every response for this file, so a cache never hands a gzip
      // body to a client that did not ask for one.
      cacheHeaders.Vary = "Accept-Encoding";
    }

    if (compressible && acceptsGzip(req)) {
      try {
        let entry = gzipCache.get(absolutePath);
        if (!entry || entry.etag !== etag) {
          entry = { etag, buffer: await gzipAsync(await fs.promises.readFile(absolutePath)) };
          gzipCache.set(absolutePath, entry);
        }
        res.writeHead(200, {
          ...cacheHeaders,
          "Content-Type": contentType,
          "Content-Encoding": "gzip",
          "Content-Length": entry.buffer.length,
          "X-Content-Type-Options": "nosniff",
        });
        res.end(entry.buffer);
        return;
      } catch {
        // Unreadable or vanished mid-request: fall through to the plain path,
        // which reports the failure the way it always has.
      }
    }

    // Audio and video elements seek with Range requests. Without them a long
    // file (a Halloween bed runs over an hour) cannot be rewound, so an element
    // told to start again from 0 - the ping button - never plays.
    if (req.headers.range && (ext === ".mp3" || ext === ".mp4" || ext === ".wav" || ext === ".ogg" || ext === ".m4a")) {
      return serveRangeFile(req, res, absolutePath, contentType);
    }

    res.writeHead(200, {
      ...cacheHeaders,
      "Content-Type": contentType,
      "Content-Length": stats.size,
      "X-Content-Type-Options": "nosniff",
    });
    fs.createReadStream(absolutePath).pipe(res);
  });
}

function redirect(res, location, extraHeaders = {}) {
  res.writeHead(302, { Location: location, ...extraHeaders });
  res.end();
}

// POST /login with `token=<passphrase>` (form-encoded). On success the browser
// gets the session cookie and is sent on to where it was headed.
function handleLogin(req, res) {
  let body = "";
  let tooBig = false;

  req.on("data", (chunk) => {
    body += chunk;
    if (body.length > 4096) {
      tooBig = true;
      req.destroy();
    }
  });

  req.on("end", () => {
    if (tooBig) return;

    const form = new URLSearchParams(body);
    const supplied = form.get("token");
    // Only same-origin paths - never redirect to somewhere a caller supplied.
    const next = form.get("next");
    const target = next && next.startsWith("/") && !next.startsWith("//") ? next : "/rooms.html";

    if (!auth.verifyToken(supplied)) {
      return redirect(res, `/login.html?error=1&next=${encodeURIComponent(target)}`);
    }

    redirect(res, target, {
      "Set-Cookie": auth.sessionCookieHeader({ secure: Boolean(req.socket.encrypted) }),
    });
  });
}

// What a browser may fetch before signing in - see handleHttpRequest. The
// theme stylesheet and its fonts are here because login.html is styled by
// them: behind the gate, theme.css came back as a redirect to the sign-in
// page itself, and the page drew white with Times (2026-10-29). Colours and a
// font say nothing the sign-in page does not already show.
// WebSocket close code for "this demo has expired" (the 4xxx range is private
// use; 4401 is "authenticate", see webShim.js).
const DEMO_EXPIRED_CLOSE_CODE = 4410;

const PUBLIC_PATHS = new Set([
  "/login.html",
  "/manifest.webmanifest",
  "/sw.js",
  "/styles/theme.css",
  "/styles/fonts/PlayfairDisplay-VariableFont_wght.ttf",
  "/styles/fonts/PlayfairDisplay-Italic-VariableFont_wght.ttf",
]);

function isPublicAsset(pathname) {
  return PUBLIC_PATHS.has(pathname) || pathname.startsWith("/assets/icons/");
}

function handleHttpRequest(req, res, { appRootPath, getCameraService }) {
  const urlPath = req.url || "/";
  const url = new URL(urlPath, "http://localhost");

  if (req.method === "POST" && url.pathname === "/login") return handleLogin(req, res);

  // The login page itself must stay reachable while unauthenticated - and so
  // must the handful of files a browser fetches on its own to decide whether
  // the app is installable. It fetches the manifest with credentials omitted
  // by spec, and the icons out of band, so behind the gate they 302 to the
  // login page and the install option never appears. None of them says
  // anything a caller cannot already see from login.html: an app name, an
  // icon, and a service worker that caches nothing.
  if (!isPublicAsset(url.pathname) && !auth.isAuthorised(req, url)) {
    // Uploads and other POSTs get a machine-readable refusal; a browser
    // navigating gets the login page.
    if (req.method === "POST") {
      return sendJson(res, 401, { success: false, error: "Not authorised" });
    }
    return redirect(res, `/login.html?next=${encodeURIComponent(urlPath)}`);
  }

  // Authenticated via ?token= (a kiosk display URL): hand over a cookie and
  // strip the token from the address so it stops travelling in links and logs.
  if (auth.shouldIssueCookie(req, url)) {
    url.searchParams.delete("token");
    const query = url.searchParams.toString();
    return redirect(res, `${url.pathname}${query ? `?${query}` : ""}`, {
      "Set-Cookie": auth.sessionCookieHeader({ secure: Boolean(req.socket.encrypted) }),
    });
  }

  if (req.method === "POST") {
    if (urlPath.startsWith("/upload/")) {
      const demoRefusal = demoMode.uploadLockMessage();
      if (demoRefusal) {
        // Drain the body so the browser sees the answer, not a reset.
        req.resume();
        return sendJson(res, 403, { success: false, error: demoRefusal, demoLocked: true });
      }
      return handleUpload(req, res, urlPath);
    }
    if (url.pathname.startsWith("/camera-recording/")) {
      return handleRecordingChunk(req, res, url, getCameraService ? getCameraService() : null);
    }
    return sendJson(res, 404, { success: false, error: "Not found" });
  }

  if (url.pathname.startsWith("/camera-recordings/")) {
    return handleRecordingDownload(req, res, url, getCameraService ? getCameraService() : null);
  }

  // Demo mode only: the guided tour script (demo/tour.js). Any other request
  // for this path is a 404, as it always was.
  if (demoMode.isDemo() && url.pathname === demoMode.TOUR_SCRIPT_URL) {
    return serveFile(req, res, path.join(appRootPath, "demo", "tour.js"));
  }

  const mediaPath = urlPath.startsWith("/media/") ? resolveMediaFile(urlPath) : null;
  if (mediaPath) return serveFile(req, res, mediaPath);

  const staticPath = resolveStaticFile(appRootPath, urlPath);
  if (staticPath) return serveFile(req, res, staticPath);

  res.writeHead(404);
  res.end("Not found");
}

// Request/response style handlers (today's ipcRenderer.invoke channels).
// Each receives the resolved Room as its final argument, so the same handler
// serves any room without duplicating logic.
// Turns an approved proposal into the thing it proposed. One place, so the
// approval path and the direct (already-elevated) path cannot drift apart in
// what they actually do.
async function applyPendingChange(room, entry) {
  switch (entry.kind) {
    case "clues": {
      // Older entries have no fileName and go to the assigned file, as before.
      const fileName = entry.fileName ? resolveClueFile(room, entry.fileName) : null;
      if (entry.fileName && !fileName) {
        return { success: false, error: `${entry.fileName} is no longer in the room folder` };
      }
      const saved = room.saveClues(entry.payload, fileName);
      // Every console showing that file now has a stale board - same notice
      // they get when an admin saves directly.
      displayHub.toControl("clues-changed", cluesChangedNotice(room, saved), room);
      return { success: true };
    }
    case "delete-media": {
      const target = roomRegistry.getRoom(entry.payload.roomId) || room;
      const safe = sanitiseUploadName(entry.payload.fileName, target);
      if (!safe) return { success: false, error: "The proposed file name is no longer valid" };

      const absolute = containedRealPath(target.folderPath, path.join(target.folderPath, safe));
      if (!absolute || !fs.existsSync(absolute)) {
        return { success: false, error: `${safe} is already gone` };
      }
      fs.rmSync(absolute, { force: true });
      console.log(`[room:${target.id}] Approved deletion of ${safe}`);
      return { success: true };
    }
    case "delete-document": {
      const target = roomRegistry.getRoom(entry.payload.roomId) || room;
      const folder = target.documentCategoryFolder(entry.payload.category);
      if (!folder) return { success: false, error: "Unknown document category" };

      const safe = sanitiseDocumentName(entry.payload.fileName, target);
      if (!safe) return { success: false, error: "The proposed file name is no longer valid" };

      const absolute = containedRealPath(folder, path.join(folder, safe));
      if (!absolute || !fs.existsSync(absolute)) {
        return { success: false, error: `${safe} is already gone` };
      }
      fs.rmSync(absolute, { force: true });
      return { success: true };
    }
    default:
      return { success: false, error: `Cannot apply a "${entry.kind}" change` };
  }
}

function roomsForUpdater() {
  return roomRegistry.listRooms().map((room) => room.toJSON());
}

// Tell every console in the room how many changes are waiting, so the badge
// updates without anyone polling.
function broadcastPendingCount(room) {
  displayHub.toControl("pending-count", { count: pendingChanges.count(room) }, room);
}

// The leaderboard's session channels predate rooms: their handlers take
// (...args), where this router calls handler(room, ...args). Adapting here
// rather than rewriting them keeps ONE definition of each channel - which is
// the entire reason the map is spread instead of reimplemented.
//
// KNOWN GAP, deliberately not fixed in a merge resolution: the session service
// still keeps ONE live session for the whole process. With three rooms played
// at once, a second room's Start would supersede the first room's game. Room-
// scoping it is follow-up work, not conflict resolution.
function adaptSessionInvokes(map) {
  return Object.fromEntries(
    Object.entries(map).map(([channel, fn]) => [
      channel,
      sessionHandlers.roomScopedInvokes.has(channel)
        ? // About ONE room: hand the handler that room's id.
          (room, ...args) => fn(room.id, ...args)
        : // Cross-room (staff, analytics, workbook, orphans): the id would be
          // meaningless, so it is dropped rather than passed and ignored.
          (_room, ...args) => fn(...args),
    ])
  );
}

// The browser's route to the Media menu's Music, Video and Wallpaper items.
//
// Those set config.music / config.video / config.wallpaper through a native
// file dialog, so a remote operator could upload a file into the room folder
// and then had no way to tell the room to use it - see the menu audit in
// PLAN.md. Files land through the existing upload endpoint; these do the part
// the menu was the only route to. Used by list-room-media and
// assign-room-media (the console) and by get-room-wallpaper and
// set-room-wallpaper (the Rooms page).
function listRoomMedia(room, kind) {
  const extensions = MEDIA_KIND_EXTENSIONS[kind];
  if (!extensions) return { success: false, error: `Unknown media kind: ${kind}` };

  try {
    const entries = fs.readdirSync(room.folderPath, { withFileTypes: true });
    const files = entries
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .filter((name) => extensions.has(path.extname(name).toLowerCase()))
      .filter((name) => !isRoomSystemFile(name, room))
      .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));

    return { success: true, files, current: room.loadConfig()[kind] || null };
  } catch (error) {
    return safeFailure(room, "Listing the room's media", error);
  }
}

function assignRoomMedia(room, kind, fileName) {
  const extensions = MEDIA_KIND_EXTENSIONS[kind];
  if (!extensions) return { success: false, error: `Unknown media kind: ${kind}` };

  // Clearing a slot is a legitimate action, and must not be mistaken for a
  // traversal attempt below.
  if (!fileName) {
    try {
      room.updateConfig(kind, null);
    } catch (error) {
      return safeFailure(room, `Clearing the room's ${kind}`, error);
    }
    displayHub.toDisplay(MEDIA_KIND_CHANNEL[kind], null, room);
    displayHub.toControl(MEDIA_KIND_CHANNEL[kind], null, room);
    return { success: true, fileName: null };
  }

  const safe = existingRoomFileName(fileName, room, extensions);
  if (!safe) return { success: false, error: `Not a usable ${kind} file name` };

  const absolute = containedRealPath(room.folderPath, path.join(room.folderPath, safe));
  if (!absolute || !fs.existsSync(absolute)) {
    return { success: false, error: `No such file in the room folder: ${safe}` };
  }

  try {
    room.updateConfig(kind, safe);
  } catch (error) {
    return safeFailure(room, `Setting the room's ${kind}`, error);
  }

  // Same pair of sends the menu makes: the display plays it, every control
  // updates its label - including the one that asked, so a second console
  // sees the change without being told twice.
  displayHub.sendMediaToDisplay(MEDIA_KIND_CHANNEL[kind], safe, room);
  displayHub.sendMediaToControl(MEDIA_KIND_CHANNEL[kind], safe, room);
  console.log(`[room:${room.id}] ${kind} set to: ${safe}`);

  return { success: true, fileName: safe };
}

function buildInvokeHandlers({
  getHaClient,
  getCameraService,
  getRelayService,
  getHaWebrtcSessions,
  haPtzController,
  cameraControlsDirectory,
  cameraPresence,
  appSettings,
  applyHomeAssistantSettings,
  applyCameraStreamSettings,
  installUpdate,
  restartApp,
}) {
  const cameraService = () => (getCameraService ? getCameraService() : null);
  const relayService = () => (getRelayService ? getRelayService() : null);
  const haWebrtcSessions = () => (getHaWebrtcSessions ? getHaWebrtcSessions() : null);

  return {
    // The leaderboard's session, staff, analytics and workbook channels,
    // spread rather than reimplemented so there is one definition of each.
    ...adaptSessionInvokes(sessionHandlers.invokeHandlers),

    // Inventory. Venue-wide, never room-scoped: an item's room is a field on
    // the record, so the socket's connected room is not an input and is
    // dropped rather than passed and ignored - the same treatment
    // adaptSessionInvokes gives the cross-room staff channels.
    ...Object.fromEntries(
      Object.entries(inventoryHandlers.invokeHandlers).map(([channel, fn]) => [
        channel,
        (_room, ...args) => fn(...args),
      ])
    ),

    // Troubleshooting issues. Cross-room, never room-scoped, for the same
    // reason as inventory just above — an issue's room is a field on the
    // record, not the socket's connected room, so the socket's own room is
    // dropped rather than passed and ignored.
    ...Object.fromEntries(
      Object.entries(issueHandlers.invokeHandlers).map(([channel, fn]) => [
        channel,
        (_room, ...args) => fn(...args),
      ])
    ),

    // Game Master to-do list. Cross-room like issues: an item's room is a
    // field on the record (null = venue-wide), not the socket's room. No
    // channel is admin-gated - any GM at a console may add, tick and delete.
    ...Object.fromEntries(
      Object.entries(todoHandlers.invokeHandlers).map(([channel, fn]) => [
        channel,
        (_room, ...args) => fn(...args),
      ])
    ),

    // The Base44 assistant. Room-scoped, so each room keeps its own
    // conversation with the agent; the key and the URL stay in
    // ipc/agentHandlers.js and are never sent to a console page.
    ...agentHandlers.invokeHandlers,

    // `fileName`: one named clue file of the room (hints.html), not the
    // assigned one.
    "get-clues": async (room, fileName) => {
      if (!fileName) return room.readClues();
      const safe = resolveClueFile(room, fileName);
      if (!safe) throw new Error(`No such clue file: ${fileName}`);
      return room.readClueFileAt(safe).containers;
    },

    // Room-scoped media base. Renderer code that joins this with a relative
    // path keeps working unchanged - it just resolves into the room now.
    "get-data-folder-path": async (room) => `/media/${room.id}`,

    "get-thumbnail-path": async (room, mediaPath) => {
      const absoluteImagePath = mediaUrlToAbsolute(mediaPath, room);
      if (!absoluteImagePath) {
        console.warn(`[room:${room.id}] Rejected thumbnail request outside the room folder`);
        return null;
      }

      const thumbAbsolute = await getOrCreateThumbnail(absoluteImagePath, room);
      return absoluteToMediaUrl(thumbAbsolute, room);
    },

    "save-times": async (room, start, end, time) => {
      room.saveDateTimes(start, end, time);
    },

    "load-config": async (room) =>
      mediaHandlers.resolveMediaConfig(
        (relativePath) => mediaUrl(room, relativePath),
        room
      ),

    "load-ha-links": async (room) => room.loadHaLinks(),

    "save-ha-links": async (room, links) => {
      try {
        room.saveHaLinks(links);
        haHandlers.setupHAEventListeners(links, getHaClient(), room);
        return { success: true };
      } catch (error) {
        return safeFailure(room, "Saving the Home Assistant links", error);
      }
    },

    "get-ha-links-file": async (room) => room.loadConfig().haLinksFile || "ha-links.json",

    "get-ha-entities": async () => haHandlers.getHaEntities(getHaClient()),
    "get-ha-areas": async () => haHandlers.getHaAreas(getHaClient()),
    "get-containers": async (room) => clueHandlers.getContainers(room),

    // ---- lights: Home Assistant bulbs, scoped per room --------------------
    "get-room-lights": async (room) => lightHandlers.getRoomLights(getHaClient(), room),
    "get-available-lights": async () => lightHandlers.getAvailableLights(getHaClient()),
    "save-room-lights": async (room, lights) => {
      try {
        const saved = lightHandlers.saveRoomLights(room, lights);
        afterLightsSaved(room, getHaClient());
        return { success: true, lights: saved };
      } catch (error) {
        return safeFailure(room, "Saving the room's lights", error);
      }
    },
    // Unlike safeFailure elsewhere, the message here is user-facing text
    // (e.g. "That light is not configured for this room.") and safe to send
    // back as-is - it never carries a path or an HA error object.
    "light-set": async (room, entityId, command) => {
      try {
        return await lightHandlers.setRoomLight(getHaClient(), room, entityId, command);
      } catch (error) {
        return { success: false, error: error.message };
      }
    },
    "light-effect": async (room, entityId, action) => {
      try {
        return action === "stop"
          ? await lightHandlers.stopRoomLightEffect(getHaClient(), room, entityId)
          : await lightHandlers.startRoomLightEffect(getHaClient(), room, entityId, {
              sound: thunderSoundFor(room),
            });
      } catch (error) {
        return { success: false, error: error.message };
      }
    },
    // Cleaning/Reset. Starting it also silences the room's sound effects -
    // every effect stops, not only the lights' (lightHandlers.startRoomCleaning).
    "light-cleaning": async (room, action) => {
      try {
        if (action === "stop") return await lightHandlers.stopRoomCleaning(getHaClient(), room);
        const result = await lightHandlers.startRoomCleaning(getHaClient(), room);
        stopAllSfx(room);
        return result;
      } catch (error) {
        return { success: false, error: error.message };
      }
    },
    "light-mine": async (room, action) => {
      try {
        return action === "stop"
          ? await lightHandlers.stopRoomMine(getHaClient(), room)
          : await lightHandlers.startRoomMine(getHaClient(), room);
      } catch (error) {
        return { success: false, error: error.message };
      }
    },
    // ---- plugs: Home Assistant smart plugs, scoped per room ---------------
    "get-room-plugs": async (room) => plugHandlers.getRoomPlugs(getHaClient(), room),
    "get-available-plugs": async () => plugHandlers.getAvailablePlugs(getHaClient()),
    "save-room-plugs": async (room, plugs) => {
      try {
        return { success: true, plugs: plugHandlers.saveRoomPlugs(room, plugs) };
      } catch (error) {
        return safeFailure(room, "Saving the room's plugs", error);
      }
    },
    // As light-set: the message is user-facing text and safe to send back.
    "plug-set": async (room, entityId, state) => {
      try {
        return await plugHandlers.setRoomPlug(getHaClient(), room, entityId, state);
      } catch (error) {
        return { success: false, error: error.message };
      }
    },
    "sfx-toggle": async (room, name, action) => {
      try {
        return sfxToggle(room, name, action);
      } catch (error) {
        return { success: false, error: error.message };
      }
    },
    "sfx-state": async (room) => sfxState(room),

    // ---- relay: reads and configuration (RELAY_PLAN.md R5) ---------------
    //
    // Same arrangement as the camera channels: the functions in
    // ipc/relayHandlers.js, not a reimplementation. Behind ACCESS_TOKEN like
    // everything else in this table.
    //
    // The two channels that actually SWITCH a relay are deliberately not here.
    // They need to know where the request came from, and a handler in this
    // table cannot - see buildRelayCommandHandlers below.
    "get-relay-status": async (room) => relayHandlers.getRelayStatus(relayService(), room),
    // boardNumber is 1 (default) or 2, the optional second board.
    "save-relay-board": async (room, board, boardNumber) =>
      relayHandlers.saveRelayBoard(relayService(), room, board, boardNumber),
    "remove-relay-board": async (room, boardNumber) =>
      relayHandlers.removeRelayBoard(relayService(), room, boardNumber),
    "save-relay-channel": async (room, channel) =>
      relayHandlers.saveRelayChannel(relayService(), room, channel),
    "delete-relay-channel": async (room, id) =>
      relayHandlers.deleteRelayChannel(relayService(), room, id),
    "test-relay-connection": async (room, boardNumber) =>
      relayHandlers.testRelayConnection(relayService(), room, boardNumber),
    "get-relay-audit": async (room, limit) =>
      relayHandlers.getRelayAudit(relayService(), room, limit),
    "read-relay-board-state": async (room) =>
      relayHandlers.readRelayBoardState(relayService(), room),

    // ---- cameras (Phase C4) ----------------------------------------------
    //
    // The same functions the Electron IPC handlers call, not a reimplementation
    // (the pattern the HA and clue channels above already use). Every reply is
    // credential-free by construction: see the security model at the top of
    // ipc/cameraHandlers.js.
    //
    // Camera VIDEO is deliberately NOT here and must never be added: WHEP goes
    // browser -> MediaMTX directly, never through this WebSocket.
    //
    // SECURITY (was a standing warning on main, now resolved): these channels
    // used to note that this transport had no authentication and must not reach
    // the LAN. Phase 4 landed it - server/auth.js gates the WebSocket handshake,
    // so everything in this table is behind ACCESS_TOKEN before a single message
    // is dispatched. That is exactly why the channels live HERE and not on a
    // separate or earlier-registered path: four of them (save-camera,
    // delete-camera, restart-camera-service, camera-ptz) are camera
    // administration and live PTZ steering, which must never be reachable
    // unauthenticated now that the server can bind to the LAN.
    //
    // Signatures follow this file's convention: the dispatcher calls
    // handler(room, ...args), so `room` is named only where it is used - as with
    // get-ha-areas above. It is NOT optional on the channels that take
    // arguments: without it `id`/`camera` would receive the room object.
    //
    // Cameras belong to a room - four per room - so the channels that read or
    // change a camera LIST are room-scoped, and the admin page can therefore
    // administer a room whose video this machine never carries.
    //
    // The two that are not room-scoped are deliberate: `get-camera-status` and
    // `restart-camera-service` describe the MediaMTX process itself, and this
    // machine runs exactly one, streaming the ACTIVE room's four cameras.
    "get-cameras": async (room) => cameraHandlers.getCameras(cameraService(), room),
    "get-camera-status": async (room) => cameraHandlers.getCameraStatus(cameraService(), room),
    "get-camera-stream-info": async (room, id) =>
      cameraHandlers.getStreamInfo(cameraService(), room, id),
    // Read-only listing of Home Assistant camera entities, for the camera
    // settings screen's picker - so it can offer "FI9900E" instead of asking
    // an operator to type "camera.fi9900e". Returns entity ids and names
    // only, never a credential.
    "list-ha-cameras": async () => cameraHandlers.listHomeAssistantCameras(),
    // SIGNALLING ONLY, not video: these two exchange an SDP offer/answer and
    // ICE candidates for a Home Assistant camera's WebRTC session - the same
    // few-hundred-byte handshake a <video> element's own RTCPeerConnection
    // would do if it could reach Home Assistant directly. Once the answer
    // lands the media itself flows browser<->go2rtc (Home Assistant's stream
    // backend) over its own connection, never through this process and never
    // through this WebSocket - so the "no camera video over this WebSocket"
    // rule above is not being bent, only the negotiation for a stream that
    // still never touches localServer rides along on the same authenticated
    // channel the rest of the camera table already uses.
    "camera-webrtc-offer": async (room, id, offerSdp) =>
      cameraHandlers.startWebrtc(cameraService(), room, id, offerSdp, haWebrtcSessions(), undefined),
    "camera-webrtc-close": async (room, sessionId) =>
      cameraHandlers.closeWebrtc(haWebrtcSessions(), sessionId),
    "log-camera-disconnect": async (room, record) => cameraHandlers.logCameraDisconnect(room, record),
    "save-camera": async (room, camera) => cameraHandlers.saveCamera(cameraService(), room, camera),
    "delete-camera": async (room, id) => cameraHandlers.deleteCamera(cameraService(), room, id),
    "test-camera": async (room, camera) => cameraHandlers.testCamera(cameraService(), room, camera),
    "restart-camera-service": async () => cameraHandlers.restartService(cameraService()),
    // Phase C11. These belong in THIS table for the same reason camera-ptz
    // does: it is the one the WebSocket handshake's ACCESS_TOKEN gate covers.
    // camera-control changes how a camera sees and where it points, which is
    // camera administration - it must never be reachable unauthenticated once
    // the server binds the LAN.
    "camera-control": async (room, id, action, value) =>
      cameraHandlers.cameraControl(cameraService(), room, id, action, value),
    "camera-control-state": async (room, id) =>
      cameraHandlers.cameraControlState(cameraService(), room, id),
    "reorder-cameras": async (room, ids) =>
      cameraHandlers.reorderCameras(cameraService(), room, ids),
    // For a Home Assistant camera, ptzCommand routes pan/tilt/stop through
    // haPtzController instead of a Foscam CGI call - see
    // camera/homeAssistantPtz.js and the resolveDevice branch it reads
    // `camera`/`homeAssistant` off in ipc/cameraHandlers.js.
    "camera-ptz": async (room, id, action) =>
      cameraHandlers.ptzCommand(cameraService(), room, id, action, haPtzController),

    // The gear panel on a Home Assistant camera's tile. The panel names a
    // setting by key; the entity behind it is looked up here, never sent.
    "camera-settings-list": async (room, id) =>
      cameraHandlers.cameraSettingsList(cameraService(), room, id, cameraControlsDirectory),
    "camera-setting-set": async (room, id, key, value) =>
      cameraHandlers.cameraSettingSet(cameraService(), room, id, key, value, cameraControlsDirectory, getHaClient),
    // The Presets button on a camera tile. Names only; the entity behind a
    // Home Assistant camera's presets is looked up here, never sent.
    "camera-presets-list": async (room, id) =>
      cameraHandlers.cameraPresetList(cameraService(), room, id, cameraControlsDirectory),
    "camera-preset": async (room, id, action, name) =>
      cameraHandlers.cameraPreset(cameraService(), room, id, action, name, cameraControlsDirectory, getHaClient),
    // Record button on a camera tile: "start" or "stop". The state is read back
    // through get-camera-status (`recording`), so every client sees it.
    "camera-recording": async (room, id, action, mode, container) =>
      cameraHandlers.cameraRecording(cameraService(), room, id, action, mode, container),
    // The Recordings window: what this room has recorded, newest first.
    "camera-recordings-list": async (room) => cameraHandlers.cameraRecordingsList(cameraService(), room),
    "camera-recording-delete": async (room, fileName) =>
      cameraHandlers.cameraRecordingDelete(cameraService(), room, fileName),
    // Who each of this room's cameras saw lately, for a console that has just
    // opened; after that, "camera-presence" pushes keep it current.
    "camera-presence-state": async (room) => (cameraPresence ? cameraPresence.snapshot(room) : []),

    // The web transport has no native file dialog - webShim.js opens a browser
    // file picker and POSTs to /upload/<roomId> instead, so this channel is
    // never reached from a browser client. Kept as a clear error in case some
    // other client calls it.
    "dialog:openImage": async () => {
      console.warn(
        "dialog:openImage is not available over the web transport - use the " +
          "upload endpoint (see control_section/... and webShim.js)."
      );
      return null;
    },

    // Lets a client learn which room its socket resolved to, so it can build
    // the upload URL without guessing.
    "get-room-id": async (room) => room.id,

    "list-media": async (room, roomId) => {
      const target = roomId ? roomRegistry.getRoom(roomId) : room;
      if (!target) return [];

      try {
        return fs
          .readdirSync(target.folderPath, { withFileTypes: true })
          .filter((entry) => entry.isFile() && !entry.name.startsWith("."))
          .filter((entry) => UPLOADABLE_EXTENSIONS.has(path.extname(entry.name).toLowerCase()))
          .filter((entry) => !isRoomSystemFile(entry.name, target))
          .map((entry) => ({
            name: entry.name,
            size: fs.statSync(path.join(target.folderPath, entry.name)).size,
            url: `/media/${target.id}/${encodeURIComponent(entry.name)}`,
          }))
          .sort((a, b) => a.name.localeCompare(b.name));
      } catch (error) {
        console.error(`[room:${target.id}] Error listing media:`, error.message);
        return [];
      }
    },

    // Staff documents for a room: training material and reset guides. Defaults
    // to the socket's own room, but accepts a roomId so one console can read
    // another room's documents - the same shape as list-media.
    "list-documents": async (room, roomId) => {
      const target = roomId ? roomRegistry.getRoom(roomId) : room;
      if (!target) return { roomId: null, categories: {} };

      const categories = {};
      for (const category of DOCUMENT_CATEGORIES) {
        categories[category] = target
          .listDocuments(category, DOCUMENT_EXTENSIONS)
          .map((doc) => ({
            ...doc,
            url: `/media/${target.id}/documents/${category}/${encodeURIComponent(doc.name)}`,
          }));
      }

      return { roomId: target.id, categories };
    },

    "delete-document": async (room, roomId, category, fileName) => {
      const target = roomId ? roomRegistry.getRoom(roomId) : room;
      if (!target) return { success: false, error: `Unknown room: ${roomId}` };

      const folder = target.documentCategoryFolder(category);
      if (!folder) return { success: false, error: `Unknown document category: ${category}` };

      const safe = sanitiseDocumentName(fileName, target);
      if (!safe) return { success: false, error: "Invalid file name" };

      // No in-use check, unlike delete-media: a document is never referenced by
      // the room's config, so deleting one cannot break a running game. It is
      // still the operator's own material, so the UI confirms first.
      const full = containedRealPath(target.folderPath, path.join(folder, safe));
      if (!full) return { success: false, error: `No such document: ${safe}` };

      try {
        fs.unlinkSync(full);
        console.log(`[room:${target.id}] Deleted document ${category}/${safe}`);
        return { success: true };
      } catch (error) {
        return safeFailure(target, "delete-document", error);
      }
    },

    "delete-media": async (room, roomId, fileName) => {
      const target = roomRegistry.getRoom(roomId);
      if (!target) return { success: false, error: `Unknown room: ${roomId}` };

      const safe = sanitiseUploadName(fileName, target);
      if (!safe) return { success: false, error: "Invalid file name" };

      // Refuse to delete anything the room is currently relying on - losing a
      // room's wallpaper or clue file mid-setup is not a recoverable mistake
      // from this UI.
      const config = target.loadConfig();
      if (config.lastOpenedFile === safe) {
        return { success: false, error: `${safe} is this room's clue file - assign another first` };
      }
      for (const key of ["wallpaper", "music", "sound", "video"]) {
        if (config[key] === safe) {
          return { success: false, error: `${safe} is in use as this room's ${key}` };
        }
      }

      const full = containedRealPath(target.folderPath, path.join(target.folderPath, safe));
      if (!full) return { success: false, error: `No such file in room folder: ${safe}` };

      try {
        fs.unlinkSync(full);
        console.log(`[room:${target.id}] Deleted ${safe}`);
        return { success: true };
      } catch (error) {
        return { success: false, error: "Could not delete the file" };
      }
    },

    // ---- room registry / admin surface (PLAN.md Phase 2) ------------------

    "list-rooms": async () => ({
      activeRoomId: roomRegistry.getActiveRoom().id,
      rooms: roomRegistry.listRooms().map((room) => room.toJSON()),
    }),

    // ---- software update (PLAN.md Phase 8a) ------------------------------
    //
    // The rooms are passed IN rather than read inside the updater, so "is this
    // room busy" is answered from the same toJSON() the admin page and the
    // command centre already read - one definition, not a second one that can
    // drift from what an operator is looking at.
    "update-status": async () => updater.getStatus(roomsForUpdater()),

    // Open to every console: just "is there a newer build", so the update
    // button can stay hidden until there is. See updater.getSummary().
    "update-available": async () => updater.getSummary(),

    // The gate is re-checked HERE, at the moment of pressing, not trusted from
    // whatever the page last rendered: a game can start between the two.
    "update-install": async () => {
      if (!installUpdate) return { success: false, error: "Installing updates is not available here." };
      const status = updater.getStatus(roomsForUpdater());
      if (!status.canApply) return { success: false, error: status.applyUnavailableReason };
      return installUpdate();
    },

    // An admin asking now rather than waiting out UPDATE_POLL_MINUTES.
    "update-check": async () => {
      await updater.checkNow();
      return updater.getStatus(roomsForUpdater());
    },

    // Backups are venue-wide, so the connected room is dropped the same way
    // the inventory channels drop it. See ipc/backupHandlers.js.
    ...Object.fromEntries(
      Object.entries(backupHandlers.invokeHandlers).map(([channel, fn]) => [
        channel,
        (_room, ...args) => fn(...args),
      ])
    ),

    // Venue-wide like backups, so the connected room is dropped.
    ...Object.fromEntries(
      Object.entries(
        buildSettingsHandlers({
          appSettings,
          applyHomeAssistantSettings,
          applyCameraStreamSettings,
          getHaClient,
        })
      ).map(([channel, fn]) => [channel, (_room, ...args) => fn(...args)])
    ),

    // Restore lives here rather than in backupHandlers.js because it needs
    // two things only this file has: the rooms, to refuse while a game is
    // on, and the app, to restart it afterwards. The room check is the
    // updater's own - restoring mid-game and restarting mid-game are the
    // same disaster - and it is made at the moment of pressing, not trusted
    // from whatever the page last rendered.
    "backup-restore": async (_room, kind, name) => {
      const safety = updater.updateSafety(roomsForUpdater());
      if (!safety.safe) {
        return {
          success: false,
          error: "A game is running. Restore when every room is clear.",
          blockers: safety.blockers,
        };
      }
      const result = await backupScheduler.runRestore({ kind, name });
      // The files on disk are now older than what every module cached at
      // boot (rooms, configs, the active room). A restart is the only honest
      // way to load them; delayed so this reply reaches the page first.
      if (result.success && restartApp) setTimeout(restartApp, 1500);
      return result;
    },

    "create-room": async (room, name) => {
      try {
        const created = roomRegistry.createRoom(name);
        return { success: true, room: created.toJSON() };
      } catch (error) {
        // Validation errors are written for the operator and are safe to show;
        // anything with an errno came from the filesystem and is not.
        if (error.code) return safeFailure(null, "Creating the room", error);
        return { success: false, error: error.message };
      }
    },

    // A room's description: its story, entered on the Rooms page. Stored in
    // the room's own config.json, so it travels with the room folder like the
    // rest of what the room is. Admin-only for the same reason as create-room -
    // it changes what a room IS, not how a game in it runs.
    "set-room-description": async (room, roomId, text) => {
      const target = roomRegistry.getRoom(roomId);
      if (!target) return { success: false, error: `Unknown room: ${roomId}` };
      if (typeof text !== "string") return { success: false, error: "The description must be text" };

      // Line endings normalised so a description typed on Windows and one
      // typed on an iPad are stored alike; trailing blank lines dropped.
      const description = text.replace(/\r\n?/g, "\n").replace(/\s+$/, "");
      if (description.length > MAX_ROOM_DESCRIPTION_CHARS) {
        return {
          success: false,
          error: `The description is too long - keep it under ${MAX_ROOM_DESCRIPTION_CHARS} characters.`,
        };
      }

      try {
        target.updateConfig("description", description);
      } catch (error) {
        return safeFailure(target, "Saving the description", error);
      }
      return { success: true, room: target.toJSON() };
    },

    "set-active-room": async (room, roomId) => {
      const activated = roomRegistry.setActiveRoom(roomId);
      if (!activated) return { success: false, error: `Unknown room: ${roomId}` };
      return { success: true, room: activated.toJSON() };
    },

    // Clue files available to assign: any .json in the room's folder that
    // isn't the room's own config, its HA links file, or a translation of the
    // clue file it already has.
    //
    // Translations are excluded because assigning one as the clue file is never
    // what an operator means: the board would come up in Dutch with no way back
    // to the original, and every analytics row would be keyed off translated
    // text (see hintDetails.js's identity decision). They belong in the
    // language selector, which is where they now appear.
    "list-clue-files": async (room, roomId) => {
      const target = roomId ? roomRegistry.getRoom(roomId) : room;
      if (!target) return [];

      try {
        const clueFile = target.loadConfig().lastOpenedFile;
        return fs
          .readdirSync(target.folderPath)
          .filter((entry) => entry.toLowerCase().endsWith(".json"))
          .filter((entry) => !isRoomSystemFile(entry, target))
          .filter((entry) => !languages.parseTranslationFileName(entry, clueFile));
      } catch (error) {
        console.error(`[room:${target.id}] Error listing clue files:`, error);
        return [];
      }
    },

    // A clue file's settings record and what its dropdowns may offer, for the
    // Rooms page's "Clue file settings" form. `fileName` may be any clue file
    // in the room, not only the assigned one.
    "get-clue-file-settings": async (room, roomId, fileName) => {
      const target = roomRegistry.getRoom(roomId);
      if (!target) return { success: false, error: `Unknown room: ${roomId}` };
      const choices = roomTheme.settingsChoices(target);
      if (!fileName) return { success: true, settings: null, ...choices };

      const safe = sanitiseClueFileName(fileName, target);
      if (!safe || !containedRealPath(target.folderPath, path.join(target.folderPath, safe))) {
        return { success: false, error: `No such clue file: ${fileName}` };
      }
      try {
        return { success: true, settings: target.readClueFileAt(safe).settings, ...choices };
      } catch (error) {
        return safeFailure(target, "Reading the clue file", error);
      }
    },

    // Writes a clue file's record, hints untouched. When it is the room's
    // assigned file the room switches straight away, the same as assigning it.
    "save-clue-file-settings": async (room, roomId, fileName, input) => {
      const target = roomRegistry.getRoom(roomId);
      if (!target) return { success: false, error: `Unknown room: ${roomId}` };

      const safe = sanitiseClueFileName(fileName, target);
      if (!safe || !containedRealPath(target.folderPath, path.join(target.folderPath, safe))) {
        return { success: false, error: `No such clue file: ${fileName}` };
      }
      const { settings, error } = roomTheme.normaliseSettings(target, input);
      if (error) return { success: false, error };

      let applied = null;
      try {
        target.setClueFileSettings(safe, settings);
        if (target.loadConfig().lastOpenedFile === safe) {
          applied = roomTheme.applyClueFileSettings(target);
          afterClueFileSettings(target, applied, getHaClient());
        }
      } catch (err) {
        return safeFailure(target, "Saving the clue file settings", err);
      }
      return {
        success: true,
        settings,
        changed: applied ? applied.changed : {},
        missing: applied ? applied.missing : [],
      };
    },

    // ---- languages -------------------------------------------------------
    //
    // The console's language dropdown. Both channels are plain invokes on the
    // room, so they work identically for the venue PC's own windows and for a
    // remote console - which is the whole reason this stopped being an Electron
    // menu item (server/languages.js explains the rest).

    "list-languages": async (room, roomId) => {
      const target = roomId ? roomRegistry.getRoom(roomId) : room;
      if (!target) return { languages: [], activeCode: null, baseName: null, canAdd: false };

      const base = target.baseLanguage;
      return {
        languages: target.listLanguages(),
        activeCode: target.activeLanguageCode(),
        // What to call the untranslated clues. Null means "Original" - the room
        // has not said what language it is written in, and the app will not
        // guess on its behalf.
        baseName: base ? base.name : null,
        // A translation is a translation OF the clue file, so a room without
        // one has nothing to add a language to.
        canAdd: Boolean(target.loadConfig().lastOpenedFile),
        // What the "Add language" dialog offers. Sent from here so the table in
        // server/languages.js stays the one list of languages.
        catalogue: Object.entries(languages.LANGUAGES).map(([code, entry]) => ({
          code,
          name: entry.name,
          english: entry.english,
        })),
      };
    },

    // One translation's contents, for the hint translation editor to start
    // from when a GM reopens a language to finish or correct it.
    "get-language": async (room, roomId, code) => {
      const target = roomId ? roomRegistry.getRoom(roomId) : room;
      if (!target) return { success: false, error: `Unknown room: ${roomId}` };

      const file = target.languageFile(code);
      if (!file) return { success: false, error: `This room has no ${code} translation` };

      const data = target.loadTranslationFile(file);
      return { success: true, code: languages.normaliseCode(code), file, data: Array.isArray(data) ? data : [] };
    },

    // The dropdown's "Add" button: a translation file picked on the GM's own
    // machine, sent as text and saved by the room under the name the dropdown
    // can find (room.addLanguage). Admin-only, like create-clue-file - it
    // changes what the room can send to players.
    "add-language": async (room, roomId, payload) => {
      const target = roomId ? roomRegistry.getRoom(roomId) : room;
      if (!target) return { success: false, error: `Unknown room: ${roomId}` };

      const { code, content, overwrite } = payload || {};
      if (typeof content === "string" && content.length > MAX_TRANSLATION_BYTES) {
        return { success: false, error: "The file is too large to be a translation" };
      }

      let result;
      try {
        result = target.addLanguage(code, content, { overwrite: Boolean(overwrite) });
      } catch (error) {
        return safeFailure(target, "Adding the language", error);
      }
      if (!result.success) return result;

      // Replacing the language that is RUNNING changes the clues going out, so
      // the boards get the new text; every dropdown re-reads its list either way.
      if (target.activeLanguageCode() === result.code) {
        displayHub.toControl("translation-loaded", target.activeTranslation(), target);
      }
      displayHub.toControl("language-changed", { code: target.activeLanguageCode() }, target);
      return result;
    },

    "set-language": async (room, roomId, code) => {
      const target = roomId ? roomRegistry.getRoom(roomId) : room;
      if (!target) return { success: false, error: `Unknown room: ${roomId}` };

      let result;
      try {
        result = target.setLanguage(code);
      } catch (error) {
        return safeFailure(target, "Setting the language", error);
      }
      if (!result.success) return result;

      // Persist BEFORE broadcasting, so a console that reloads a second later
      // gets the same answer as one that was listening. This ordering is the
      // reason the setting moved onto the room in the first place.
      //
      // Two events, because they answer different questions: the clue board
      // needs the translated CLUES, and every console's dropdown needs to know
      // WHICH language is now running - including the consoles that did not
      // make the change.
      displayHub.toControl("translation-loaded", target.activeTranslation(), target);
      displayHub.toControl("language-changed", { code: result.code }, target);
      console.log(`[room:${target.id}] Language set to:`, result.code || "original");
      return result;
    },

    "assign-clue-file": async (room, roomId, fileName) => {
      const target = roomRegistry.getRoom(roomId);
      if (!target) return { success: false, error: `Unknown room: ${roomId}` };

      const safe = sanitiseClueFileName(fileName, target);
      if (!safe) return { success: false, error: "Invalid clue file name" };

      if (!containedRealPath(target.folderPath, path.join(target.folderPath, safe))) {
        return { success: false, error: `No such file in room folder: ${safe}` };
      }

      let applied;
      try {
        target.updateConfig("lastOpenedFile", safe);
        // A clue file can carry a settings record - theme, video, sound,
        // music - that comes with it. See Room.applyClueFileSettings.
        applied = roomTheme.applyClueFileSettings(target);
        afterClueFileSettings(target, applied, getHaClient());
      } catch (error) {
        return safeFailure(target, "Assigning the clue file", error);
      }
      // Open consoles are asked to reload the board (a bar, not a redraw -
      // see clues.js), since the hints they are showing are now the old set.
      displayHub.toControl("clues-changed", { fileName: safe }, target);
      return {
        success: true,
        room: target.toJSON(),
        changed: applied ? applied.changed : {},
        missing: applied ? applied.missing : [],
      };
    },

    // The console's media pickers - see listRoomMedia above.
    "list-room-media": async (room, kind) => listRoomMedia(room, kind),

    "assign-room-media": async (room, kind, fileName) => assignRoomMedia(room, kind, fileName),

    // The same wallpaper slot from the Rooms page's "Room setup". That page's
    // socket belongs to no room and assign-room-media is pinned to the
    // sender's room (ROOM_LOCKED_CHANNELS), so these name the room outright -
    // like assign-clue-file. A null file name goes back to the default
    // background.
    "get-room-wallpaper": async (room, roomId) => {
      const target = roomRegistry.getRoom(roomId);
      if (!target) return { success: false, error: `Unknown room: ${roomId}` };
      return listRoomMedia(target, "wallpaper");
    },

    // The room's Special effects switch: OFF unless config.special_effects is
    // true. The Rooms page names the room; the console reads its own through
    // sfx-enabled (pinned to the connected room). Turning it off blocks new
    // starts (lightHandlers.specialEffectsEnabled) and ends what is running
    // (endSpecialEffects).
    "get-room-special-effects": async (room, roomId) => {
      const target = roomRegistry.getRoom(roomId);
      if (!target) return { success: false, error: `Unknown room: ${roomId}` };
      return { success: true, enabled: lightHandlers.specialEffectsEnabled(target) };
    },

    "sfx-enabled": async (room) => ({ success: true, enabled: lightHandlers.specialEffectsEnabled(room) }),

    "set-room-special-effects": async (room, roomId, enabled) => {
      const target = roomRegistry.getRoom(roomId);
      if (!target) return { success: false, error: `Unknown room: ${roomId}` };
      if (typeof enabled !== "boolean") return { success: false, error: "Special effects must be on or off" };
      try {
        target.updateConfig("special_effects", enabled);
      } catch (error) {
        return safeFailure(target, "Saving the room's Special effects setting", error);
      }
      console.log(`[room:${target.id}] Special effects: ${enabled ? "on" : "off"}`);
      // Open consoles hide or show the Effects and Lights buttons at once.
      displayHub.toControl("special-effects-changed", enabled, target);
      if (!enabled) endSpecialEffects(target, getHaClient());
      return { success: true, enabled };
    },

    // Room setup's Reset lights: ends Mine lights, Thunder (and its sound) and
    // Cleaning/Reset, switches the Thunder strip off, and puts each other light
    // that is on back to its normal white at 100% - what switching Special
    // effects off does, without switching it off. Lights that are off stay off.
    "reset-room-lights": async (room, roomId) => {
      const target = roomRegistry.getRoom(roomId);
      if (!target) return { success: false, error: `Unknown room: ${roomId}` };
      try {
        const result = await lightHandlers.normaliseRoomLights(getHaClient(), target, { thunderOff: true });
        console.log(
          `[room:${target.id}] Reset lights: normal ${result.lights.join(", ") || "-"}; off ${result.off.join(", ") || "-"}`
        );
        return result;
      } catch (error) {
        return { success: false, error: error.message };
      }
    },

    "set-room-wallpaper": async (room, roomId, fileName) => {
      const target = roomRegistry.getRoom(roomId);
      if (!target) return { success: false, error: `Unknown room: ${roomId}` };
      return assignRoomMedia(target, "wallpaper", fileName);
    },

    // --- admin elevation and the approval queue ---------------------------
    //
    // These take `ws` from the dispatcher rather than a room, because
    // elevation belongs to a connection, not a room.

    "list-pending": async (room) => {
      // Every room's queue, not just this connection's: an admin reviewing
      // work should not have to visit three consoles to find it.
      const changes = [];
      for (const target of roomRegistry.listRooms()) {
        for (const entry of pendingChanges.listSummaries(target)) {
          changes.push({ ...entry, roomName: target.name });
        }
      }
      changes.sort((a, b) => a.requestedAt - b.requestedAt);
      return { success: true, changes };
    },

    // The full proposal, WITH its payload, plus the board it would replace.
    //
    // list-pending deliberately returns only summaries - a clue board is a
    // whole document and the list is polled - so this is the "show me what I
    // am actually approving" call. The current board comes back alongside it
    // so the reviewer can be shown what CHANGED rather than just what the
    // proposal contains, which for a clue board is nearly always the same
    // hundred lines with one line different.
    "get-pending": async (room, roomId, id) => {
      const target = roomRegistry.getRoom(roomId);
      if (!target) return { success: false, error: `Unknown room: ${roomId}` };

      const entry = pendingChanges.readEntry(target, id);
      if (!entry) return { success: false, error: "That change is no longer waiting" };

      // Compared against the file the board was made for, when it says.
      const entryFile = entry.kind === "clues" && entry.fileName ? resolveClueFile(target, entry.fileName) : null;
      const current =
        entry.kind === "clues" ? (entryFile ? target.readClueFileAt(entryFile).containers : target.readClues()) : null;

      // Thumbnails, not the originals. A room's clue images are full-size
      // photographs - one here is 11.8 MB at 6000px - and the review panel
      // shows them at about 170px. Sending the originals made the panel take
      // seconds to fill on a LAN and would be far worse for an admin reviewing
      // over the tailnet on a phone. Resolved server-side, in one call, rather
      // than one round trip per image.
      const thumbnails = {};
      if (entry.kind === "clues") {
        const paths = new Set();
        for (const board of [entry.payload, current]) {
          if (!Array.isArray(board)) continue;
          for (const section of board) {
            for (const clue of section.clues || []) {
              if (clue.type === "image" && clue.path) paths.add(clue.path);
            }
          }
        }

        for (const relativePath of paths) {
          try {
            const absolute = mediaUrlToAbsolute(relativePath, target);
            if (!absolute) continue;
            const thumb = await getOrCreateThumbnail(absolute, target);
            thumbnails[relativePath] = absoluteToMediaUrl(thumb, target);
          } catch (error) {
            // A missing or unreadable image must not stop the whole review;
            // the panel falls back to the original for that one clue.
            console.warn(`[room:${target.id}] No thumbnail for ${relativePath}:`, error.message);
          }
        }
      }

      return {
        success: true,
        entry,
        // Only meaningful for clue proposals; a deletion has nothing to diff.
        current,
        thumbnails,
        // Images are stored relative to the room folder, so the reviewer needs
        // the room to build a URL for them.
        mediaBase: mediaUrl(target, ""),
      };
    },

    "approve-pending": async (room, roomId, id) => {
      const target = roomRegistry.getRoom(roomId);
      if (!target) return { success: false, error: `Unknown room: ${roomId}` };

      const entry = pendingChanges.readEntry(target, id);
      if (!entry) return { success: false, error: "That change is no longer waiting" };

      try {
        const applied = await applyPendingChange(target, entry);
        if (!applied.success) return applied;
      } catch (error) {
        return safeFailure(target, "Approving the change", error);
      }

      pendingChanges.remove(target, id);
      broadcastPendingCount(target);
      return { success: true, applied: entry.kind };
    },

    "reject-pending": async (room, roomId, id) => {
      const target = roomRegistry.getRoom(roomId);
      if (!target) return { success: false, error: `Unknown room: ${roomId}` };
      if (!pendingChanges.remove(target, id)) {
        return { success: false, error: "That change is no longer waiting" };
      }
      broadcastPendingCount(target);
      return { success: true };
    },

    // Ending a game in a room you are not connected to (rooms.html's admin
    // window). Every other way to end a game runs on the console driving that
    // room: `game-stopped` reads the room off the socket it arrived on, so a
    // page not attached to a room cannot use it, and that is the whole reason
    // this channel exists.
    //
    // Deliberately NOT in ROOM_LOCKED_CHANNELS. That list pins a channel to
    // the connection's own room, which is exactly what this one must not be.
    // It is admin-only instead: reaching into another room and stopping its
    // clock, with a team still inside, is not an operator's call to make.
    //
    // THREE STEPS, in this order, and each is here for a different failure:
    //
    //   1. the session, so the game is recorded even if nobody is connected -
    //      which is the case this exists for, a console that has crashed or a
    //      PC nobody can reach;
    //   2. the clock, which the SERVER owns (roomTimer.js) - this is what
    //      actually stops the countdown on the players' screen, console or no
    //      console;
    //   3. the console, if there is one, so the operator's page follows into
    //      the finished state rather than sitting there showing a game that
    //      the rest of the venue has already ended.
    //
    // Step 3 runs the console's ordinary Stop, which notifies `game-stopped`
    // again on its way through. That is safe and intended: endGame() has
    // already cleared the live session, so the second call finds nothing live
    // and is dropped as the duplicate Stop it is.
    "force-end-game": async (_room, roomId) => {
      const target = roomRegistry.getRoom(roomId);
      if (!target) return { success: false, error: `Unknown room: ${roomId}` };

      // Fire-and-forget by design - see the handler's own note. It logs its
      // own failures and never throws, so there is nothing here to await.
      sessionHandlers.eventHandlers["game-stopped"](null, { room: target });

      roomTimer.command(target, "pause");
      // A different name from the channel above on purpose: `force-end-game`
      // is the request an admin makes, `game-force-ended` is the fact the room
      // is told about afterwards. One name for both would read, in the room's
      // own console, as an instruction it was free to refuse.
      displayHub.toControl("game-force-ended", { roomId: target.id }, target);

      return { success: true };
    },

    // Readable by any operator: a console showing "2 changes awaiting
    // approval" is information the person at the console needs, and it
    // discloses only a count.
    "pending-count": async (room) => ({ success: true, count: pendingChanges.count(room) }),

    // `options` (all optional): `copyFrom` - another clue file in the room
    // whose hints start the new one, so a seasonal copy of a room's clues is
    // one step - and `settings`, the new file's record.
    "create-clue-file": async (room, roomId, fileName, options = {}) => {
      const target = roomRegistry.getRoom(roomId);
      if (!target) return { success: false, error: `Unknown room: ${roomId}` };

      // Append .json before validating, so "clues" stays a friendly input while
      // ".." / "../x" / hidden names are still refused outright.
      const withExtension =
        typeof fileName === "string" && !fileName.toLowerCase().endsWith(".json")
          ? `${fileName}.json`
          : fileName;

      const safeName = sanitiseClueFileName(withExtension, target);
      if (!safeName) return { success: false, error: "Invalid clue file name" };

      const fullPath = path.join(target.folderPath, safeName);
      if (fs.existsSync(fullPath)) {
        return { success: false, error: `${safeName} already exists` };
      }

      const { copyFrom, settings: settingsInput } = options || {};
      let containers = [];
      if (copyFrom) {
        const source = sanitiseClueFileName(copyFrom, target);
        if (!source || !containedRealPath(target.folderPath, path.join(target.folderPath, source))) {
          return { success: false, error: `No such clue file to copy: ${copyFrom}` };
        }
        try {
          containers = target.readClueFileAt(source).containers;
        } catch (error) {
          return safeFailure(target, "Reading the clue file to copy", error);
        }
      }
      const { settings, error: settingsError } = roomTheme.normaliseSettings(target, settingsInput);
      if (settingsError) return { success: false, error: settingsError };

      // Assigned straight away, as it always was - and so its record (or the
      // lack of one) applies, the same as assigning it from the dropdown.
      let applied;
      try {
        target.createClueFile(safeName, containers, settings);
        target.updateConfig("lastOpenedFile", safeName);
        applied = roomTheme.applyClueFileSettings(target);
        afterClueFileSettings(target, applied, getHaClient());
      } catch (error) {
        return safeFailure(target, "Creating the clue file", error);
      }
      displayHub.toControl("clues-changed", { fileName: safeName }, target);

      return {
        success: true,
        fileName: safeName,
        room: target.toJSON(),
        changed: applied ? applied.changed : {},
        missing: applied ? applied.missing : [],
      };
    },
  };
}

// Fire-and-forget handlers (today's ipcRenderer.send channels). `ctx.reply`
// sends an event back to just the client that sent the message (mirrors
// ipcMain.on's `event.reply`). `ctx.room` is the resolved room.
function buildEventHandlers() {
  const handlers = {
    // Report what actually happened. This used to reply "saved successfully"
    // unconditionally while Room.saveClues() swallowed its own errors, so a
    // room with no clue file bound flashed the board green and threw the work
    // away. Never acknowledge a write you did not make.
    "save-clues": (data, ctx) => {
      try {
        const { containers, fileName: requested } = clueSavePayload(data);
        const named = requested ? resolveClueFile(ctx.room, requested) : null;
        if (requested && !named) throw new Error(`No such clue file: ${requested}`);
        const fileName = ctx.room.saveClues(containers, named);
        ctx.reply("clues-saved", { ok: true, message: `Clues saved to ${fileName}`, fileName });

        // Tell the OTHER consoles the board on disk has moved on. Deliberately
        // a notice, not the new clues: a console with unsaved edits of its own
        // must not have them overwritten by someone else's save, so it asks
        // rather than reloading. The saver is excluded - it has the new board.
        displayHub.toControlExcept("clues-changed", cluesChangedNotice(ctx.room, fileName), ctx.room, ctx.ws);
      } catch (err) {
        console.error(`[room:${ctx.room.id}] Saving clues failed:`, err);
        ctx.reply("clues-saved", { ok: false, message: `Could not save clues: ${err.message}` });
      }
    },
    // The room clock is owned by the server (server/roomTimer.js). Control
    // clients send actions; they no longer report time. The old
    // "timer-update" channel is deliberately gone - a client that still sent
    // it would be trying to overwrite a running game's state.
    "timer-command": ({ action, ...payload } = {}, ctx) =>
      roomTimer.command(ctx.room, action, payload),
    // The Finish dialog has put the result on the guest screen. The five-minute
    // clear is NOT armed here any more - Stop arms it (withIntroLatch below) -
    // so this only matters when the result arrives after that clear has
    // already happened. See endResultShown in server/roomTimer.js.
    //
    // Named for what happened rather than joining the game-* family, which the
    // session layer owns (ipc/sessionHandlers.js).
    "end-result-shown": (_data, ctx) => roomTimer.endResultShown(ctx.room),
    // A console asking for the five-minute clear right now. Refused unless
    // that clear is actually pending - see endResetNow in server/roomTimer.js.
    "end-reset-now": (_data, ctx) => roomTimer.endResetNow(ctx.room),

    "to-second-window": ({ channel, data }, ctx) => {
      // Remember whether the intro video is on the guest screen, so a display
      // or preview that connects mid-video is shown it instead of a blank
      // rectangle. This is why the command centre showed nothing when it was
      // opened after Start: video-control is an event, and an event that has
      // already been sent reaches nobody who arrives afterwards.
      if (channel === "video-control") {
        const action = data && data.action;
        if (action === "toggle-play") ctx.room.videoPlaying = !ctx.room.videoPlaying;
        else if (action === "reset") ctx.room.videoPlaying = false;
      }
      displayHub.toDisplay(channel, data, ctx.room);
    },

    // A display or preview page has loaded its media and wants whatever it
    // missed. Only the intro needs it: the clock and clue arrive on connect,
    // and those are rendered as state, so an early one is merely redrawn.
    //
    // The intro used to be pushed on connect too, and that was the bug where
    // the clock did not start after some intros. A display that reloaded
    // mid-intro received it before it could act on it - dropped outright while
    // its scripts were still downloading, or handled before the video had a
    // src, which reports the intro over at once. Either way this latch was
    // answered wrongly: never, or immediately.
    //
    // The position is not replayed - the server does not know it - so a late
    // viewer sees the video from the start, and the clock waits for that
    // replay to end. Later than it should, but it starts.
    //
    // "play", not "toggle-play": idempotent, so it cannot pause an intro the
    // page already started from a Start that arrived while it loaded.
    "display-ready": (_data, ctx) => {
      if (ctx.room.videoPlaying) ctx.reply("video-control", { action: "play" });
    },

    "to-main-window": ({ channel, data }, ctx) => {
      // Only the real display reports this (see secondWindow.js), so it is a
      // reliable "the intro has finished".
      // The display tried every way it has of playing the intro and none
      // worked (secondWindow.js, fallBack()). Nothing is playing, so a display
      // that connects now must not be sent a catch-up for it - and the latch
      // is left ARMED: the game has not begun, and the intro the operator's
      // Try again plays is the one whose ending starts the clock.
      if (channel === "intro-failed") {
        ctx.room.videoPlaying = false;
        console.warn(`[room:${ctx.room.id}] The intro could not be played - the clock is waiting.`);
      }
      if (channel === "video-ended") {
        ctx.room.videoPlaying = false;

        // Start the clock HERE rather than in whichever console happens to be
        // open. This is the moment a game actually begins, and it must not
        // depend on a page still existing.
        if (ctx.room.startTimerAfterVideo) {
          ctx.room.startTimerAfterVideo = false;
          console.log(`[room:${ctx.room.id}] Intro finished - starting the clock.`);

          // Stopping the intro on every OTHER display is roomTimer's job, not
          // this handler's: the clock starting is what ends the intro, and it
          // can start by routes that never come through here. See the
          // becoming-running hook in server/roomTimer.js.
          roomTimer.command(ctx.room, "start");
        }
      }
      // Likewise only the real display reports audio-state (a preview never
      // does), so it is the room's real playback state. Remembered so a
      // console that connects later shows it - see the WS connect handler.
      if (channel === "audio-state" && data && data.track) {
        ctx.room.audioState[data.track] = data;
      }
      displayHub.toControl(channel, data, ctx.room);
    },
    // Clue state is owned by the room, not by a control page. Controls send
    // the whole selection; the server stores it, renders it to the displays
    // and mirrors it to every OTHER control so they stay in step.
    "clue-state": (state, ctx) => {
      const room = ctx.room;
      room.gameState = {
        clue: (state && state.clue) || null,
        controlClue: (state && state.controlClue) || null,
        clickedClueId: (state && state.clickedClueId) || null,
        shownClueIds: Array.isArray(state && state.shownClueIds) ? state.shownClueIds : [],
      };

      displayHub.toDisplay("display-clue", room.gameState.clue, room);
      displayHub.toControl("clue-state", room.gameState, room);
    },
    // Game history is room state, not page state. A console reports WHAT it
    // observed (it has the DOM context to classify a click); the server
    // stamps it with the authoritative clock, stores it, and mirrors the whole
    // log to every control in the room - including the console that sent it,
    // so there is exactly one code path that draws the list.
    "history-record": (entry, ctx) => {
      const room = ctx.room;
      if (!room.recordHistory(entry || {})) return;
      displayHub.toControl("history-updated", room.gameHistory, room);
    },
    "history-clear": (_data, ctx) => {
      const room = ctx.room;
      room.clearHistory();
      displayHub.toControl("history-updated", room.gameHistory, room);
    },
    // The authoritative-clock notifications plus `hint-sent`. Their (data)
    // signature already matches this router's handler(data, ctx).
    ...sessionHandlers.eventHandlers,

    "save-volumes": (volumes, ctx) => {
      // Each level only when sent: the Special Effects page's settings save
      // the Thunder light delay alone, which must not blank the volumes.
      for (const key of ["volume_music", "volume_sound", "volume_video"]) {
        if (volumes[key] !== undefined) ctx.room.updateConfig(key, volumes[key]);
      }
      // Presence check: older clients (and any other caller of save-volumes)
      // never send this field, so its absence must leave the room's saved
      // delay untouched rather than silently resetting it to 0.
      if (typeof volumes.speaker_delay_ms === "number" && Number.isFinite(volumes.speaker_delay_ms)) {
        const speakerDelayMs = Math.round(Math.min(10000, Math.max(0, volumes.speaker_delay_ms)));
        // Stored for the theme the room is wearing; see speakerDelayMsFor.
        const config = ctx.room.loadConfig();
        if (config.theme) {
          config.speaker_delay_by_theme = { ...config.speaker_delay_by_theme, [config.theme]: speakerDelayMs };
        } else {
          config.speaker_delay_ms = speakerDelayMs;
        }
        ctx.room.saveConfig(config);
      }
      // Same presence check as the speaker delay. Not per theme: the flashes
      // answer to the room's speakers, not to the intro video.
      if (typeof volumes.thunder_delay_ms === "number" && Number.isFinite(volumes.thunder_delay_ms)) {
        const thunderDelayMs = mediaHandlers.clampThunderDelayMs(volumes.thunder_delay_ms);
        const config = ctx.room.loadConfig();
        config.thunder_delay_ms = thunderDelayMs;
        ctx.room.saveConfig(config);
        // Other GMs' consoles show the new value; runThunder reads it at the next clap.
        displayHub.toControl("thunder-delay-changed", thunderDelayMs, ctx.room);
      }
      console.log(`[room:${ctx.room.id}] Volume levels updated in config:`, volumes);
    },
  };

  return withIntroLatch(handlers);
}

// The room's "the clock is waiting for the intro" latch, hung on the session
// layer's OWN lifecycle events rather than on channels of my own.
//
// This is the lesson of the merge. I had added `game-started` and
// `game-stopped` handlers, not knowing the session work already owned both
// channel names - and because its handlers are spread in after mine, mine were
// silently replaced. Worse than not working: sending one started a real
// analytics session. Two features had independently picked the obvious name
// for the same moment.
//
// Composing is the right answer anyway, even now the collision is known. The
// moments are identical - a game is starting, a game has stopped - so there
// should be ONE message for each, with two consumers, not two messages that
// have to be kept in step.
//
// The latch runs FIRST and synchronously: the session layer's handlers are
// fire-and-forget promises, and whether the clock waits for the intro must not
// depend on when one of those settles.
function withIntroLatch(handlers) {
  const also = (channel, extra) => {
    const existing = handlers[channel];
    handlers[channel] = (data, ctx) => {
      extra(data, ctx);
      // Returns whatever `existing` returns (undefined for every handler
      // except sessionHandlers' "game-started", which returns its outcome
      // promise) so the WS router's event-ack support below still sees it
      // through this wrapper.
      return existing ? existing(data, ctx) : undefined;
    };
  };

  also("game-started", (_data, ctx) => {
    ctx.room.startTimerAfterVideo = true;
    console.log(`[room:${ctx.room.id}] Game starting; the clock waits for the intro.`);
  });

  // Stop was pressed. A room with no intro video leaves play() pending
  // forever, and stopGame's video reset aborts it, firing a late "the intro
  // finished" milliseconds after Stop - which restarted the clock in front of
  // the guests until Fred tracked it down (a4b4360). His fix cleared a
  // renderer variable; the latch lives on the room now, so it is cleared here,
  // where it also survives the console closing.
  also("game-stopped", (_data, ctx) => {
    ctx.room.startTimerAfterVideo = false;

    // And the room goes back to empty five minutes from now. From Stop, not
    // from the Finish dialog being saved: the GM's paperwork must not decide
    // how long a room sits on its end screen. The pause stopGame() sends next
    // does not cancel it; a Start, a reset or Resume Session does.
    roomTimer.scheduleEndReset(ctx.room);
  });

  return handlers;
}

// Channels that switch a physical relay.
//
// They take a CONNECTION CONTEXT as their first argument, which is why they
// cannot live in buildInvokeHandlers' table: that dispatcher calls
// handler(room, ...args) and has no way to tell a handler who is asking.
//
// The context is built from the socket's real remote address. It is never
// built from anything the client sent, and in particular NOT from the existing
// `local=1` query parameter, which any client can set. Getting a camera's
// origin wrong mislabels a log line; getting a relay's origin wrong mislabels
// who unlocked a door.
function buildRelayCommandHandlers({ getRelayService }) {
  const relayService = () => (getRelayService ? getRelayService() : null);

  return {
    "relay-set": async (ctx, room, channelId, state) =>
      relayHandlers.setRelayChannel(relayService(), room, channelId, state, ctx),
    // Fires relays, so it belongs in THIS table: its commands are stamped with
    // the connection's real origin like any other.
    "relay-prepare": async (ctx, room) => relayHandlers.prepareRelayScreen(relayService(), room, ctx),
  };
}

function startLocalServer({
  port,
  host = "127.0.0.1",
  appRootPath,
  getHaClient,
  getCameraService,
  getRelayService,
  getHaWebrtcSessions,
  // settings/appSettingsStore.js and main.js's hook that repoints Home
  // Assistant after a save. Optional: without them the Settings channels
  // answer "not available" (tests).
  appSettings = null,
  applyHomeAssistantSettings = null,
  applyCameraStreamSettings = null,
  installUpdate,
  // Relaunches the app; only backup-restore uses it. Optional, so a server
  // started without one (tests) simply restores without restarting.
  restartApp,
  // { cert, key } from server/tlsConfig.js, or null for plain HTTP. HTTPS is
  // one server on the same port, not a second listener beside HTTP: a room
  // shortcut left on http:// should fail visibly, not quietly keep working
  // unencrypted.
  tls = null,
  // Mine lights starting by themselves when a bulb switches on
  // (lightHandlers.mineAutoStartAllowed). Off unless asked for, so a dev copy
  // or a test server never reacts to the venue's bulbs.
  autoMineLights = false,
}) {
  // One Home Assistant PTZ controller for the whole process - mirroring
  // haWebrtcSessions in main.js, not one per camera-ptz call - because its
  // per-camera repeat timers (a held pad button) must survive between
  // invoke messages and be torn down in exactly one place on shutdown (see
  // stop() below). callService is a thin adapter onto the same long-lived
  // haClient get-ha-areas/get-ha-entities already call through getHaClient();
  // this never opens a second connection to Home Assistant.
  // What each Home Assistant camera's device offers - its gear-panel
  // settings and, for a button camera like a Tapo, its move buttons. One per
  // process so its registry cache is shared by the panel and the pad.
  const cameraControlsDirectory = new CameraControlsDirectory({
    getClient: () => (getHaClient ? getHaClient() : null),
  });

  // A camera tile's presence badge: a Home Assistant state_changed for a
  // camera's person/motion sensor becomes a "camera-presence" message for the
  // consoles of that camera's room only. The HA client is one object for the
  // life of the process (main.js builds it before this server starts, and
  // reconnects reuse it), so one listener here covers every reconnect.
  const cameraPresence = new CameraPresence({
    listCameras: () => {
      const service = getCameraService ? getCameraService() : null;
      if (!service) return [];
      const all = [];
      for (const room of roomRegistry.listRooms()) {
        let cameras = [];
        try {
          cameras = service.storeFor(room).listCameras() || [];
        } catch {
          cameras = [];
        }
        for (const camera of cameras) all.push({ room, camera });
      }
      return all;
    },
    presenceSensor: (entityId) => cameraControlsDirectory.presenceSensor(entityId),
    push: (room, payload) => displayHub.toControl("camera-presence", payload, room),
  });
  const haClientForPresence = getHaClient ? getHaClient() : null;
  const onHaEventForPresence = (event) => {
    if (event && event.event_type === "state_changed") cameraPresence.handleStateChanged(event.data);
  };
  if (haClientForPresence) haClientForPresence.on("event", onHaEventForPresence);

  // Mine lights that start by themselves: a room's plain bulb switched on
  // joins the flicker, switched off leaves it (ipc/lightHandlers.js
  // handleMineStateChanged). Only rooms with Special effects on react, and
  // only on the server PC (autoMineLights).
  const onHaEventForMine = (event) => {
    if (!event || event.event_type !== "state_changed") return;
    for (const room of roomRegistry.listRooms()) {
      try {
        lightHandlers.handleMineStateChanged(getHaClient ? getHaClient() : null, room, event.data);
      } catch (error) {
        console.error(`[room:${room.id}] Mine lights could not follow ${event.data && event.data.entity_id}:`, error.message);
      }
    }
  };
  mineAutoStartOn = Boolean(autoMineLights);
  if (haClientForPresence && autoMineLights) haClientForPresence.on("event", onHaEventForMine);
  console.log(`[lights] Mine lights on switch-on: ${autoMineLights ? "on" : "off (not the server PC - see AUTO_MINE_LIGHTS)"}`);

  const haPtzController = new HomeAssistantPtz({
    callService: (domain, service, serviceData) => {
      const client = getHaClient ? getHaClient() : null;
      if (!client) return Promise.reject(new Error("Home Assistant is not connected."));
      return client.callService(domain, service, serviceData);
    },
    resolveButtons: (entityId) => cameraControlsDirectory.ptzButtons(entityId),
  });

  const realInvokeHandlers = buildInvokeHandlers({
    getHaClient,
    getCameraService,
    getRelayService,
    getHaWebrtcSessions,
    haPtzController,
    cameraControlsDirectory,
    cameraPresence,
    appSettings,
    applyHomeAssistantSettings,
    applyCameraStreamSettings,
    installUpdate,
    restartApp,
  });
  // Demo mode: the camera channels that would dial a camera or Home Assistant
  // (PTZ, controls, presets, stream URLs, connection tests) are answered from
  // the fake camera service instead - see demo/demoChannels.js.
  const invokeHandlers = demoMode.isDemo()
    ? { ...realInvokeHandlers, ...buildDemoCameraChannels({ getCameraService }) }
    : realInvokeHandlers;
  const relayCommandHandlers = buildRelayCommandHandlers({ getRelayService });
  const eventHandlers = buildEventHandlers();

  const scheme = tls ? "https" : "http";
  const onRequest = (req, res) => {
    // Demo mode: once DEMO_EXPIRES has passed, every request gets the expiry
    // page and nothing else is served.
    if (demoMode.isExpired()) {
      const page = Buffer.from(demoMode.expiredPageHtml(), "utf8");
      req.resume();
      res.writeHead(503, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": page.length,
        "Cache-Control": "no-store",
      });
      res.end(page);
      return;
    }
    handleHttpRequest(req, res, { appRootPath, getCameraService });
  };
  const httpServer = tls
    ? https.createServer({ cert: tls.cert, key: tls.key }, onRequest)
    : http.createServer(onRequest);

  const wss = new WebSocketServer({ server: httpServer, path: "/ws" });

  // The weak-connection heartbeat.
  //
  // Browser JS cannot see WebSocket ping/pong frames (those are handled below
  // the JS layer), so "is this socket actually alive" has to be an ordinary
  // application message a client CAN see. Every open client gets one every
  // 5s; webShim.js treats any incoming message - this one included - as proof
  // of life, and warns or reconnects on its own timers if they stop arriving.
  // This interval carries no per-client state and never touches a room, so it
  // is unconditional - unlike roomTimer's clocks, there is nothing here to
  // pause when a room is idle.
  const HEARTBEAT_INTERVAL_MS = 5000;
  const heartbeatInterval = setInterval(() => {
    // Demo mode: sockets that were open when the demo expired are closed.
    if (demoMode.isExpired()) {
      for (const client of wss.clients) client.close(DEMO_EXPIRED_CLOSE_CODE, "This demo has expired");
      return;
    }
    const payload = JSON.stringify({ type: "heartbeat" });
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) client.send(payload);
    }
  }, HEARTBEAT_INTERVAL_MS);

  wss.on("connection", (ws, req) => {
    const url = new URL(req.url, "http://localhost");

    if (demoMode.isExpired()) {
      ws.close(DEMO_EXPIRED_CLOSE_CODE, "This demo has expired");
      return;
    }

    // Same gate as HTTP. 4401 is a private close code the client recognises as
    // "authenticate and try again" (see webShim.js).
    if (!auth.isAuthorised(req, url)) {
      console.warn("[localServer] Rejecting unauthorised WS client");
      ws.close(4401, "Not authorised");
      return;
    }
    const requestedRole = url.searchParams.get("role");
    const role =
      requestedRole === "display"
        ? "display"
        : requestedRole === "preview"
        ? "preview"
        : "control";
    const requestedRoomId = url.searchParams.get("room");

    const room = roomRegistry.resolveRoom(requestedRoomId);
    if (!room) {
      console.warn(`[localServer] Rejecting WS client for unknown room: ${requestedRoomId}`);
      ws.close(4004, `Unknown room: ${requestedRoomId}`);
      return;
    }

    // Clients on the server PC itself (the Electron windows) declare local=1,
    // so venue audio can stay targeted at that machine - see
    // displayHub.toLocalControl().
    //
    // NOTE this is a CLIENT-SUPPLIED flag. Any browser can append local=1. It
    // is fine for deciding where audio plays and must never be used as a
    // security or provenance signal.
    const local = url.searchParams.get("local") === "1";

    // The provenance signal that IS trustworthy: the socket's real address.
    // Stamped onto every relay command so the audit log can say whether a door
    // was unlocked from the venue or from somewhere else. See
    // ipc/relayHandlers.js.
    const relayContext = {
      origin: auth.isLoopback(req) ? "on-site" : "remote",
      client: (req.socket && req.socket.remoteAddress) || null,
      role,
    };

    displayHub.registerWsClient(ws, role, room, { local });

    // Elevation is keyed by connection, so it must not outlive one - both
    // because a stale entry would be a leak and because "gone on reload" is
    // the property this whole mechanism is for.
    ws.on("close", () => auth.dropElevation(ws));
    console.log(
      `[localServer] WS client connected (role: ${role}, room: ${room.id}${local ? ", local" : ""})`
    );

    // Hand the newcomer the room's real state straight away, so a page opened
    // mid-game shows the running clock and the clue already on the display
    // instead of a fresh 60:00 and a blank board.
    roomTimer.sendCurrentState(ws, room);
    if (role === "control") {
      displayHub.sendEventToClient(ws, "clue-state", room.gameState);
      // A console joining mid-game gets the log so far, for the same reason it
      // gets the clock and the clue board: it should show the game in
      // progress, not an empty panel.
      displayHub.sendEventToClient(ws, "history-updated", room.gameHistory);
      // And the language the room is being played in, if one is set. Without
      // this a reload - or a remote console joining - silently reverted to the
      // untranslated board mid-game.
      const translation = room.activeTranslation();
      if (translation) displayHub.sendEventToClient(ws, "translation-loaded", translation);
      // And what the room's audio is doing, so the music button does not show
      // "play" over a track the display started before this console opened.
      for (const state of Object.values(room.audioState)) {
        displayHub.sendEventToClient(ws, "audio-state", state);
      }
    } else {
      // Displays and previews alike render the clue, not the control state.
      displayHub.sendEventToClient(ws, "display-clue", room.gameState.clue);

      // The intro, if one is running, is NOT sent here. The page asks for it
      // with display-ready once it can use it - see that handler.
    }

    ws.on("message", async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch (error) {
        console.error("[localServer] Malformed WS message:", error);
        return;
      }

      if (demoMode.isExpired()) {
        ws.close(DEMO_EXPIRED_CLOSE_CODE, "This demo has expired");
        return;
      }

      // A message may target a different room than the socket's default -
      // the admin page uses this to act on rooms it isn't connected to.
      // An override is honoured only for channels that are safe to aim
      // elsewhere - see ROOM_LOCKED_CHANNELS.
      // --- admin gate ---------------------------------------------------
      //
      // Enforced HERE rather than inside each handler, so a channel cannot be
      // added later and quietly miss the check. With no ADMIN_PASSWORD set
      // nothing is gated and the app behaves exactly as it did before - the
      // protection is opt-in, and its absence is stated plainly in the admin
      // area rather than faked.
      const needsApproval = auth.adminEnabled() && !auth.isElevated(ws);

      // Elevation itself. Special-cased because it is about the CONNECTION,
      // not a room, so it never reaches the room-scoped handler tables.
      if (msg.channel === "admin-unlock") {
        const ok = auth.elevate(ws, msg.args && msg.args[0]);
        if (!ok) {
          console.warn(
            `[localServer] Failed admin unlock from ${req.socket.remoteAddress}`
          );
        }
        return ws.send(
          JSON.stringify({
            type: "invoke-reply",
            id: msg.id,
            ok: true,
            result: {
              success: ok,
              error: ok ? null : "Wrong admin password",
              expiresInMs: auth.elevationRemainingMs(ws),
            },
          })
        );
      }

      if (msg.channel === "admin-lock") {
        auth.dropElevation(ws);
        return ws.send(
          JSON.stringify({ type: "invoke-reply", id: msg.id, ok: true, result: { success: true } })
        );
      }

      if (msg.channel === "admin-status") {
        return ws.send(
          JSON.stringify({
            type: "invoke-reply",
            id: msg.id,
            ok: true,
            result: {
              success: true,
              // "Not configured" is a different answer from "locked", and the
              // admin area says which.
              configured: auth.adminEnabled(),
              // Offered once, and only to a browser on the server PC itself.
              // An operator who can reach a room over the LAN has every
              // right to run it and none to read the password that governs
              // what rooms ARE, so this uses the socket.s real address
              // rather than the client-supplied local=1 flag.
              generatedPassword: auth.isLoopback(req)
                ? auth.generatedAdminPassword()
                : null,
              elevated: auth.isElevated(ws),
              expiresInMs: auth.elevationRemainingMs(ws),
              idleTimeoutMs: auth.ADMIN_IDLE_MS,
            },
          })
        );
      }

      // "I have written it down." Dismissing is deliberately NOT an admin
      // action: the whole point of the generated password is that nobody has
      // used it yet, so requiring elevation to clear it would be a lock whose
      // key is the thing behind it. Loopback-only, matching the reveal.
      if (msg.channel === "admin-ack-generated") {
        if (auth.isLoopback(req)) auth.clearGeneratedAdminPassword();
        return ws.send(
          JSON.stringify({
            type: "invoke-reply",
            id: msg.id,
            ok: true,
            result: { success: true },
          })
        );
      }

      // --- demo locks ---------------------------------------------------
      //
      // Refused here, before the admin gate and before any handler, so a
      // locked channel can never run - elevated or not - and the answer is
      // the same sentence everywhere. A no-op outside demo mode.
      const demoLock = demoMode.lockMessageFor(msg.channel);
      if (demoLock) {
        console.warn(`[localServer] Demo mode refused "${msg.channel}"`);
        if (msg.type === "invoke") {
          return ws.send(
            JSON.stringify({ type: "invoke-reply", id: msg.id, ok: true, result: demoMode.lockedResult(demoLock) })
          );
        }
        if (msg.channel === "save-clues") {
          return displayHub.sendEventToClient(ws, "clues-saved", {
            ok: false,
            pending: false,
            message: demoLock,
            roomId: room.id,
          });
        }
        return;
      }

      if (ADMIN_ONLY_CHANNELS.has(msg.channel) && needsApproval) {
        console.warn(`[localServer] Refused "${msg.channel}" - admin password required`);
        if (msg.type === "invoke") {
          return ws.send(
            JSON.stringify({
              type: "invoke-reply",
              id: msg.id,
              ok: true,
              result: { success: false, needsAdmin: true, error: "Admin password required" },
            })
          );
        }
        return;
      }

      const wantsOtherRoom = Boolean(msg.room) && msg.room !== room.id;
      const locked = ROOM_LOCKED_CHANNELS.has(msg.channel);

      if (wantsOtherRoom && locked) {
        console.warn(
          `[localServer] Refused "${msg.channel}" aimed at room "${msg.room}" ` +
            `from a client connected to "${room.id}" - live-game channels are ` +
            `pinned to their own room.`
        );
      }

      const msgRoom = msg.room && !locked ? roomRegistry.getRoom(msg.room) : room;

      // --- proposal interception -----------------------------------------
      //
      // Intercepted before dispatch rather than branched inside each handler:
      // the handler's job is to DO the thing, and it should not have to know
      // whether it is allowed to yet. It also means the approved path runs the
      // exact same code as the direct path (see applyPendingChange).
      // Note the condition: `adminEnabled()`, NOT `needsApproval`.
      //
      // These channels propose even for a connection that is already elevated,
      // and that is the whole point. Elevation is connection-wide and lasts 15
      // minutes, so unlocking to change a room's intro video used to silently
      // grant direct clue saves for the rest of that window - the change went
      // live, reached every console, and never appeared on the admin page.
      // Nothing had leaked and no gate was broken, but the queue had quietly
      // stopped being a record of anything.
      //
      // So the rule is now: every content change is PROPOSED. An admin's
      // approval can be instant - one click on the bar the console shows, or
      // on the Rooms page - but it is a separate, deliberate act, and the queue
      // is therefore a complete record of what changed and who approved it.
      const buildProposal = PROPOSAL_CHANNELS[msg.channel];
      if (buildProposal && auth.adminEnabled() && msgRoom) {
        const args = msg.type === "invoke" ? msg.args || [] : [msg.data];
        let entry;
        try {
          entry = pendingChanges.propose(msgRoom, {
            ...buildProposal(msgRoom, args),
            requestedBy: req.socket.remoteAddress || "unknown",
          });
        } catch (error) {
          console.error(`[room:${msgRoom.id}] Could not record a proposal:`, error);
          entry = null;
        }

        const message = entry
          ? "Sent to an admin for approval - it is saved, but not live yet."
          : "Could not record the change for approval.";

        broadcastPendingCount(msgRoom);
        console.log(
          `[room:${msgRoom.id}] "${msg.channel}" from ${req.socket.remoteAddress} ` +
            `queued for approval${entry ? ` as ${entry.id}` : " (FAILED)"}`
        );

        if (msg.type === "invoke") {
          return ws.send(
            JSON.stringify({
              type: "invoke-reply",
              id: msg.id,
              ok: true,
              result: { success: Boolean(entry), pending: Boolean(entry), error: entry ? null : message, message },
            })
          );
        }
        // Fire-and-forget channels answer on their own reply channel. Only
        // save-clues is one today, and the console already listens there.
        //
        // The proposal's id goes back with it so the console can offer "unlock
        // and apply this now" to someone who turns out to have the admin
        // password. Approving THIS entry rather than re-saving is what stops
        // that leaving a duplicate behind in the queue.
        return displayHub.sendEventToClient(ws, "clues-saved", {
          ok: Boolean(entry),
          pending: Boolean(entry),
          message,
          pendingId: entry ? entry.id : null,
          roomId: msgRoom.id,
        });
      }

      if (msg.type === "invoke") {
        const relayCommand = relayCommandHandlers[msg.channel];
        const handler = invokeHandlers[msg.channel];
        let ok = true;
        let result;
        let error;
        try {
          if (!relayCommand && !handler) throw new Error(`Unknown channel: ${msg.channel}`);
          if (!msgRoom) throw new Error(`Unknown room: ${msg.room}`);
          result = relayCommand
            ? await relayCommand(relayContext, msgRoom, ...(msg.args || []))
            : await handler(msgRoom, ...(msg.args || []));
        } catch (err) {
          ok = false;
          error = err.message;
        }
        if (!needsApproval) auth.touchElevation(ws);
        ws.send(JSON.stringify({ type: "invoke-reply", id: msg.id, ok, result, error }));
      } else if (msg.type === "event") {
        const handler = eventHandlers[msg.channel];
        if (!handler) {
          console.warn(`[localServer] Unknown event channel: ${msg.channel}`);
          return;
        }
        if (!msgRoom) {
          console.warn(`[localServer] Event for unknown room: ${msg.room}`);
          return;
        }
        const outcome = handler(msg.data, {
          room: msgRoom,
          ws,
          reply: (channel, data) => displayHub.sendEventToClient(ws, channel, data),
        });

        // Confirmation for a caller that asked for one (an `id` rode along
        // with the event, exactly like an invoke's), without turning the
        // channel into an invoke: every effect above already ran, fire-and-
        // forget, the moment `handler` was called - this only reports what it
        // resolved to, once it does. Today only "game-started" returns a
        // promise here (see sessionHandlers.js and withIntroLatch's `also`
        // above); every other event handler returns undefined and this block
        // is a no-op for it, id or not.
        if (outcome && typeof outcome.then === "function") {
          const ackId = msg.id;
          outcome
            .then((result) => {
              if (!ackId) return;
              ws.send(
                JSON.stringify({ type: "event-ack", id: ackId, channel: msg.channel, ok: true, result })
              );
            })
            .catch((error) => {
              // The handler itself already logged this failure - this
              // .catch exists only so a promise nobody asked to be told about
              // does not become an unhandled rejection, and so an id DOES get
              // told.
              if (!ackId) return;
              ws.send(
                JSON.stringify({
                  type: "event-ack",
                  id: ackId,
                  channel: msg.channel,
                  ok: false,
                  error: error.message,
                })
              );
            });
        }
      }
    });
  });

  // PLAN.md Phase 4: the host is configurable now, but binding beyond loopback
  // without an access token is refused outright - that combination would put
  // room control and a file-write endpoint on the network. See server/auth.js.
  //
  // PLAN.md Phase 3: the Electron windows load their pages FROM this server, so
  // they must not be created until it is actually listening.
  const ready = new Promise((resolve, reject) => {
    try {
      auth.assertSafeToBind(host);
    } catch (error) {
      return reject(error);
    }

    httpServer.once("error", reject);
    httpServer.listen(port, host, () => {
      console.log(`[localServer] Listening on ${scheme}://${host}:${port} - ${auth.describe(host)}`);
      resolve();
    });
  });

  return {
    ready,
    // Always loopback: this is what the Electron windows load from, and they
    // run on this machine. Binding 0.0.0.0 does not change that. `localhost`
    // rather than 127.0.0.1 is also what the HTTPS certificate is expected to
    // name for this machine - see server/tlsConfig.js.
    origin: `${scheme}://localhost:${port}`,
    httpServer,
    wss,
    stop: () =>
      new Promise((resolve) => {
        // Clear any running room clocks first - a stray interval would keep
        // the process alive after the server closed.
        roomTimer.stopAll(roomRegistry.listRooms());
        // Same reason: the heartbeat above is unconditional and would
        // otherwise keep firing (and keep the process alive) after nothing is
        // left to receive it.
        clearInterval(heartbeatInterval);
        // Same reason: a held pad button's repeat timer must not keep
        // re-nudging a camera (or keep the process alive) after the server
        // that could still receive its "stop" message has gone away.
        haPtzController.stopAll();
        if (haClientForPresence) haClientForPresence.removeListener("event", onHaEventForPresence);
        wss.close(() => httpServer.close(resolve));
      }),
  };
}

// buildEventHandlers is exported for the tests only: it is a pure factory, so
// the intro/clock handshake can be driven message by message without standing
// up a server or a socket. See test/introVideoStop.test.js.
// The channel gates are exported so a test can pin WHICH channels they hold.
// Both lists are judgement calls about what an unaccompanied operator may do on
// a live venue, and the reasoning lives in the comments above them - a test is
// what stops a channel being added to either one by association with its
// neighbours. See test/channelGates.test.js.
module.exports = {
  startLocalServer,
  buildEventHandlers,
  ADMIN_ONLY_CHANNELS,
  ROOM_LOCKED_CHANNELS,
  // For tests: the Sounds panel (test/soundEffects.test.js).
  SOUND_EFFECTS,
  sfxToggle,
  sfxState,
  // For tests: which file a queued clue board belongs to, and what approving
  // it writes (test/hintEdit.test.js).
  PROPOSAL_CHANNELS,
  applyPendingChange,
  // For tests: static file serving (server/staticCache.test.js).
  serveFile,
  // For tests: what is reachable before sign-in (test/loginPublicAssets.test.js).
  isPublicAsset,
  // For tests: the media pickers and the display background
  // (test/roomWallpaper.test.js).
  listRoomMedia,
  assignRoomMedia,
  // For tests: Special effects switched off (test/specialEffects.test.js).
  afterClueFileSettings,
};
