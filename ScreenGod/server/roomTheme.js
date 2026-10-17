// A clue file's settings record - its console theme and the video, sound and
// music that go with it - and the switch-over when that file is assigned
// (Room.applyClueFileSettings), plus the broadcasts that make every console
// and the players' screen follow.
//
// Its own module because two places assign a clue file - the Rooms page
// (localServer's assign-clue-file and create-clue-file) and the server PC's
// native File > Open (menu.js) - and a clue file with a record has to switch
// the room the same way from either.

const fs = require("fs");
const path = require("path");
const displayHub = require("./displayHub.js");
const { ROOM_THEMES, ROOM_FIGURES, ACCENT_COLOUR, CLUE_FILE_SWITCHES } = require("./room.js");
const { speakerDelayMsFor } = require("../ipc/mediaHandlers.js");

const AUDIO = new Set([".mp3", ".wav", ".ogg", ".m4a"]);
const VIDEO = new Set([".mp4"]);
// The players' display background - the same images assign-room-media takes.
const IMAGE = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

// The media slots a record may set, and what each takes. Sound and music share
// extensions; the record names its file for each outright, so nothing has to
// guess which is which.
const THEME_MEDIA_SLOTS = {
  video: { extensions: VIDEO },
  sound: { extensions: AUDIO },
  music: { extensions: AUDIO },
  wallpaper: { extensions: IMAGE },
};

// The event each slot broadcasts - the same ones the menu and the console's
// media pickers send, so the display plays it and every console relabels.
const MEDIA_CHANNEL = {
  music: "music-selected",
  video: "video-selected",
  sound: "sound-selected",
  wallpaper: "wallpaper-selected",
};

function broadcast(room, result) {
  for (const [kind, fileName] of Object.entries(result.changed)) {
    if (!MEDIA_CHANNEL[kind]) continue; // a switch - below
    if (fileName) {
      displayHub.sendMediaToDisplay(MEDIA_CHANNEL[kind], fileName, room);
      displayHub.sendMediaToControl(MEDIA_CHANNEL[kind], fileName, room);
    } else {
      displayHub.toDisplay(MEDIA_CHANNEL[kind], null, room);
      displayHub.toControl(MEDIA_CHANNEL[kind], null, room);
    }
    console.log(`[room:${room.id}] ${kind} set to ${fileName} by its clue file`);
  }
  // Open consoles hide or show the Effects and Lights buttons at once, as for
  // set-room-special-effects. Mine lights on switch-on comes with it and is
  // read when a bulb switches on, so it needs no message.
  if ("special_effects" in result.changed) {
    displayHub.toControl("special-effects-changed", result.changed.special_effects, room);
    console.log(`[room:${room.id}] Special effects ${result.changed.special_effects ? "on" : "off"} by its clue file`);
  }
  displayHub.toControl(
    "theme-changed",
    { theme: result.theme, accent: result.accent || null, figure: result.figure || null },
    room
  );

  // The speaker delay is per theme, so the room's consoles and display follow
  // the theme they just switched to.
  const config = room.loadConfig();
  const delay = speakerDelayMsFor(config);
  displayHub.toDisplay("speaker-delay-changed", delay, room);
  displayHub.toControl("speaker-delay-changed", delay, room);

  // Music starts by itself on a display that has just loaded it (the display
  // autoplays on music-selected). A theme that leaves the music alone would
  // otherwise leave a paused room silent, so resend the current track.
  if (!("music" in result.changed) && config.music) {
    displayHub.sendMediaToDisplay(MEDIA_CHANNEL.music, config.music, room);
  }
}

// After a clue file is assigned: whatever its record asks for, or back to
// normal for a file without one. Null when nothing changed.
function applyClueFileSettings(room) {
  const result = room.applyClueFileSettings(THEME_MEDIA_SLOTS);
  if (result) broadcast(room, result);
  return result;
}

// What the Rooms page offers in a record's dropdowns: the themes, the dock
// figures, and the room folder's files for each media slot.
function settingsChoices(room) {
  let files = [];
  try {
    files = fs
      .readdirSync(room.folderPath)
      .filter((name) => !name.startsWith("."))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    /* no folder yet - nothing to offer */
  }
  const media = {};
  for (const [kind, slot] of Object.entries(THEME_MEDIA_SLOTS)) {
    media[kind] = files.filter((name) => slot.extensions.has(path.extname(name).toLowerCase()));
  }
  return { themes: ROOM_THEMES, figures: ROOM_FIGURES, media };
}

// A record as the Rooms page sent it, checked and trimmed to what is allowed:
// a known theme or none, a "#rrggbb" theme colour or none, a known dock figure
// or none, media that is in
// the room folder, and Special effects on, off or unset. Blank entries are dropped, so "no change" is simply
// absent. Returns `{ settings }`, or `{ error }` naming the first thing that
// is wrong - a record is refused rather than saved half-right.
function normaliseSettings(room, input) {
  if (input == null) return { settings: null };
  if (typeof input !== "object" || Array.isArray(input)) return { error: "Settings must be an object" };

  const choices = settingsChoices(room);
  const settings = {};

  if (input.theme) {
    if (!ROOM_THEMES.includes(input.theme)) return { error: `Unknown theme: ${input.theme}` };
    settings.theme = input.theme;
  }
  if (input.accent) {
    if (typeof input.accent !== "string" || !ACCENT_COLOUR.test(input.accent)) {
      return { error: `Not a colour: ${input.accent}` };
    }
    settings.accent = input.accent.toLowerCase();
  }
  if (input.figure) {
    if (!ROOM_FIGURES.includes(input.figure)) return { error: `Unknown figure: ${input.figure}` };
    settings.figure = input.figure;
  }
  for (const kind of Object.keys(THEME_MEDIA_SLOTS)) {
    const name = input[kind];
    if (!name) continue;
    if (typeof name !== "string" || !choices.media[kind].includes(name)) {
      return { error: `No ${kind} file called "${name}" in this room's folder` };
    }
    settings[kind] = name;
  }
  // On, off, or absent for "leave the room's own". The form sends "on"/"off".
  for (const key of CLUE_FILE_SWITCHES) {
    const value = input[key];
    if (value === "" || value == null) continue;
    if (value === true || value === "on") settings[key] = true;
    else if (value === false || value === "off") settings[key] = false;
    else return { error: `${key} must be on or off` };
  }
  return { settings: Object.keys(settings).length ? settings : null };
}

module.exports = {
  THEME_MEDIA_SLOTS,
  applyClueFileSettings,
  settingsChoices,
  normaliseSettings,
};
