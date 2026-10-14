const test = require("node:test");
const assert = require("node:assert/strict");

const build = require("../package.json").build;
const kioskBuild = require("../kiosk/package.json").build;
const fs = require("node:fs");
const path = require("node:path");

const updater = require("../server/updater.js");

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

// `directories.buildResources` is "assets", and electron-builder leaves the
// build-resources folder OUT of the packaged app however broad "**/*" is. So
// anything under assets/ that a page loads at runtime must be put back by name.
// assets/icons/ was not: the Escape Quest logo (2.2.4) and the PWA icons
// (Sep 10) were missing from every exe, and the Rooms page showed a broken
// image - while running from source, where nothing is excluded, looked fine.
test("the server app ships the icons its pages load", () => {
  assert.equal(build.directories.buildResources, "assets");
  assert.ok(
    build.files.includes("assets/icons/**/*"),
    "package.json build.files must re-include assets/icons/"
  );
});

// The same trap took assets/sfx/ (3.1.0): the Sounds panel's effects were
// missing from every exe, so the venue's display played nothing. Any folder
// under assets/ is there for a page to load, so each one must be put back.
test("the server app ships every folder under assets/", () => {
  const dirs = fs
    .readdirSync(path.join(__dirname, "..", "assets"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  assert.ok(dirs.includes("sfx"));
  for (const dir of dirs) {
    assert.ok(
      build.files.includes(`assets/${dir}/**/*`),
      `package.json build.files must re-include assets/${dir}/`
    );
  }
});

// The puzzle solutions are seeded from a file in the exe (server/seedSolutions.js),
// because data/ never ships. "**/*" has to pick it up and no exclusion may take
// it out, or every venue boots with the seed missing and no solutions.
test("the server app ships the puzzle-solutions seed", () => {
  assert.ok(build.files.includes("**/*"));
  assert.ok(
    !build.files.some((f) => f.startsWith("!") && /^!(\*\*\/)?(seed|\*)/.test(f) && f !== "!.env" && !/\.(pem|key)$/.test(f)),
    "no build.files exclusion may cover seed/"
  );
  const seed = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "seed", "puzzle-solutions.json"), "utf8")
  );
  assert.ok(Object.keys(seed).length > 0);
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

// The `build` section is CONFIGURATION, not something the app may read.
//
// electron-builder rewrites package.json on its way into app.asar and drops
// `build` entirely. Reading it works in development and under `npm test`, and
// is undefined in the one place that matters - so the failure cannot be seen
// until a venue double-clicks the exe. 2.0.2 shipped exactly that: the updater
// read build.artifactName at module load, and the server died with "Cannot
// read properties of undefined (reading 'artifactName')" before a window ever
// opened.
//
// `.version` is fine - electron-builder keeps it. `.build` is not.
test("no shipped file reads package.json's build section at runtime", () => {
  const appRoot = path.join(__dirname, "..");
  const skip = new Set(["node_modules", "kiosk", "dist", "data", "vendor", ".git", "test"]);
  const offenders = [];

  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!skip.has(entry.name)) walk(path.join(dir, entry.name));
        continue;
      }
      if (!entry.name.endsWith(".js") || entry.name.endsWith(".test.js")) continue;
      const file = path.join(dir, entry.name);
      const source = fs.readFileSync(file, "utf8");
      // `require("...package.json")` followed by `.build`, however it is spelt.
      if (/require\([^)]*package\.json[^)]*\)\s*(\.\s*build\b|\[\s*["']build["']\s*\])/.test(source)) {
        offenders.push(path.relative(appRoot, file));
      }
    }
  };
  walk(appRoot);

  assert.deepEqual(
    offenders,
    [],
    `these read package.json's build section, which is absent from the packaged app: ${offenders.join(", ")}`
  );
});

// The updater installs one named asset out of a release that carries several.
// That name is configured in build.artifactName but cannot be read from there
// at runtime (see the test above), so it is written out in server/updater.js.
// This is the check that keeps the copy honest: rename the artifact and this
// fails, instead of the venue's update button silently finding no asset.
test("the updater looks for the file name electron-builder actually publishes", () => {
  assert.equal(updater.SERVER_ASSET_NAME, build.artifactName);
});
