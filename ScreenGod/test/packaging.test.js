const test = require("node:test");
const assert = require("node:assert/strict");

const build = require("../package.json").build;
const kioskBuild = require("../kiosk/package.json").build;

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

// The startup shortcut, pinned.
//
// The server PC and every room PC start ScreenGOD from a shortcut in
// shell:startup, and a shortcut names one file. A version in that file name is
// a different file on every release, so each update would quietly leave the
// venue with a shortcut pointing at a build that is no longer there - noticed
// the next morning, by whoever opens.
//
// The version has not gone anywhere. electron-builder writes it into the exe's
// own version resource, so right-click - Properties - Details still says which
// build this is. It is simply not in the name any more.
test("the published exe is named the same in every version", () => {
  assert.equal(build.artifactName, "ScreenGOD-server.exe");
  assert.doesNotMatch(build.artifactName, /\$\{version\}|\d/);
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

// The kiosk's firewall prompt and startup shortcut, pinned - the same two
// hazards as above, for the same reasons.
//
// The kiosk runs on room PCs, display PCs and operators' laptops, started
// from its own shell:startup shortcut, and it earns its own Windows Firewall
// allow-rule keyed on %TEMP%\<unpackDirName>\<productName>.exe. The kiosk's
// README says the exe's file name does not change between releases; this
// test is what keeps that true.
test("the kiosk's published exe is named the same in every version", () => {
  assert.equal(kioskBuild.portable.artifactName, "ScreenGOD-room.exe");

  for (const name of [kioskBuild.productName, kioskBuild.portable.unpackDirName]) {
    assert.doesNotMatch(name, /\d/, `${name} must not carry a version number`);
  }
});

// The server and the kiosk are both published as assets on the same GitHub
// Release. GitHub Releases keys assets by file name, so if the two artifact
// names ever matched, publishing the second would silently overwrite the
// first on the release page - and whoever grabs the exe for a server gets
// the kiosk, or the other way round.
test("the kiosk and server published exes cannot collide on one release", () => {
  assert.notEqual(kioskBuild.portable.artifactName, build.artifactName);
});
