const test = require("node:test");
const assert = require("node:assert/strict");

const screens = require("./screens.js");
const config = require("./config.js");

// What these tests are for.
//
// This machine has one monitor, so the two-screen behaviour cannot be watched
// here - and on a room PC it runs unattended every morning. What can go wrong
// is entirely in deciding which monitor is which, so every case Flo described,
// and the ways Windows renumbers monitors, is pinned below.

const LAPTOP = { id: 1, label: "Built-in", bounds: { x: 0, y: 0, width: 1920, height: 1080 } };
const TV = { id: 2, label: "SONY TV", bounds: { x: 1920, y: 0, width: 3840, height: 2160 } };
const NEW_TV = { id: 7, label: "LG TV", bounds: { x: 1920, y: 0, width: 1920, height: 1080 } };

const chosen = screens.sanitizeScreens({ console: screens.displayRef(LAPTOP), guest: screens.displayRef(TV) });

test("first time with two screens: ask, suggesting the one the console is not on", () => {
  const r = screens.resolveScreens(screens.sanitizeScreens(null), [LAPTOP, TV], 1);
  assert.equal(r.needsChoice, true);
  assert.equal(r.console.id, 1);
  assert.equal(r.suggestion.id, 2);
  assert.equal(r.guest, null);
});

test("remembered: console and guest screen come back where they were", () => {
  const r = screens.resolveScreens(chosen, [LAPTOP, TV], 1);
  assert.equal(r.needsChoice, false);
  assert.equal(r.console.id, 1);
  assert.equal(r.guest.id, 2);
  assert.equal(r.changed, false);
});

test("the TV gets a new id after a reboot: recognised by its name", () => {
  const renumbered = { ...TV, id: 99 };
  const r = screens.resolveScreens(chosen, [LAPTOP, renumbered], 1);
  assert.equal(r.guest.id, 99);
  assert.equal(r.needsChoice, false);
});

test("a different TV: the console is remembered, and the other screen is the guest screen", () => {
  const r = screens.resolveScreens(chosen, [LAPTOP, NEW_TV], 1);
  assert.equal(r.console.id, 1);
  assert.equal(r.guest.id, 7);
  assert.equal(r.needsChoice, false, "Flo's rule - no need to ask again");
  assert.equal(r.changed, true, "so the new TV is saved and recognised next time");

  const saved = screens.rememberScreens(chosen, r);
  assert.equal(saved.guest.id, 7);
  assert.equal(saved.console.id, 1);
});

test("the console's screen is not recognised but the TV is: the console is the other one", () => {
  const newLaptop = { id: 5, label: "Other", bounds: { x: -1920, y: 0, width: 1920, height: 1080 } };
  const r = screens.resolveScreens(chosen, [newLaptop, TV], 5);
  assert.equal(r.console.id, 5);
  assert.equal(r.guest.id, 2);
});

test("the guest screen is unplugged: no guest screen, and nothing covers the console", () => {
  const r = screens.resolveScreens(chosen, [LAPTOP], 1);
  assert.equal(r.guest, null);
  assert.equal(r.needsChoice, false);
  assert.equal(r.console.id, 1);
});

test("a computer that said it has no guest screen is never asked or given one", () => {
  const none = screens.sanitizeScreens({ noGuestScreen: true });
  const r = screens.resolveScreens(none, [LAPTOP, TV], 1);
  assert.equal(r.guest, null);
  assert.equal(r.needsChoice, false);
});

test("two identical TVs are not guessed between by name", () => {
  const remembered = screens.sanitizeScreens({ console: screens.displayRef(LAPTOP), guest: { id: 2, label: "SONY TV", bounds: { x: 0, y: 5000, width: 1, height: 1 } } });
  const a = { id: 10, label: "SONY TV", bounds: { x: 1920, y: 0, width: 3840, height: 2160 } };
  const b = { id: 11, label: "SONY TV", bounds: { x: 5760, y: 0, width: 3840, height: 2160 } };
  assert.equal(screens.findDisplay(remembered.guest, [LAPTOP, a, b]), null);
});

test("both remembered screens landing on one monitor does not put the guest over the console", () => {
  const collapsed = screens.sanitizeScreens({
    console: screens.displayRef(LAPTOP),
    guest: { id: 1, label: "", bounds: { x: 0, y: 0, width: 0, height: 0 } },
  });
  const r = screens.resolveScreens(collapsed, [LAPTOP, TV], 1);
  assert.equal(r.console.id, 1);
  assert.equal(r.guest.id, 2);
});

test("a console URL names its room; other pages are not consoles", () => {
  const origin = "http://100.116.119.57:4173";
  assert.equal(screens.consoleRoom(`${origin}/index.html?room=gh-gold`, origin), "gh-gold");
  assert.equal(screens.consoleRoom(`${origin}/index.html`, origin), "");
  assert.equal(screens.consoleRoom(`${origin}/command.html`, origin), null);
  assert.equal(screens.consoleRoom(`http://other:4173/index.html?room=x`, origin), null);
});

test("the guest screen page never claims to be on the server PC", () => {
  const url = screens.guestScreenUrl("http://100.116.119.57:4173", "pow");
  assert.equal(url, "http://100.116.119.57:4173/secondWindow.html?room=pow");
  assert.doesNotMatch(url, /local/);
});

test("saving the setup form or picking a room keeps the remembered screens", () => {
  const current = config.sanitizeConfig({ server: "http://100.116.119.57:4173", screens: chosen });
  const saved = config.applySetup(current, { server: "100.116.119.57", startPage: "last" });
  assert.equal(saved.config.screens.guest.id, 2);
  const picked = config.applyRoomChoice(current, { server: "100.116.119.57" }, "gh");
  assert.equal(picked.config.screens.console.id, 1);
});

test("a corrupt screens entry reads as 'not chosen yet'", () => {
  for (const junk of [null, 5, "x", { console: "nope" }, { guest: { id: {} } }]) {
    const s = screens.sanitizeScreens(junk);
    assert.equal(s.console, null);
    assert.equal(s.guest, null);
    assert.equal(s.noGuestScreen, false);
  }
});
