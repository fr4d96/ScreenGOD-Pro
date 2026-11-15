const test = require("node:test");
const assert = require("node:assert/strict");

const demo = require("./demoMode.js");

const ON = { DEMO_MODE: "1" };
const at = (iso) => new Date(iso);

test("demo mode is off unless DEMO_MODE is a truthy word", () => {
  assert.equal(demo.isDemo({}), false);
  assert.equal(demo.isDemo({ DEMO_MODE: "" }), false);
  assert.equal(demo.isDemo({ DEMO_MODE: "0" }), false);
  assert.equal(demo.isDemo({ DEMO_MODE: "false" }), false);
  assert.equal(demo.isDemo({ DEMO_MODE: "1" }), true);
  assert.equal(demo.isDemo({ DEMO_MODE: " TRUE " }), true);
});

test("parseExpiry accepts a real YYYY-MM-DD date and nothing else", () => {
  const ok = demo.parseExpiry("2026-12-31");
  assert.equal(ok.ok, true);
  assert.equal(ok.date, "2026-12-31");

  for (const bad of ["", undefined, "   ", "31-12-2026", "2026/12/31", "2026-1-5", "2026-02-30", "2026-13-01", "soon"]) {
    const result = demo.parseExpiry(bad);
    assert.equal(result.ok, false, `expected ${JSON.stringify(bad)} to be refused`);
    assert.match(result.error, /DEMO_EXPIRES/);
  }
});

test("a demo start is refused without a valid, future DEMO_EXPIRES", () => {
  const now = at("2026-11-15T09:00:00");
  assert.match(demo.startupProblem({ ...ON }, now), /DEMO_EXPIRES is required/);
  assert.match(demo.startupProblem({ ...ON, DEMO_EXPIRES: "tomorrow" }, now), /YYYY-MM-DD/);
  assert.match(demo.startupProblem({ ...ON, DEMO_EXPIRES: "2026-11-14" }, now), /expired on 2026-11-14/);
  assert.equal(demo.startupProblem({ ...ON, DEMO_EXPIRES: "2026-11-15" }, now), null, "the expiry day itself still works");
  assert.equal(demo.startupProblem({ ...ON, DEMO_EXPIRES: "2027-01-01" }, now), null);
});

test("a normal start is never refused by the demo check", () => {
  assert.equal(demo.startupProblem({}, at("2030-01-01T00:00:00")), null);
  assert.equal(demo.startupProblem({ DEMO_EXPIRES: "garbage" }, at("2030-01-01T00:00:00")), null);
  assert.equal(demo.isExpired(at("2030-01-01T00:00:00"), { DEMO_EXPIRES: "2020-01-01" }), false);
});

test("the demo expires at the end of the expiry date, local time", () => {
  const env = { ...ON, DEMO_EXPIRES: "2026-11-15" };
  assert.equal(demo.isExpired(at("2026-11-15T23:59:59"), env), false);
  assert.equal(demo.isExpired(at("2026-11-16T00:00:00"), env), true);
  assert.equal(demo.isExpired(at("2026-12-01T12:00:00"), env), true);
});

test("a demo whose expiry is missing counts as expired rather than open", () => {
  assert.equal(demo.isExpired(at("2026-11-15T00:00:00"), { ...ON }), true);
});

test("the expiry page says the demo has expired", () => {
  const html = demo.expiredPageHtml();
  assert.match(html, /This demo has expired/);
  assert.match(html, />DEMO</);
});

test("the DEMO badge is injected once, before </body>", () => {
  const page = "<html><body><p>hi</p></body></html>";
  const once = demo.injectBadge(page);
  assert.match(once, new RegExp(`id="${demo.BADGE_ID}"`));
  assert.ok(once.indexOf(demo.BADGE_ID) < once.indexOf("</body>"));
  assert.equal(demo.injectBadge(once), once, "a second injection changes nothing");
  assert.match(demo.injectBadge("<p>no body tag</p>"), />DEMO</);
  assert.match(once, /position:fixed/);
});

test("every locked channel is refused in demo mode with a sentence, and none outside it", () => {
  assert.ok(demo.LOCKED_CHANNELS.size > 20);
  for (const channel of demo.LOCKED_CHANNELS.keys()) {
    const message = demo.lockMessageFor(channel, ON);
    assert.ok(message && message.endsWith("in the demo."), `${channel} should be locked with a message`);
    assert.equal(demo.lockMessageFor(channel, {}), null, `${channel} must not be locked outside demo mode`);
  }
});

test("the locks cover clue files, media, updates, backups and connection settings", () => {
  const locked = (channel) => demo.lockMessageFor(channel, ON);
  for (const channel of ["save-clues", "create-clue-file", "add-language", "assign-room-media", "delete-media"]) {
    assert.match(locked(channel), /clue files and media/);
  }
  for (const channel of ["update-install", "update-check"]) assert.match(locked(channel), /Updates/);
  for (const channel of ["backup-run-now", "backup-restore", "backup-save-settings"]) assert.match(locked(channel), /Backups/);
  for (const channel of ["save-camera", "save-relay-board", "save-relay-channel", "settings-save-ha", "save-room-lights"]) {
    assert.match(locked(channel), /connection settings/);
  }
});

test("running a game is never locked", () => {
  for (const channel of [
    "timer-command",
    "to-second-window",
    "to-main-window",
    "display-ready",
    "clue-state",
    "history-record",
    "end-result-shown",
    "relay-set",
    "relay-prepare",
    "get-relay-status",
    "light-set",
    "light-effect",
    "light-mine",
    "light-cleaning",
    "plug-set",
    "sfx-toggle",
    "game-started",
    "get-clues",
    "get-cameras",
    "camera-ptz",
    "camera-recording",
    "reorder-cameras",
    "save-volumes",
    "list-sessions",
    "get-leaderboard",
    "export-workbook",
    "update-available",
    "backup-status",
  ]) {
    assert.equal(demo.lockMessageFor(channel, ON), null, `${channel} must stay available in the demo`);
  }
});

test("a locked reply answers no in every shape the pages read", () => {
  const result = demo.lockedResult("No.");
  assert.equal(result.success, false);
  assert.equal(result.ok, false);
  assert.equal(result.error, "No.");
  assert.deepEqual(result.errors, ["No."]);
  assert.equal(result.message, "No.");
  assert.equal(result.demoLocked, true);
});

test("uploads are refused in demo mode only", () => {
  assert.match(demo.uploadLockMessage(ON), /clue files and media/);
  assert.equal(demo.uploadLockMessage({}), null);
});

test("debrand swaps the venue name and logo for ScreenGOD's", () => {
  const page =
    '<title>ScreenGOD - Escape Quest Rooms</title>' +
    '<img class="brand-logo" src="/assets/icons/escape-quest-logo.png" alt="Escape Quest" width="46" height="36" />' +
    "<h1>Escape Quest Rooms</h1>";
  const out = demo.debrand(page);
  assert.doesNotMatch(out, /escape.?quest/i);
  assert.match(out, /<title>ScreenGOD - Rooms<\/title>/);
  assert.match(out, /src="\/assets\/icons\/icon-192\.png" alt="ScreenGOD" width="36" height="36"/);
  assert.match(out, /<h1>Rooms<\/h1>/);
});

test("no served page still names the venue after debrand", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const root = path.join(__dirname, "..");
  for (const file of fs.readdirSync(root).filter((name) => name.endsWith(".html"))) {
    // Comments in a page's inline CSS are not shown; visible text and attributes are.
    const out = demo.debrand(fs.readFileSync(path.join(root, file), "utf8")).replace(/\/\*[\s\S]*?\*\//g, "");
    assert.doesNotMatch(out, /escape.?quest/i, `${file} still names the venue`);
  }
});
