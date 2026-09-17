// Which languages a room can be played in, and how a translation file on disk
// says which language it holds.
//
// This replaces a native "Select translation" file dialog in the Electron menu
// (menu.js, removed with this module). That dialog had three problems this
// module exists to fix:
//
//   1. it only existed on the venue PC, so a remote console could not change
//      the language at all;
//   2. it made a GM browse a folder of ~80 photos and MP3s mid-game, with
//      nothing to stop them picking a translation for a different clue set;
//   3. the FILE NAME was the only label. "Dutch" was known only because
//      someone typed it, so the app could never show "Nederlands", never show
//      which language was running, and never list what a room even had.
//
// So a language is now a CODE (`nl`), the config stores the code, and the file
// is found by scanning the room folder. A code is a name the app understands;
// a path is not.
//
// ---------------------------------------------------------------------------
// Two accepted file-name shapes
// ---------------------------------------------------------------------------
//
// A translation is a sibling of the clue file it translates, because that is
// what it is: clues are matched by `uniqueID` at send time
// (clues_section/clues.js:sendCurrentClue), so a translation is only meaningful
// against one clue set. `Gold Heist - Xmas.json` is a different clue set and
// has its own translations.
//
//   canonical   "Gold Heist.nl.json"      <stem>.<code>.json
//   legacy      "Gold Heist Dutch.json"   <stem> <English name>.json
//
// The legacy shape is supported deliberately and permanently, not as a
// deprecation window. `data/` is gitignored - the venue's room folders are
// THEIRS, not something a release can rewrite - so requiring the canonical
// spelling would mean telling an operator to go and rename files before the
// dropdown worked. Reading both shapes means the feature simply works on the
// files that are already there, and an operator who prefers the short spelling
// can rename at their leisure.
//
// Codes are matched case-insensitively, and a region is allowed (`pt-BR`,
// `en-NZ`) so a room can distinguish variants when it needs to.

const path = require("path");

// Native names, because the person choosing is the person who reads that
// language: a Dutch-speaking GM scans for "Nederlands", not for "Dutch". The
// English name is kept too - it is what the legacy file names are spelled with,
// and what an English-speaking GM would search a list for.
//
// Not an exhaustive ISO 639 table on purpose. This is the list a live-escape
// venue picks from, and an unknown code still works (see describe()): it just
// shows as the code itself rather than a name. `mi` and `en-NZ` are here
// because the rooms are Central Otago ones.
const LANGUAGES = {
  en: { name: "English", english: "English" },
  "en-nz": { name: "English (NZ)", english: "English (NZ)" },
  nl: { name: "Nederlands", english: "Dutch" },
  fr: { name: "Français", english: "French" },
  de: { name: "Deutsch", english: "German" },
  es: { name: "Español", english: "Spanish" },
  it: { name: "Italiano", english: "Italian" },
  pt: { name: "Português", english: "Portuguese" },
  "pt-br": { name: "Português (BR)", english: "Brazilian Portuguese" },
  pl: { name: "Polski", english: "Polish" },
  da: { name: "Dansk", english: "Danish" },
  sv: { name: "Svenska", english: "Swedish" },
  no: { name: "Norsk", english: "Norwegian" },
  fi: { name: "Suomi", english: "Finnish" },
  is: { name: "Íslenska", english: "Icelandic" },
  cs: { name: "Čeština", english: "Czech" },
  sk: { name: "Slovenčina", english: "Slovak" },
  sl: { name: "Slovenščina", english: "Slovenian" },
  hr: { name: "Hrvatski", english: "Croatian" },
  hu: { name: "Magyar", english: "Hungarian" },
  ro: { name: "Română", english: "Romanian" },
  bg: { name: "Български", english: "Bulgarian" },
  el: { name: "Ελληνικά", english: "Greek" },
  ru: { name: "Русский", english: "Russian" },
  uk: { name: "Українська", english: "Ukrainian" },
  tr: { name: "Türkçe", english: "Turkish" },
  he: { name: "עברית", english: "Hebrew" },
  ar: { name: "العربية", english: "Arabic" },
  hi: { name: "हिन्दी", english: "Hindi" },
  th: { name: "ไทย", english: "Thai" },
  vi: { name: "Tiếng Việt", english: "Vietnamese" },
  id: { name: "Bahasa Indonesia", english: "Indonesian" },
  ms: { name: "Bahasa Melayu", english: "Malay" },
  ja: { name: "日本語", english: "Japanese" },
  ko: { name: "한국어", english: "Korean" },
  zh: { name: "中文", english: "Chinese" },
  "zh-tw": { name: "繁體中文", english: "Traditional Chinese" },
  mi: { name: "Te Reo Māori", english: "Maori" },
  ca: { name: "Català", english: "Catalan" },
  af: { name: "Afrikaans", english: "Afrikaans" },
};

// `xx` or `xx-YY`. Deliberately narrow: a code is going to end up in a file
// name and in a config file, and anything looser would let a GM's typo become
// a language the app pretends to know.
const CODE_PATTERN = /^[a-z]{2,3}(-[a-z0-9]{2,4})?$/;

function normaliseCode(code) {
  if (typeof code !== "string") return null;
  const lower = code.trim().toLowerCase();
  if (!CODE_PATTERN.test(lower)) return null;
  return lower;
}

// A code the app does not know is still a language - it renders as the code
// itself. Refusing it would mean a venue with a language outside the table
// above has to wait for a release to play a game in it.
function describe(code) {
  const normalised = normaliseCode(code);
  if (!normalised) return null;
  const known = LANGUAGES[normalised];
  return {
    code: normalised,
    name: known ? known.name : normalised.toUpperCase(),
    english: known ? known.english : normalised.toUpperCase(),
    known: Boolean(known),
  };
}

/** "Gold Heist.json" -> "Gold Heist". */
function clueStem(clueFileName) {
  if (typeof clueFileName !== "string" || !clueFileName) return null;
  return path.basename(clueFileName, path.extname(clueFileName));
}

/** The canonical name for a new translation: "Gold Heist" + "nl" -> "Gold Heist.nl.json". */
function fileNameFor(clueFileName, code) {
  const stem = clueStem(clueFileName);
  const normalised = normaliseCode(code);
  if (!stem || !normalised) return null;
  return `${stem}.${normalised}.json`;
}

// English name -> code, for the legacy shape. Built once from the table so the
// two can never disagree.
const ENGLISH_NAME_TO_CODE = new Map(
  Object.entries(LANGUAGES).map(([code, entry]) => [entry.english.toLowerCase(), code])
);

/**
 * Which language, if any, a file in the room folder is a translation of the
 * given clue file into.
 *
 * Returns null for the clue file itself, for a different clue set's files, and
 * for anything that is not a translation (the room's config, its camera list,
 * an unrelated .json). Callers use that to keep translations out of the
 * clue-file picker as well as to build the language list.
 *
 * @param {string} fileName a file name in the room folder (no directory part)
 * @param {string} clueFileName the room's bound clue file
 * @returns {string|null} a normalised language code
 */
function parseTranslationFileName(fileName, clueFileName) {
  if (typeof fileName !== "string") return null;
  const stem = clueStem(clueFileName);
  if (!stem) return null;

  const extension = path.extname(fileName);
  if (extension.toLowerCase() !== ".json") return null;

  const fileStem = path.basename(fileName, extension);
  // The clue file translates nothing - it IS the original.
  if (fileStem.toLowerCase() === stem.toLowerCase()) return null;

  const lowerStem = stem.toLowerCase();
  const lowerFileStem = fileStem.toLowerCase();
  if (!lowerFileStem.startsWith(lowerStem)) return null;

  // Whatever follows the clue file's stem: ".nl" or " Dutch".
  const suffix = fileStem.slice(stem.length);

  // Canonical: "Gold Heist.nl.json".
  if (suffix.startsWith(".")) return normaliseCode(suffix.slice(1));

  // Legacy: "Gold Heist Dutch.json". Matched against the English names only -
  // a separator plus a word that happens to be a language.
  const words = suffix.trim();
  if (!words) return null;
  const code = ENGLISH_NAME_TO_CODE.get(words.toLowerCase());
  return code || null;
}

module.exports = {
  LANGUAGES,
  describe,
  normaliseCode,
  clueStem,
  fileNameFor,
  parseTranslationFileName,
};
