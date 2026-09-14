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
