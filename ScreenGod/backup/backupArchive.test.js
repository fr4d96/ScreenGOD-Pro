const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const yauzl = require("yauzl");

const backupArchive = require("./backupArchive.js");

// What these tests are for.
//
// A backup nobody can restore from is worse than no backup: it is the kind of
// failure that is only discovered the day it is needed. So the bar here is
// not "createBackupZip runs" but "the zip it produced contains exactly the
// right files, and nothing it must never contain (an old backup, a media
// file a daily run promised to skip)".

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sg-backup-"));
}

// Reads a zip back with yauzl and returns { entries: [names...], manifest }.
function readZip(zipPath) {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (openError, zipfile) => {
      if (openError) return reject(openError);

      const entries = [];
      let manifest = null;

      zipfile.on("error", reject);
      zipfile.readEntry();
      zipfile.on("entry", (entry) => {
        entries.push(entry.fileName);

        if (entry.fileName !== "backup-manifest.json") {
          zipfile.readEntry();
          return;
        }

        zipfile.openReadStream(entry, (streamError, readStream) => {
          if (streamError) return reject(streamError);
          const chunks = [];
          readStream.on("data", (chunk) => chunks.push(chunk));
          readStream.on("end", () => {
            manifest = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            zipfile.readEntry();
          });
          readStream.on("error", reject);
        });
      });
      zipfile.on("end", () => resolve({ entries, manifest }));
    });
  });
}

// Builds a fresh temp dir with a realistic mini data tree, matching the
// layout described in the backup contract: `data/*.json`, media at both the
// top level and inside a room folder, a room's `pending/` folder, an existing
// `data/backups/old.zip` that must never be swept into a new backup, and a
// sibling `.env`.
function makeFixture() {
  const root = tempDir();
  const dataDir = path.join(root, "data");
  const roomDir = path.join(dataDir, "rooms", "jackpot");

  fs.mkdirSync(path.join(roomDir, "pending"), { recursive: true });
  fs.mkdirSync(path.join(dataDir, "backups"), { recursive: true });

  fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({ ok: true }));
  fs.writeFileSync(path.join(dataDir, "sessions.json"), JSON.stringify([]));
  fs.writeFileSync(path.join(dataDir, "1.JPG"), Buffer.from("jpeg-bytes"));
  fs.writeFileSync(path.join(roomDir, "config.json"), JSON.stringify({ id: "jackpot" }));
  fs.writeFileSync(path.join(roomDir, "intro.mp4"), Buffer.from("mp4-bytes"));
  fs.writeFileSync(path.join(roomDir, "pending", "x.json"), JSON.stringify({ pending: 1 }));
  fs.writeFileSync(path.join(dataDir, "backups", "old.zip"), Buffer.from("not a real zip"));

  const envPath = path.join(root, ".env");
  fs.writeFileSync(envPath, "HA_TOKEN=secret\n");

  return { root, dataDir, envPath };
}

// ---- createBackupZip -------------------------------------------------------

test("a daily backup carries state but no media, and nothing from data/backups", async () => {
  const { dataDir, envPath } = makeFixture();
  const outPath = path.join(dataDir, "..", "out", "daily.zip");

  const result = await backupArchive.createBackupZip({
    dataDir,
    envPath,
    outPath,
    includeMedia: false,
  });

  assert.equal(result.mediaSkipped, 2, "the top-level .JPG and the room's .mp4");
  assert.equal(result.path, outPath);

  const stat = fs.statSync(outPath);
  assert.equal(result.bytes, stat.size, "bytes must be the real size on disk, not an estimate");

  assert.equal(fs.existsSync(`${outPath}.part`), false, "no .part left behind on success");

  const { entries } = await readZip(outPath);
  assert.ok(entries.includes("data/config.json"));
  assert.ok(entries.includes("data/sessions.json"));
  assert.ok(entries.includes("data/rooms/jackpot/config.json"));
  assert.ok(entries.includes("data/rooms/jackpot/pending/x.json"));
  assert.ok(entries.includes(".env"));
  assert.ok(entries.includes("backup-manifest.json"));

  assert.ok(!entries.some((name) => /\.jpg$/i.test(name)), "no jpg in a daily backup");
  assert.ok(!entries.some((name) => /\.mp4$/i.test(name)), "no mp4 in a daily backup");
  assert.ok(!entries.some((name) => name.includes("backups/")), "a backup must never contain earlier backups");
});

// Makes `filePath` grow by `extra` bytes at the moment yazl opens it for
// reading - after yazl has already recorded its size. That is the race the
// 03:00 backup lost on the venue PC: the app appends to a log while the zip
// is being written, yazl reads more bytes than it stat'ed, and raises "file
// data stream has unexpected number of bytes". Returns a restore function.
function growFileWhenZipOpensIt(filePath, extra = "grew mid-backup\n") {
  const original = fs.createReadStream;
  fs.createReadStream = function (target, ...rest) {
    if (path.resolve(String(target)) === path.resolve(filePath)) {
      fs.appendFileSync(filePath, extra);
    }
    return original.call(this, target, ...rest);
  };
  return () => {
    fs.createReadStream = original;
  };
}

test("a log written to during the backup is captured as it was, not a crash", async () => {
  const { dataDir, envPath } = makeFixture();
  const logPath = path.join(dataDir, "lifecycle.log");
  fs.writeFileSync(logPath, "line one\n");
  const outPath = path.join(dataDir, "..", "out", "daily.zip");

  const restore = growFileWhenZipOpensIt(logPath);
  let result;
  try {
    result = await backupArchive.createBackupZip({ dataDir, envPath, outPath, includeMedia: false });
  } finally {
    restore();
  }

  assert.equal(result.path, outPath);
  const { entries } = await readZip(outPath);
  assert.ok(entries.includes("data/lifecycle.log"));
});

test("a media file that changes size mid-backup fails the backup instead of the app", async () => {
  const { dataDir, envPath } = makeFixture();
  const mediaPath = path.join(dataDir, "rooms", "jackpot", "intro.mp4");
  const outPath = path.join(dataDir, "..", "out", "weekly.zip");

  // Before the fix this error was thrown with no listener, so it reached
  // process "uncaughtException" - which lifecycleLogger turns into an exit.
  let uncaught = null;
  const onUncaught = (error) => {
    uncaught = error;
  };
  process.prependListener("uncaughtException", onUncaught);
  const restore = growFileWhenZipOpensIt(mediaPath);
  try {
    await assert.rejects(
      backupArchive.createBackupZip({ dataDir, envPath, outPath, includeMedia: true }),
      /unexpected number of bytes/
    );
  } finally {
    restore();
    process.removeListener("uncaughtException", onUncaught);
  }

  assert.equal(uncaught, null, "the failure must come back as a rejection, not an uncaught exception");
  assert.equal(fs.existsSync(`${outPath}.part`), false, "a failed backup leaves no .part behind");
  assert.equal(fs.existsSync(outPath), false);
});

test("a weekly backup carries media too, and says so in its manifest", async () => {
  const { dataDir, envPath } = makeFixture();
  const outPath = path.join(dataDir, "..", "out", "weekly.zip");

  const result = await backupArchive.createBackupZip({
    dataDir,
    envPath,
    outPath,
    includeMedia: true,
    meta: { kind: "weekly" },
  });

  assert.equal(result.mediaSkipped, 0);

  const { entries, manifest } = await readZip(outPath);
  assert.ok(entries.includes("data/1.JPG"));
  assert.ok(entries.includes("data/rooms/jackpot/intro.mp4"));

  assert.equal(manifest.includesMedia, true);
  assert.equal(manifest.kind, "weekly");
  assert.equal(manifest.fileCount, result.fileCount);
  assert.equal(manifest.mediaSkipped, 0);
  assert.equal(typeof manifest.hostname, "string");
  assert.equal(manifest.dataDir, dataDir);
});

test("exclude skips an extra directory entirely", async () => {
  const { dataDir, envPath } = makeFixture();
  const scratchDir = path.join(dataDir, "rooms", "jackpot", "pending");
  const outPath = path.join(dataDir, "..", "out", "excluded.zip");

  await backupArchive.createBackupZip({
    dataDir,
    envPath,
    outPath,
    includeMedia: false,
    exclude: [scratchDir],
  });

  const { entries } = await readZip(outPath);
  assert.ok(!entries.some((name) => name.includes("pending/")), "excluded directory must not appear");
  assert.ok(entries.includes("data/config.json"), "unrelated files still get backed up");
});

test("a null envPath is skipped without error and adds no .env entry", async () => {
  const { dataDir } = makeFixture();
  const outPath = path.join(dataDir, "..", "out", "no-env.zip");

  const result = await backupArchive.createBackupZip({
    dataDir,
    envPath: null,
    outPath,
    includeMedia: false,
  });

  assert.ok(result.bytes > 0);
  const { entries } = await readZip(outPath);
  assert.ok(!entries.includes(".env"));
});

// ---- naming -----------------------------------------------------------------

test("backupFileName and parseBackupFileName round-trip through local time", () => {
  const when = new Date(2026, 8, 22, 3, 0); // 2026-09-22 03:00 local
  const name = backupArchive.backupFileName("daily", when);
  assert.equal(name, "ScreenGOD-daily-2026-09-22_0300.zip");

  const parsed = backupArchive.parseBackupFileName(name);
  assert.equal(parsed.kind, "daily");
  assert.equal(parsed.createdAt.getTime(), when.getTime());
});

test("parseBackupFileName rejects the wrong shape or kind", () => {
  assert.equal(backupArchive.parseBackupFileName("notes.txt"), null);
  assert.equal(backupArchive.parseBackupFileName("ScreenGOD-monthly-2026-09-22_0300.zip"), null);
});

// ---- listBackups / pruneBackups ---------------------------------------------

test("listBackups sorts newest first by the file name, not by mtime", async () => {
  const dir = tempDir();

  // Written out of mtime order on purpose: an old file touched last should
  // still sort as old, because Drive for Desktop can rewrite mtimes on sync.
  const names = [
    "ScreenGOD-daily-2026-09-20_0300.zip",
    "ScreenGOD-daily-2026-09-22_0300.zip",
    "ScreenGOD-daily-2026-09-21_0300.zip",
  ];
  for (const name of names) {
    fs.writeFileSync(path.join(dir, name), "x");
  }
  // Deliberately rewrite mtimes backwards relative to filename order.
  fs.utimesSync(path.join(dir, names[1]), new Date(2000, 0, 1), new Date(2000, 0, 1));

  const listed = await backupArchive.listBackups(dir, "daily");
  assert.deepEqual(
    listed.map((b) => b.name),
    [
      "ScreenGOD-daily-2026-09-22_0300.zip",
      "ScreenGOD-daily-2026-09-21_0300.zip",
      "ScreenGOD-daily-2026-09-20_0300.zip",
    ]
  );
});

test("listBackups returns [] for a missing directory", async () => {
  const missing = path.join(tempDir(), "does-not-exist");
  assert.deepEqual(await backupArchive.listBackups(missing, "daily"), []);
});

test("pruneBackups deletes the oldest beyond `keep` and leaves other kinds alone", async () => {
  const dir = tempDir();
  const dailyNames = [
    "ScreenGOD-daily-2026-09-20_0300.zip",
    "ScreenGOD-daily-2026-09-21_0300.zip",
    "ScreenGOD-daily-2026-09-22_0300.zip",
  ];
  const weeklyName = "ScreenGOD-weekly-2026-09-14_0330.zip";

  for (const name of [...dailyNames, weeklyName]) {
    fs.writeFileSync(path.join(dir, name), "x");
  }

  const deleted = await backupArchive.pruneBackups(dir, "daily", 2);
  assert.deepEqual(deleted, ["ScreenGOD-daily-2026-09-20_0300.zip"]);

  const remaining = fs.readdirSync(dir).sort();
  assert.deepEqual(remaining, [
    "ScreenGOD-daily-2026-09-21_0300.zip",
    "ScreenGOD-daily-2026-09-22_0300.zip",
    weeklyName,
  ]);
});
