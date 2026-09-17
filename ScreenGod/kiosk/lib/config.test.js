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

test("defaults: a windowed console, and the screen kept awake", () => {
  const read = config.sanitizeConfig({});
  assert.equal(read.fullscreen, false);
  assert.equal(read.keepAwake, true);
  assert.equal(read.startPage, "last");
});

test("an install from before the windowed default is moved to windowed once", () => {
  // What kiosks 1.0.0-1.1.1 wrote: fullscreen true, because that was the default.
  const old = { server: SERVER, startPage: "last", lastPath: "/index.html?room=gh", fullscreen: true, keepAwake: true };
  const { config: raw, migrated } = config.migrateConfig(old);
  assert.equal(migrated, true);
  const read = config.sanitizeConfig(raw);
  assert.equal(read.fullscreen, false);
  // Nothing else about the install changes.
  assert.equal(read.server, SERVER);
  assert.equal(read.lastPath, "/index.html?room=gh");
});

test("after that, a fullscreen console someone chose stays fullscreen", () => {
  const chosen = config.sanitizeConfig({ server: SERVER, fullscreen: true });
  assert.equal(chosen.configVersion, config.CONFIG_VERSION);
  const { config: raw, migrated } = config.migrateConfig(JSON.parse(JSON.stringify(chosen)));
  assert.equal(migrated, false);
  assert.equal(config.sanitizeConfig(raw).fullscreen, true);
});

test("ticking fullscreen in setup is saved as fullscreen", () => {
  const saved = config.applySetup(config.sanitizeConfig({}), { server: "100.116.119.57", fullscreen: true });
  assert.equal(saved.config.fullscreen, true);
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

test("a display URL names the room it is showing", () => {
  assert.equal(placement.displayRoom(`${SERVER}/secondWindow.html?room=gh`), "gh");
  assert.equal(placement.displayRoom(`${SERVER}/index.html?room=gh`), null);
});

// --- choosing a room ----------------------------------------------------------

test("a room's console path encodes the id", () => {
  assert.equal(config.consolePath("gh-gold-heist-in-the-gold-rush"), "/index.html?room=gh-gold-heist-in-the-gold-rush");
  assert.equal(config.consolePath("a b&c"), "/index.html?room=a%20b%26c");
  assert.equal(config.consolePath(""), null);
  assert.equal(config.consolePath(42), null);
});

test("the server's room list is re-typed before the setup page sees it", () => {
  const choices = config.roomChoices({
    rooms: [
      { id: "gh", name: "GH - Gold Heist", description: "Gold rush", timer: { isRunning: true, timeString: "41:07" } },
      { id: "jp", name: "", introPlaying: true, timer: { isRunning: false, timeString: "60:00" } },
      { id: "", name: "no id" },
      null,
      { id: "pow", name: "<img src=x onerror=alert(1)>", timer: {} },
    ],
  });
  assert.deepEqual(
    choices.map((c) => [c.id, c.name, c.state, c.time]),
    [
      ["gh", "GH - Gold Heist", "running", "41:07"],
      ["jp", "jp", "intro", "60:00"],
      // A hostile name is passed on as text, not stripped or trusted; the page
      // renders it with textContent.
      ["pow", "<img src=x onerror=alert(1)>", "idle", ""],
    ]
  );
});

test("a broken room reply gives no choices rather than throwing", () => {
  for (const junk of [null, {}, { rooms: "nope" }, { rooms: [42] }]) {
    assert.deepEqual(config.roomChoices(junk), []);
  }
});

test("picking a room saves the server and reopens on that room's console", () => {
  const picked = config.applyRoomChoice(config.sanitizeConfig({}), {
    server: "100.116.119.57",
    startPage: "command",
    fullscreen: true,
    keepAwake: true,
  }, "pow-murder-in-the-prince-of-wales-hotel-2");

  assert.equal(picked.ok, true);
  assert.equal(picked.config.server, SERVER);
  assert.equal(picked.config.startPage, "last");
  assert.equal(picked.config.lastPath, "/index.html?room=pow-murder-in-the-prince-of-wales-hotel-2");
  assert.equal(picked.url, `${SERVER}/index.html?room=pow-murder-in-the-prince-of-wales-hotel-2`);
  assert.equal(config.startUrl(picked.config), picked.url);
});

test("picking a room with a bad address or id saves nothing", () => {
  assert.equal(config.applyRoomChoice(null, { server: "" }, "gh").ok, false);
  assert.equal(config.applyRoomChoice(null, { server: "100.116.119.57" }, "").ok, false);
});
