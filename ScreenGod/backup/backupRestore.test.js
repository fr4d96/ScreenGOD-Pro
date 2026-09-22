const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const yazl = require("yazl");

const backupArchive = require("./backupArchive.js");
const { restoreFromZip } = require("./backupRestore.js");

// What these tests are for.
//
// A restore that silently drops files, wipes ones it should leave alone, or
// sneaks a path outside dataDir is worse than no restore feature at all - it
// turns "the PC died, get the spare running from last night's backup" into a
// second incident. So the bar is: after restoring, dataDir looks like the zip
// merged over what was already there, nothing more and nothing less.

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sg-restore-"));
}

// Builds a fresh temp dir with a realistic mini data tree (matching the
// backup contract's layout) plus a sibling .env, and hands back all the
// paths a test needs.
function makeFixture() {
  const root = tempDir();
  const dataDir = path.join(root, "data");
  const roomDir = path.join(dataDir, "rooms", "jackpot");
  fs.mkdirSync(roomDir, { recursive: true });

  fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({ ok: true }));
  fs.writeFileSync(path.join(dataDir, "sessions.json"), JSON.stringify({ sessions: "original" }));
  fs.writeFileSync(path.join(dataDir, "1.JPG"), Buffer.from("jpeg-bytes"));
  fs.writeFileSync(path.join(roomDir, "config.json"), JSON.stringify({ id: "jackpot" }));
  fs.writeFileSync(path.join(roomDir, "clues.json"), JSON.stringify({ clues: "original" }));
  fs.writeFileSync(path.join(roomDir, "intro.mp4"), Buffer.from("mp4-bytes"));

  const envPath = path.join(root, ".env");
  fs.writeFileSync(envPath, "HA_TOKEN=original\n");

  return { root, dataDir, envPath, roomDir };
}

async function zipFixture(fixture, includeMedia) {
  const outPath = path.join(fixture.root, "out", "ScreenGOD-daily-2026-09-22_0300.zip");
  await backupArchive.createBackupZip({
    dataDir: fixture.dataDir,
    envPath: fixture.envPath,
    outPath,
    includeMedia,
    meta: { kind: includeMedia ? "weekly" : "daily" },
  });
  return outPath;
}

// Counts the data/* files a zip actually carries, by reading the manifest
// fileCount the same way the tests assert against restoreFromZip's own.
async function dataFileCount(fixture, includeMedia) {
  const result = await backupArchive.createBackupZip({
    dataDir: fixture.dataDir,
    envPath: null, // isolate the count to data/ files, .env excluded on purpose
    outPath: path.join(fixture.root, "out", "count-only.zip"),
    includeMedia,
  });
  return result.fileCount;
}

// ---- round trip -------------------------------------------------------------

test("restoreFromZip merges a zip back over changed/missing/extra files, and restores .env", async () => {
  const fixture = makeFixture();
  const expectedFileCount = await dataFileCount(fixture, true);
  const zipPath = await zipFixture(fixture, true);
  const tempRoot = tempDir();

  // Mutate dataDir after the zip was made: change one file, delete another,
  // add a third that was never in the backup, and change .env too.
  fs.writeFileSync(path.join(fixture.dataDir, "sessions.json"), JSON.stringify({ sessions: "changed" }));
  fs.unlinkSync(path.join(fixture.roomDir, "clues.json"));
  fs.writeFileSync(path.join(fixture.dataDir, "extra.json"), JSON.stringify({ extra: true }));
  fs.writeFileSync(fixture.envPath, "HA_TOKEN=changed\n");

  const result = await restoreFromZip({
    zipPath,
    dataDir: fixture.dataDir,
    envPath: fixture.envPath,
    tempRoot,
  });

  assert.equal(
    JSON.parse(fs.readFileSync(path.join(fixture.dataDir, "sessions.json"), "utf8")).sessions,
    "original"
  );
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(fixture.roomDir, "clues.json"), "utf8")).clues,
    "original"
  );
  assert.ok(fs.existsSync(path.join(fixture.dataDir, "extra.json")), "untouched file must survive a restore");
  assert.equal(fs.readFileSync(fixture.envPath, "utf8"), "HA_TOKEN=original\n");

  assert.equal(result.envRestored, true);
  assert.equal(result.fileCount, expectedFileCount);
  assert.equal(result.manifest.includesMedia, true);

  const leftoverRestoreDirs = fs.readdirSync(tempRoot).filter((name) => name.startsWith("restore-"));
  assert.deepEqual(leftoverRestoreDirs, [], "the scratch folder must be cleaned up");
});

// ---- envPath: null ----------------------------------------------------------

test("a null envPath leaves .env on disk untouched and reports envRestored: false", async () => {
  const fixture = makeFixture();
  const zipPath = await zipFixture(fixture, false);
  const tempRoot = tempDir();

  fs.writeFileSync(fixture.envPath, "HA_TOKEN=changed\n");

  const result = await restoreFromZip({
    zipPath,
    dataDir: fixture.dataDir,
    envPath: null,
    tempRoot,
  });

  assert.equal(result.envRestored, false);
  assert.equal(fs.readFileSync(fixture.envPath, "utf8"), "HA_TOKEN=changed\n");
});

// ---- not a backup -------------------------------------------------------------

function buildZip(entries) {
  return new Promise((resolve, reject) => {
    const zip = new yazl.ZipFile();
    for (const entry of entries) {
      zip.addBuffer(Buffer.from(entry.content), entry.name);
    }
    const outPath = path.join(tempDir(), "not-a-backup.zip");
    const out = fs.createWriteStream(outPath);
    zip.outputStream.pipe(out);
    out.on("close", () => resolve(outPath));
    out.on("error", reject);
    zip.outputStream.on("error", reject);
    zip.end();
  });
}

test("a zip with no backup-manifest.json is rejected before dataDir is touched", async () => {
  const fixture = makeFixture();
  const originalSessions = fs.readFileSync(path.join(fixture.dataDir, "sessions.json"), "utf8");
  const tempRoot = tempDir();

  const zipPath = await buildZip([{ name: "data/sessions.json", content: JSON.stringify({ sessions: "from-bad-zip" }) }]);

  await assert.rejects(
    () => restoreFromZip({ zipPath, dataDir: fixture.dataDir, envPath: fixture.envPath, tempRoot }),
    (error) => {
      assert.match(error.message, /Not a ScreenGOD backup/);
      return true;
    }
  );

  assert.equal(fs.readFileSync(path.join(fixture.dataDir, "sessions.json"), "utf8"), originalSessions);

  const leftoverRestoreDirs = fs.readdirSync(tempRoot).filter((name) => name.startsWith("restore-"));
  assert.deepEqual(leftoverRestoreDirs, [], "the scratch folder must be cleaned up even on failure");
});

// ---- data/backups/** is never restored ---------------------------------------

test("a data/backups/** entry in the zip is skipped, other data entries still land", async () => {
  const fixture = makeFixture();
  const tempRoot = tempDir();

  const manifest = { createdAt: new Date().toISOString(), includesMedia: false, fileCount: 2, mediaSkipped: 0 };
  const zipPath = await buildZip([
    { name: "backup-manifest.json", content: JSON.stringify(manifest) },
    { name: "data/sessions.json", content: JSON.stringify({ sessions: "from-zip" }) },
    { name: "data/backups/daily/old.zip", content: "not a real zip, must never land on disk" },
  ]);

  const result = await restoreFromZip({ zipPath, dataDir: fixture.dataDir, envPath: null, tempRoot });

  assert.equal(
    JSON.parse(fs.readFileSync(path.join(fixture.dataDir, "sessions.json"), "utf8")).sessions,
    "from-zip"
  );
  assert.equal(
    fs.existsSync(path.join(fixture.dataDir, "backups", "daily", "old.zip")),
    false,
    "a backup must never restore an earlier backup into dataDir/backups"
  );
  assert.equal(result.fileCount, 1, "the skipped backups/ entry must not be counted");
});

// ---- EXDEV fallback -----------------------------------------------------------

test("an EXDEV rename error on the first file falls back to copy+unlink and still restores it correctly", async () => {
  const fixture = makeFixture();
  const zipPath = await zipFixture(fixture, false);
  const tempRoot = tempDir();

  fs.writeFileSync(path.join(fixture.dataDir, "sessions.json"), JSON.stringify({ sessions: "changed" }));

  let calls = 0;
  const renameImpl = (source, target) => {
    calls += 1;
    if (calls === 1) {
      const error = new Error("cross-device link not permitted");
      error.code = "EXDEV";
      return Promise.reject(error);
    }
    return fs.promises.rename(source, target);
  };

  const result = await restoreFromZip({
    zipPath,
    dataDir: fixture.dataDir,
    envPath: fixture.envPath,
    tempRoot,
    renameImpl,
  });

  assert.ok(calls >= 1, "renameImpl must actually be used");
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(fixture.dataDir, "sessions.json"), "utf8")).sessions,
    "original",
    "the EXDEV-then-copy fallback must still land the right bytes"
  );
  assert.equal(result.fileCount > 0, true);
});
