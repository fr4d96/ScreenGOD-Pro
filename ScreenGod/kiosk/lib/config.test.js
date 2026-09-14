const test = require("node:test");
const assert = require("node:assert/strict");

const config = require("./config.js");
const placement = require("./placement.js");

// What these tests are for.
//
// The kiosk is built once and left running on machines nobody watches. The two
// ways it can go wrong quietly are (1) turning a typed address into the wrong
// server, and (2) writing something to disk it should not - the operator
// passphrase in a pasted link, or a flag claiming the kiosk is on the server
// PC. Both are pure string rules, so they are pinned here.

const SERVER = "http://100.116.119.57:4173";

test("an IP typed on its own gets ScreenGOD's port", () => {
  const result = config.normalizeServer("100.116.119.57");
  assert.equal(result.ok, true);
  assert.equal(result.origin, SERVER);
});

test("an explicit port is kept, including the ones the URL parser hides", () => {
  assert.equal(config.normalizeServer("10.0.0.5:8080").origin, "http://10.0.0.5:8080");
  // new URL() reports "" for :443 and :80 exactly as if nothing were typed.
  // Without reading the raw text these would become :4173.
  assert.equal(config.normalizeServer("https://screen.example.ts.net:443").origin, "https://screen.example.ts.net");
  assert.equal(config.normalizeServer("http://host:80").origin, "http://host");
});

test("a whole pasted page address yields the server and the page", () => {
  const result = config.normalizeServer(`${SERVER}/secondWindow.html?room=gh-gold-heist`);
  assert.equal(result.origin, SERVER);
  assert.equal(result.path, "/secondWindow.html?room=gh-gold-heist");
});

test("the passphrase in a pasted link is never kept", () => {
  const result = config.normalizeServer(`${SERVER}/command.html?token=Thrillzone2026!`);
  assert.equal(result.path, "/command.html");
  assert.doesNotMatch(JSON.stringify(result), /Thrillzone/);
});

test("a kiosk never claims to be on the server PC", () => {
  const path = config.rememberablePath(`${SERVER}/index.html?room=pow&local=1`, SERVER);
  assert.equal(path, "/index.html?room=pow");
});

test("the sign-in page and served files are not remembered as a start page", () => {
  assert.equal(config.rememberablePath(`${SERVER}/login.html?next=%2Frooms.html`, SERVER), null);
  assert.equal(config.rememberablePath(`${SERVER}/media/gh/documents/reset.pdf`, SERVER), null);
});

test("another server's pages are not remembered", () => {
  assert.equal(config.rememberablePath("http://evil.example:4173/rooms.html", SERVER), null);
});

test("addresses that would be unsafe or meaningless are refused", () => {
  assert.equal(config.normalizeServer("").ok, false);
  assert.equal(config.normalizeServer("file:///etc/passwd").ok, false);
  assert.equal(config.normalizeServer("javascript:alert(1)").ok, false);
  assert.equal(config.normalizeServer("http://admin:secret@host:4173").ok, false);
});

test("a stored https origin is not re-defaulted to 4173 when read back", () => {
  const read = config.sanitizeConfig({ server: "https://screen.example.ts.net" });
  assert.equal(read.server, "https://screen.example.ts.net");
});

test("a corrupt config file means 'set up again', not a crash", () => {
  for (const junk of [null, undefined, 42, "nope", { server: "not a url" }, { server: "ftp://x" }]) {
    const read = config.sanitizeConfig(junk);
    assert.equal(read.server, null);
    assert.equal(config.startUrl(read), null);
  }
});

test("defaults are fullscreen and keep the screen awake", () => {
  const read = config.sanitizeConfig({});
  assert.equal(read.fullscreen, true);
  assert.equal(read.keepAwake, true);
  assert.equal(read.startPage, "last");
});

test("start URL: the remembered page, then the named page, then Rooms", () => {
  assert.equal(
    config.startUrl({ server: SERVER, startPage: "last", lastPath: "/command.html" }),
    `${SERVER}/command.html`
  );
  assert.equal(config.startUrl({ server: SERVER, startPage: "command", lastPath: "/index.html" }), `${SERVER}/command.html`);
  assert.equal(config.startUrl({ server: SERVER, startPage: "last", lastPath: null }), `${SERVER}/rooms.html`);
});

test("changing server forgets the old server's page", () => {
  const current = config.sanitizeConfig({ server: SERVER, lastPath: "/index.html?room=gh" });
  const saved = config.applySetup(current, { server: "100.126.25.94", startPage: "last" });
  assert.equal(saved.ok, true);
  assert.equal(saved.config.server, "http://100.126.25.94:4173");
  assert.equal(saved.config.lastPath, null);
});

test("re-saving the same server keeps its remembered page", () => {
  const current = config.sanitizeConfig({ server: SERVER, lastPath: "/index.html?room=gh" });
  const saved = config.applySetup(current, { server: "100.116.119.57", startPage: "last" });
  assert.equal(saved.config.lastPath, "/index.html?room=gh");
});

test("only same-server guest displays count as display URLs", () => {
  assert.equal(config.isDisplayUrl(`${SERVER}/secondWindow.html?room=gh`, SERVER), true);
  assert.equal(config.isDisplayUrl(`${SERVER}/index.html?room=gh`, SERVER), false);
  assert.equal(config.isDisplayUrl("http://other:4173/secondWindow.html", SERVER), false);
});

test("the sign-in page check recognises every name ScreenGOD has had", () => {
  assert.equal(config.looksLikeScreenGod("<title>ScreenGOD - Sign in</title>"), true);
  assert.equal(config.looksLikeScreenGod("<title>Screen Human - Sign in</title>"), true);
  assert.equal(config.looksLikeScreenGod("<title>Router admin</title>"), false);
});

test("a guest display goes on a monitor other than the console's", () => {
  const displays = [{ id: 1 }, { id: 2 }];
  assert.deepEqual(placement.guestDisplay(displays, 2), { id: 1 });
  assert.equal(placement.guestDisplay([{ id: 1 }], 1), null);
});
