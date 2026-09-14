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
