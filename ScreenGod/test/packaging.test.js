const test = require("node:test");
const assert = require("node:assert/strict");

const build = require("../package.json").build;

// The venue's firewall prompt, pinned.
//
// The room PCs, display PCs and iPads reach ScreenGOD over the LAN, so Windows
// Firewall asks once per PROGRAM PATH whether to allow it. A portable exe
// unpacks itself into %TEMP% and runs from there, so that path is what the
// rule names:
//
//     %TEMP%\<unpackDirName>\<productName>.exe
//
// Neither part may carry a version number, or every update is a new path, no
// rule matches, and whoever opens the venue is asked again - which is exactly
// what happened up to 1.8.2, when electron-builder's default random unpack
// folder name was in use (see README.md).
//
// So this is not a test of electron-builder. It is a test that the two names
// the venue's firewall rule depends on have not quietly changed.
test("the path the firewall rule names does not change between versions", () => {
  assert.equal(build.productName, "ScreenGOD");
  assert.equal(build.portable.unpackDirName, "ScreenGOD");

  for (const name of [build.productName, build.portable.unpackDirName]) {
    assert.doesNotMatch(name, /\d/, `${name} must not carry a version number`);
  }
});

// The one place a version SHOULD appear: the file a release publishes, which
// is what an admin downloads and what data/backup keeps a copy of.
test("the published exe is still named per version", () => {
  assert.match(build.artifactName, /\$\{version\}/);
});

// The kiosk (kiosk/) is a separate app with its own build, and it lives in this
// repository only for convenience. electron-builder's "**/*" would otherwise
// sweep it - and anything built into kiosk/dist - into the server's portable
// exe.
test("the server app does not ship the kiosk", () => {
  assert.ok(
    build.files.includes("!kiosk${/*}"),
    "package.json build.files must exclude kiosk/"
  );
});
