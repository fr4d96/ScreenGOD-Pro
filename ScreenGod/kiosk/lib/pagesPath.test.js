const test = require("node:test");
const assert = require("node:assert/strict");

const { createKioskPageCheck } = require("./pagesPath.js");

// What these tests are for.
//
// On a second Windows room PC every setup button answered "Not allowed.": the
// kiosk decided its own setup page was not its own. The check compared text,
// and Windows spells one folder several ways. These pin the ways it does, so
// the check cannot drift back to comparing spellings.

const PAGES = "C:\\Users\\EQ VR Client\\AppData\\Local\\Temp\\ScreenGODKiosk\\resources\\app.asar\\pages";
const SETUP = "file:///C:/Users/EQ%20VR%20Client/AppData/Local/Temp/ScreenGODKiosk/resources/app.asar/pages/setup.html";

function windowsCheck(realpath) {
  return createKioskPageCheck({ pagesDir: PAGES, platform: "win32", realpath });
}

test("the setup page, spelt exactly as expected", () => {
  assert.equal(windowsCheck()(`${SETUP}?reason=first-run`), true);
});

test("a lower-case drive letter on one side is the same place", () => {
  const check = createKioskPageCheck({ pagesDir: `c${PAGES.slice(1)}`, platform: "win32" });
  assert.equal(check(SETUP), true);
});

test("folder names in a different case are the same place on Windows", () => {
  const shouty = SETUP.replace("EQ%20VR%20Client", "eq%20vr%20client").replace("ScreenGODKiosk", "SCREENGODKIOSK");
  assert.equal(windowsCheck()(shouty), true);
});

test("an 8.3 short name for the same folder is the same place", () => {
  // Node started from the short %TEMP%; Chromium's URL uses the long one. The
  // filesystem resolves both to the same folder.
  const shortPages = "C:\\Users\\EQVRCL~1\\AppData\\Local\\Temp\\ScreenGODKiosk\\resources\\app.asar\\pages";
  const longResources = "C:\\Users\\EQ VR Client\\AppData\\Local\\Temp\\ScreenGODKiosk\\resources";
  const realpath = (p) =>
    p.toLowerCase().startsWith("c:\\users\\eqvrcl~1") ? longResources : p;
  const check = createKioskPageCheck({ pagesDir: shortPages, platform: "win32", realpath });
  assert.equal(check(SETUP), true);
});

test("nothing outside the pages folder counts, however it is spelt", () => {
  const check = windowsCheck();
  assert.equal(check("file:///C:/Windows/System32/evil.html"), false);
  assert.equal(check("file:///C:/Users/EQ%20VR%20Client/AppData/Local/Temp/ScreenGODKiosk/resources/app.asar/other.html"), false);
  // The URL parser collapses "..", so a climb out of pages/ lands outside it.
  assert.equal(check(`${SETUP.replace("setup.html", "")}../../secret.html`), false);
  // A folder whose name merely starts with "pages" is not pages/.
  assert.equal(check(SETUP.replace("/pages/", "/pages-evil/")), false);
});

test("a page from the network is never a kiosk page", () => {
  const check = windowsCheck();
  assert.equal(check("http://192.168.178.66:4173/rooms.html"), false);
  assert.equal(check("https://example.com/pages/setup.html"), false);
  assert.equal(check(undefined), false);
  assert.equal(check("not a url"), false);
});

test("on a Mac, case still matters, as it did before", () => {
  const check = createKioskPageCheck({
    pagesDir: "/Applications/ScreenGOD Kiosk.app/Contents/Resources/app.asar/pages",
    platform: "darwin",
  });
  assert.equal(check("file:///Applications/ScreenGOD%20Kiosk.app/Contents/Resources/app.asar/pages/setup.html"), true);
  assert.equal(check("file:///Applications/Other.app/Contents/Resources/app.asar/pages/setup.html"), false);
});
