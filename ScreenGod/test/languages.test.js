// Language selector tests.
//
// Two halves, matching the code's own split:
//
//   1. server/languages.js - the pure naming rules. Which file names count as a
//      translation of which clue file, both spellings, and what a code resolves
//      to. No fs, no room.
//
//   2. Room language state, driven against a real temp room folder: discovery,
//      coverage counting, refusing a language the room has no file for, and the
//      fallback that keeps a room configured by the OLD native file picker
//      playing in the language it was left in.
//
// The fake `electron` is the same one test/config.test.js installs, and for the
// same reason: the module graph under roomRegistry reaches path.js, which
// touches Electron's `app` at require time.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const appRoot = path.join(__dirname, "..");
const tempAppRoot = fs.mkdtempSync(path.join(os.tmpdir(), "screengod-languages-"));
const dataFolderPath = path.join(tempAppRoot, "data");

const electronId = require.resolve("electron", { paths: [appRoot] });
require.cache[electronId] = new Module(electronId, null);
require.cache[electronId].filename = electronId;
require.cache[electronId].loaded = true;
require.cache[electronId].exports = {
  app: { isPackaged: false, getAppPath: () => tempAppRoot },
};

const languages = require("../server/languages.js");
const roomRegistry = require("../server/roomRegistry.js");
roomRegistry.configure({ getDataFolderPath: () => dataFolderPath });

// ---------------------------------------------------------------------------
// 1. Naming rules
// ---------------------------------------------------------------------------

test("the canonical shape is <clue stem>.<code>.json", () => {
  assert.equal(languages.parseTranslationFileName("Gold Heist.nl.json", "Gold Heist.json"), "nl");
  assert.equal(languages.parseTranslationFileName("Gold Heist.fr.json", "Gold Heist.json"), "fr");
  assert.equal(languages.fileNameFor("Gold Heist.json", "de"), "Gold Heist.de.json");
});

test("the legacy shape - '<stem> <English name>.json' - is still read", () => {
  // data/ is gitignored, so the venue's own folders cannot be renamed by a
  // release. These names have to keep working, not merely work for one version.
  assert.equal(languages.parseTranslationFileName("Gold Heist Dutch.json", "Gold Heist.json"), "nl");
  assert.equal(
    languages.parseTranslationFileName("Gold Heist French.json", "Gold Heist.json"),
    "fr"
  );
  assert.equal(
    languages.parseTranslationFileName("Gold Heist German.json", "Gold Heist.json"),
    "de"
  );
});

test("the clue file is not a translation of itself", () => {
  assert.equal(languages.parseTranslationFileName("Gold Heist.json", "Gold Heist.json"), null);
});

test("another clue set's files are not this one's translations", () => {
  // "Gold Heist - Xmas.json" is a different clue set. Its clues have their own
  // uniqueIDs, so offering it as a language would send hints that match nothing.
  assert.equal(languages.parseTranslationFileName("Gold Heist - Xmas.json", "Gold Heist.json"), null);
  assert.equal(languages.parseTranslationFileName("Pirate Ship.nl.json", "Gold Heist.json"), null);
});

test("a room's own bookkeeping is never a translation", () => {
  for (const name of ["config.json", "cameras.json", "relay.json", "hint-events.json"]) {
    assert.equal(languages.parseTranslationFileName(name, "Gold Heist.json"), null, name);
  }
});

test("a word that is not a language does not make a translation", () => {
  assert.equal(languages.parseTranslationFileName("Gold Heist backup.json", "Gold Heist.json"), null);
  assert.equal(languages.parseTranslationFileName("Gold Heist v2.json", "Gold Heist.json"), null);
});

test("an unknown code still resolves, showing as itself", () => {
  // A venue whose next language is outside the table must not have to wait for
  // a release to play a game in it.
  const described = languages.describe("gd");
  assert.equal(described.code, "gd");
  assert.equal(described.name, "GD");
  assert.equal(described.known, false);
});

test("a known code carries its NATIVE name - that is what a GM scans for", () => {
  assert.equal(languages.describe("nl").name, "Nederlands");
  assert.equal(languages.describe("DE").name, "Deutsch");
  assert.equal(languages.describe("mi").name, "Te Reo Māori");
});

test("junk is refused rather than stored as a language", () => {
  for (const bad of ["", "  ", "english", "n", "nl_NL!", null, undefined, 7]) {
    assert.equal(languages.normaliseCode(bad), null, String(bad));
  }
});

// ---------------------------------------------------------------------------
// 2. Room language state
// ---------------------------------------------------------------------------

/** A room folder holding one clue file with `clueIds`, plus the given translations. */
function makeRoom(id, clueIds, translations = {}) {
  const room = roomRegistry.createRoom(id);
  const clues = [
    {
      uniqueID: "1",
      name: "Section",
      clues: clueIds.map((uniqueID) => ({
        uniqueID,
        container: 1,
        value: 1,
        type: "text",
        text: `Original ${uniqueID}`,
      })),
    },
  ];
  fs.writeFileSync(path.join(room.folderPath, "clues.json"), JSON.stringify(clues));
  room.updateConfig("lastOpenedFile", "clues.json");

  for (const [fileName, ids] of Object.entries(translations)) {
    const translated = [
      {
        uniqueID: "1",
        name: "Sectie",
        clues: ids.map((uniqueID) => ({
          uniqueID,
          container: 1,
          value: 1,
          type: "text",
          text: `Vertaald ${uniqueID}`,
        })),
      },
    ];
    fs.writeFileSync(path.join(room.folderPath, fileName), JSON.stringify(translated));
  }
  return room;
}

/**
 * Like makeRoom, but each entry in clueSpecs may be a bare uniqueID (a text
 * clue, exactly as makeRoom writes it) or { uniqueID, type: "image" } for a
 * picture clue that has no text to translate.
 */
function makeRoomWithClueTypes(id, clueSpecs, translations = {}) {
  const room = roomRegistry.createRoom(id);
  const clues = [
    {
      uniqueID: "1",
      name: "Section",
      clues: clueSpecs.map((spec) => {
        if (typeof spec === "object" && spec.type === "image") {
          return {
            uniqueID: spec.uniqueID,
            container: 1,
            value: 1,
            type: "image",
            path: `images/${spec.uniqueID}.png`,
          };
        }
        return { uniqueID: spec, container: 1, value: 1, type: "text", text: `Original ${spec}` };
      }),
    },
  ];
  fs.writeFileSync(path.join(room.folderPath, "clues.json"), JSON.stringify(clues));
  room.updateConfig("lastOpenedFile", "clues.json");

  for (const [fileName, ids] of Object.entries(translations)) {
    const translated = [
      {
        uniqueID: "1",
        name: "Sectie",
        clues: ids.map((uniqueID) => ({
          uniqueID,
          container: 1,
          value: 1,
          type: "text",
          text: `Vertaald ${uniqueID}`,
        })),
      },
    ];
    fs.writeFileSync(path.join(room.folderPath, fileName), JSON.stringify(translated));
  }
  return room;
}

test("languages are discovered from the folder, not from a manifest", () => {
  const room = makeRoom("discovery", [1, 2, 3], {
    "clues.nl.json": [1, 2, 3],
    "clues.fr.json": [1, 2, 3],
  });

  // Ordered by the name the GM reads, not by file order on disk.
  const found = room.listLanguages();
  assert.deepEqual(
    found.map((entry) => entry.name),
    ["Français", "Nederlands"]
  );
  assert.deepEqual(
    found.map((entry) => entry.code),
    ["fr", "nl"]
  );
});

test("an incomplete translation reports its coverage", () => {
  // The warning a GM would otherwise only get mid-game, when an untranslated
  // clue goes out in the original language without saying so.
  const room = makeRoom("coverage", [1, 2, 3, 4], { "clues.de.json": [1, 2, 3] });

  const [german] = room.listLanguages();
  assert.equal(german.code, "de");
  assert.equal(german.translated, 3);
  assert.equal(german.total, 4);
});

test("coverage counts only clues the room actually has", () => {
  // A translation carrying extra clues from an older clue file must not report
  // MORE coverage than there are clues to cover.
  const room = makeRoom("stale-translation", [1, 2], { "clues.nl.json": [1, 2, 98, 99] });

  const [dutch] = room.listLanguages();
  assert.equal(dutch.translated, 2);
  assert.equal(dutch.total, 2);
});

test("a picture clue is never counted against coverage - it is sent as authored either way", () => {
  // sendCurrentClue only swaps in a translation for type "text"; an image clue
  // goes out untouched regardless of language. Counting it toward `total` would
  // leave a fully-translated room reading as forever incomplete.
  const room = makeRoomWithClueTypes(
    "mixed-clues",
    [1, 2, { uniqueID: 3, type: "image" }, { uniqueID: 4, type: "image" }],
    { "clues.nl.json": [1, 2] }
  );

  const [dutch] = room.listLanguages();
  assert.equal(dutch.total, 2);
  assert.equal(dutch.translated, 2);
});

test("a translation entry for a picture clue's uniqueID earns no credit", () => {
  // A translation file can carry stray entries (leftover from a clue that used
  // to be text, or copied from another room). Those must not inflate coverage
  // past the number of clues that can actually show a translation.
  const room = makeRoomWithClueTypes(
    "translated-image-id",
    [1, 2, { uniqueID: 3, type: "image" }],
    { "clues.nl.json": [1, 2, 3] }
  );

  const [dutch] = room.listLanguages();
  assert.equal(dutch.total, 2);
  assert.equal(dutch.translated, 2);
});

test("a room that is all pictures has nothing to translate, not an incomplete language", () => {
  // With zero translatable clues, a discovered translation file must report as
  // fully covered (0 of 0), not as a permanently incomplete language.
  const room = makeRoomWithClueTypes(
    "all-images",
    [
      { uniqueID: 1, type: "image" },
      { uniqueID: 2, type: "image" },
    ],
    { "clues.nl.json": [1, 2] }
  );

  const [dutch] = room.listLanguages();
  assert.equal(dutch.total, 0);
  assert.equal(dutch.translated, 0);
});

test("choosing a language stores the CODE, and the translation loads", () => {
  const room = makeRoom("chooses", [1, 2], { "clues.nl.json": [1, 2] });

  const result = room.setLanguage("nl");
  assert.equal(result.success, true);
  assert.equal(room.loadConfig().language, "nl");
  assert.equal(room.activeLanguageCode(), "nl");

  const translation = room.activeTranslation();
  assert.equal(translation[0].clues[0].text, "Vertaald 1");
});

test("a language the room has no file for is refused, not stored", () => {
  // The failure mode of the old path-based setting: a config naming something
  // that cannot be loaded. A code can be checked, so it is.
  const room = makeRoom("refuses", [1], { "clues.nl.json": [1] });

  const result = room.setLanguage("es");
  assert.equal(result.success, false);
  assert.match(result.error, /no es translation/i);
  assert.equal(room.loadConfig().language, undefined);
  assert.equal(room.activeTranslation(), null);
});

test("going back to the original clears the language", () => {
  const room = makeRoom("clears", [1], { "clues.nl.json": [1] });
  room.setLanguage("nl");

  assert.equal(room.setLanguage(null).success, true);
  assert.equal(room.activeLanguageCode(), null);
  assert.equal(room.activeTranslation(), null);
});

test("a legacy translationFile still plays, and the selector shows its language", () => {
  // A venue PC left in Dutch by the old native file picker must come up in
  // Dutch, with the dropdown agreeing with the board.
  const room = makeRoom("legacy", [1, 2], { "clues Dutch.json": [1, 2] });
  room.setTranslationFile("clues Dutch.json");

  assert.equal(room.activeLanguageCode(), "nl");
  assert.equal(room.activeTranslation()[0].clues[0].text, "Vertaald 1");
  assert.deepEqual(
    room.listLanguages().map((entry) => entry.code),
    ["nl"]
  );
});

test("choosing a language clears a legacy path so it cannot come back", () => {
  const room = makeRoom("legacy-migrates", [1], {
    "clues Dutch.json": [1],
    "clues.fr.json": [1],
  });
  room.setTranslationFile("clues Dutch.json");

  room.setLanguage("fr");
  assert.equal(room.loadConfig().translationFile, null);
  assert.equal(room.activeLanguageCode(), "fr");
});

test("both spellings of one language collapse to the canonical file", () => {
  // A half-finished rename must not produce two "Nederlands" rows pointing at
  // different files.
  const room = makeRoom("both-shapes", [1], {
    "clues.nl.json": [1],
    "clues Dutch.json": [1],
  });

  const found = room.listLanguages();
  assert.equal(found.length, 1);
  assert.equal(found[0].file, "clues.nl.json");
});

test("a language whose file was deleted falls back to the original clues", () => {
  const room = makeRoom("deleted", [1], { "clues.nl.json": [1] });
  room.setLanguage("nl");
  fs.unlinkSync(path.join(room.folderPath, "clues.nl.json"));

  // Still configured - nothing rewrites config behind the operator's back - but
  // the room loads, and it loads the original rather than nothing.
  assert.equal(room.loadConfig().language, "nl");
  assert.equal(room.activeTranslation(), null);
  assert.deepEqual(room.listLanguages(), []);
});

test("a room with no translations offers none, so the selector stays hidden", () => {
  const room = makeRoom("monolingual", [1, 2]);
  assert.deepEqual(room.listLanguages(), []);
});

test("the original is only NAMED when the room says what it is written in", () => {
  const room = makeRoom("base-language", [1], { "clues.nl.json": [1] });
  assert.equal(room.baseLanguage, null);

  room.updateConfig("baseLanguage", "en");
  assert.equal(room.baseLanguage.name, "English");
});

// ---------------------------------------------------------------------------
// 3. Adding a language from a picked file
// ---------------------------------------------------------------------------

function translationText(ids) {
  return JSON.stringify([
    {
      uniqueID: "1",
      name: "部分",
      clues: ids.map((uniqueID) => ({ uniqueID, container: 1, value: 1, type: "text", text: `译 ${uniqueID}` })),
    },
  ]);
}

test("an added file is saved under the canonical name, whatever it was called", () => {
  // "Jackpot_ZH_final.json" matches neither accepted shape; kept under that
  // name it would never appear in the dropdown.
  const room = makeRoom("add-canonical", ["10", "11"]);
  const result = room.addLanguage("zh", translationText(["10", "11"]));
  assert.equal(result.success, true);
  assert.equal(result.file, "clues.zh.json");
  assert.ok(fs.existsSync(path.join(room.folderPath, "clues.zh.json")));
  assert.deepEqual(room.listLanguages().map((entry) => entry.code), ["zh"]);
});

test("adding refuses a file that is not a clue file", () => {
  const room = makeRoom("add-junk", ["10"]);
  assert.equal(room.addLanguage("zh", "not json").success, false);
  assert.equal(room.addLanguage("zh", '{"a":1}').success, false);
  assert.equal(room.addLanguage("zh", "").success, false);
  assert.deepEqual(room.listLanguages(), []);
});

test("adding refuses a translation of a different clue set", () => {
  const room = makeRoom("add-other-room", ["10", "11"]);
  const result = room.addLanguage("zh", translationText(["98", "99"]));
  assert.equal(result.success, false);
  assert.deepEqual(room.listLanguages(), []);
});

test("adding refuses a bad code", () => {
  const room = makeRoom("add-bad-code", ["10"]);
  assert.equal(room.addLanguage("../x", translationText(["10"])).success, false);
});

test("an existing language is only replaced when asked to", () => {
  const room = makeRoom("add-exists", ["10", "11"], { "clues.zh.json": ["10"] });
  const refused = room.addLanguage("zh", translationText(["10", "11"]));
  assert.equal(refused.success, false);
  assert.equal(refused.exists, true);

  const replaced = room.addLanguage("zh", translationText(["10", "11"]), { overwrite: true });
  assert.equal(replaced.success, true);
  const [chinese] = room.listLanguages();
  assert.equal(chinese.translated, 2);
});
