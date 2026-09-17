const test = require("node:test");
const assert = require("node:assert/strict");

const pkg = require("../package.json");

// The kiosk is built once and copied to machines, so its build is pinned
// rather than trusted to stay as it was.

test("the kiosk ships its code and pages, and not its tests", () => {
  for (const needed of ["main.js", "preload.js", "lib/**/*", "pages/**/*"]) {
    assert.ok(pkg.build.files.includes(needed), `${needed} must be packaged`);
  }
  assert.ok(pkg.build.files.includes("!**/*.test.js"));
});

test("the unpack folder carries no version, so a firewall or antivirus rule keeps matching", () => {
  // Same reason as the server app's test/packaging.test.js: a portable exe runs
  // from %TEMP%\<unpackDirName>, and a version in that name is a new program
  // path on every release.
  assert.doesNotMatch(pkg.build.portable.unpackDirName, /\d/);
});

test("the kiosk's Electron matches the server app's, so both behave the same", () => {
  const serverElectron = require("../../node_modules/electron/package.json").version;
  assert.equal(pkg.build.electronVersion, serverElectron);
});

test("the published exe is named the same in every version, so a startup shortcut keeps working", () => {
  // Same reason as the server app's test/packaging.test.js: room PCs start the
  // kiosk from a shortcut in shell:startup, and a shortcut names one file. A
  // version in that file name would make every update a different file, and
  // the shortcut would quietly point at a build that is no longer there.
  assert.equal(pkg.build.portable.artifactName, "ScreenGOD-room.exe");
  assert.doesNotMatch(pkg.build.portable.artifactName, /\$\{version\}|\d/);
});
