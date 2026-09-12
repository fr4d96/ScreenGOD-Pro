// First-run .env seeding.
//
// The bug these cover: a fresh install produced a data folder and no .env, so
// the machine came up looking configured while the admin area was wide open
// and there was no file to edit. The properties worth pinning down are that a
// generated file is actually usable (dotenv can parse it and the credentials
// are live, not commented placeholders), and - more important - that seeding
// can never destroy an operator's existing .env.
//
// No fake `electron` here, unlike the other suites: envBootstrap.js takes its
// directories as arguments precisely so it can run before Electron is ready,
// and that makes it plainly testable.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const envBootstrap = require("../envBootstrap.js");
const dotenv = require("dotenv");

const TEMPLATE = path.join(__dirname, "..", ".env.example");

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `screengod-env-${label}-`));
}

test("generates a .env whose credentials are live, not placeholders", () => {
  const dir = tempDir("create");

  const result = envBootstrap.ensureEnvFile({
    dirs: [dir],
    targetDir: dir,
    templatePath: TEMPLATE,
  });

  assert.equal(result.created, true);
  assert.equal(result.path, path.join(dir, ".env"));

  const parsed = dotenv.parse(fs.readFileSync(result.path, "utf8"));

  // The point of generating rather than templating: both secrets are set, and
  // neither is the shipped "change-me" string.
  assert.equal(parsed.ADMIN_PASSWORD, result.adminPassword);
  assert.ok(parsed.ACCESS_TOKEN && parsed.ACCESS_TOKEN.length >= 32);
  assert.doesNotMatch(parsed.ADMIN_PASSWORD, /change-me/);
  assert.doesNotMatch(parsed.ACCESS_TOKEN, /change-me/);
});

test("never overwrites an existing .env, in any candidate folder", () => {
  const beside = tempDir("existing-beside");
  const target = tempDir("existing-target");
  const existing = path.join(beside, ".env");
  fs.writeFileSync(existing, "ADMIN_PASSWORD=the-operators-own\n");

  // The existing file is in a DIFFERENT folder from the write target, which is
  // the case that matters: a portable install whose .env sits beside the exe
  // must not get a second one seeded somewhere else.
  const result = envBootstrap.ensureEnvFile({
    dirs: [beside, target],
    targetDir: target,
    templatePath: TEMPLATE,
  });

  assert.equal(result.created, false);
  assert.equal(result.reason, "exists");
  assert.equal(result.path, existing);
  assert.equal(
    fs.readFileSync(existing, "utf8"),
    "ADMIN_PASSWORD=the-operators-own\n"
  );
  assert.equal(fs.existsSync(path.join(target, ".env")), false);
});

test("uncomments the template's own key rather than appending a duplicate", () => {
  const template = fs.readFileSync(TEMPLATE, "utf8");
  const filled = envBootstrap.setEnvValue(template, "ADMIN_PASSWORD", "abc123");

  // Split on both endings: git checks this template out with CRLF on Windows,
  // and splitting on "\n" alone leaves a trailing \r that fails the compare on
  // the one platform the app actually ships to.
  const live = filled
    .split(/\r?\n/)
    .filter((line) => line.startsWith("ADMIN_PASSWORD="));

  // One live line, sitting where the commented placeholder was - so the
  // paragraph of prose above it still explains the value underneath.
  assert.deepEqual(live, ["ADMIN_PASSWORD=abc123"]);
  assert.doesNotMatch(filled, /^# ADMIN_PASSWORD=/m);
});

test("appends a key the template has never heard of", () => {
  const filled = envBootstrap.setEnvValue("HA_PORT=8123\n", "NEW_KEY", "v");
  assert.match(filled, /^NEW_KEY=v$/m);
  assert.match(filled, /^HA_PORT=8123$/m);
});

test("passwords avoid ambiguous characters and do not repeat", () => {
  const seen = new Set();

  for (let i = 0; i < 200; i++) {
    const password = envBootstrap.generatePassphrase();
    // i/l/o/0/1 are the pairs that get misread off a screen and mistyped into
    // a venue PC across the room. There is no uppercase to worry about.
    assert.doesNotMatch(password, /[ilo01]/);
    assert.match(password, /^[a-z2-9]{5}(-[a-z2-9]{5}){3}$/);
    seen.add(password);
  }

  assert.equal(seen.size, 200);
});

test("an unwritable folder degrades to a reason instead of throwing", () => {
  // The unwritable-ness is a FILE standing where the folder should be, not a
  // chmod. chmod(0o500) reads as unwritable on macOS and is ignored for
  // directories on Windows, so a chmod-based version of this test passes
  // locally and fails on the one platform the app ships to - which is exactly
  // how it failed the 1.4.0 release build. ENOTDIR happens everywhere.
  const dir = tempDir("unwritable");
  const blocked = path.join(dir, "not-a-directory");
  fs.writeFileSync(blocked, "this is a file");

  const result = envBootstrap.ensureEnvFile({
    dirs: [blocked],
    targetDir: blocked,
    templatePath: TEMPLATE,
  });

  // A locked-down install is a reason to run unprotected and say so, not a
  // reason to refuse to start.
  assert.equal(result.created, false);
  assert.notEqual(result.reason, "exists");
  assert.ok(result.reason.length > 0);
});

test("a missing template still produces a usable file", () => {
  const dir = tempDir("no-template");

  const result = envBootstrap.ensureEnvFile({
    dirs: [dir],
    targetDir: dir,
    templatePath: path.join(dir, "does-not-exist"),
  });

  assert.equal(result.created, true);
  const parsed = dotenv.parse(fs.readFileSync(result.path, "utf8"));
  assert.equal(parsed.ADMIN_PASSWORD, result.adminPassword);
  assert.ok(parsed.ACCESS_TOKEN);
});

test("keeps CRLF endings on a Windows checkout instead of mixing them", () => {
  // The real regression this guards: the suite passed on macOS and failed on
  // windows-latest, because git hands the template over with CRLF there. A
  // generated .env is opened in Notepad on a venue PC, so it has to be
  // consistent - and the value dotenv reads back must carry no stray \r.
  const template = "# ADMIN_PASSWORD=change-me\r\n# ACCESS_TOKEN=change-me\r\n";

  const rendered = envBootstrap.renderEnv(template, {
    adminPassword: "abc123",
    accessToken: "tok456",
    generatedAt: "2026-01-01T00:00:00.000Z",
  });

  assert.equal(envBootstrap.lineEnding(template), "\r\n");
  assert.doesNotMatch(rendered, /[^\r]\n/, "every newline should be a CRLF");

  const parsed = dotenv.parse(rendered);
  assert.equal(parsed.ADMIN_PASSWORD, "abc123");
  assert.equal(parsed.ACCESS_TOKEN, "tok456");
});

test("leaves a plain LF template alone", () => {
  const rendered = envBootstrap.renderEnv("# ADMIN_PASSWORD=change-me\n", {
    adminPassword: "abc123",
    accessToken: "tok456",
    generatedAt: "2026-01-01T00:00:00.000Z",
  });

  assert.doesNotMatch(rendered, /\r/, "an LF template must not gain a CR");
  assert.equal(dotenv.parse(rendered).ADMIN_PASSWORD, "abc123");
});
