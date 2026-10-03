// Turns `data/` into a single .zip: the file format shared by the daily
// (state-only) and weekly (state + media) backup, and the naming/listing/
// pruning that goes with it. No Electron here - the scheduler that decides
// WHEN to call this is a separate module so both stay unit-testable without a
// running app.
//
// Product shape (decided by the venue owner, not re-litigated here): the
// daily backup skips media because it runs often and is meant to be small and
// fast to restore from. A weekly full backup (media included) to a Google
// Drive folder existed too and was removed on 2026-10-03 - the venue syncs the
// whole ScreenGOD folder to Drive instead. includeMedia stays supported here
// so an old full zip can still be read and restored by hand.
// `.env` rides along - a rebuilt PC with no `.env` is a PC that can't
// talk to Home Assistant or the cameras, and that is worse than the secrets
// living in one more place the venue owner already controls.

const fs = require("fs");
const os = require("os");
const path = require("path");
const yazl = require("yazl");

const MEDIA_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg",
  ".mp4", ".m4v", ".mov", ".avi", ".mkv", ".webm",
  ".mp3", ".m4a", ".wav", ".ogg", ".flac", ".aac",
]);

function isMediaFile(fileName) {
  return MEDIA_EXTENSIONS.has(path.extname(String(fileName)).toLowerCase());
}

function pad2(value) {
  return String(value).padStart(2, "0");
}

// Local time, not UTC: the file name is what a human reads off a folder
// listing to find "last night's backup", and a venue PC's clock is already
// set to the venue's own time zone.
function backupFileName(kind, date) {
  const when = date instanceof Date ? date : new Date(date);
  const yyyy = when.getFullYear();
  const mm = pad2(when.getMonth() + 1);
  const dd = pad2(when.getDate());
  const hh = pad2(when.getHours());
  const min = pad2(when.getMinutes());
  return `ScreenGOD-${kind}-${yyyy}-${mm}-${dd}_${hh}${min}.zip`;
}

const NAME_PATTERN = /^ScreenGOD-(daily|weekly)-(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})\.zip$/;

function parseBackupFileName(name) {
  const match = NAME_PATTERN.exec(String(name));
  if (!match) return null;

  const [, kind, year, month, day, hour, minute] = match;
  return {
    kind,
    createdAt: new Date(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hour),
      Number(minute)
    ),
  };
}

// Windows paths are case-insensitive: a drive-letter or folder case mismatch
// between `dataDir` and an `exclude` entry (one typed by an admin, one from
// the OS) must not defeat the skip. macOS/Linux paths are case-sensitive, so
// leave them alone there.
function samePath(a, b) {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

// Recursively lists every FILE under `dataDir`, skipping any directory whose
// resolved path matches one in `skipDirs` (so `data/backups` never ends up
// inside its own backup) and the usual OS/editor litter. Directories that
// vanish mid-walk (a room folder mid-rename) are treated as simply empty
// rather than a fatal error - the file inside them, if any, is just gone.
async function walkDataDir(dataDir, skipDirs) {
  const files = [];

  async function walk(currentDir) {
    let entries;
    try {
      entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }

    for (const entry of entries) {
      const entryPath = path.join(currentDir, entry.name);

      if (entry.isDirectory()) {
        if (skipDirs.some((skip) => samePath(entryPath, skip))) continue;
        await walk(entryPath);
        continue;
      }

      if (!entry.isFile()) continue; // symlinks/sockets/etc. are not data
      if (entry.name === ".DS_Store" || entry.name === "Thumbs.db") continue;
      if (entry.name.endsWith(".part")) continue;

      files.push(entryPath);
    }
  }

  await walk(path.resolve(dataDir));
  return files;
}

// Pipes yazl's output into `partPath` and resolves once the file is fully
// written. Rejects on any "error" - a zip whose source file vanished or
// changed size between our stat check and yazl actually reading it is a
// failure this cannot mask, so it fails the backup rather than silently
// producing a truncated archive.
//
// `earlyError` is a problem yazl already reported before this was called -
// see createBackupZip for why that can happen at all.
function writeZipToFile(zip, partPath, earlyError) {
  return new Promise((resolve, reject) => {
    if (earlyError) {
      reject(earlyError);
      return;
    }
    let settled = false;
    const out = fs.createWriteStream(partPath);
    const fail = (error) => {
      if (settled) return;
      settled = true;
      // Close our handle before rejecting: the caller deletes the .part file
      // next, and Windows will not delete a file that is still open.
      zip.outputStream.unpipe(out);
      if (out.closed) {
        reject(error);
      } else {
        out.once("close", () => reject(error));
        out.destroy();
      }
    };

    zip.on("error", fail);
    zip.outputStream.on("error", fail);
    out.on("error", fail);
    out.on("close", () => {
      if (settled) return;
      settled = true;
      resolve();
    });

    zip.outputStream.pipe(out);
  });
}

async function createBackupZip({
  dataDir,
  envPath,
  outPath,
  includeMedia,
  exclude = [],
  meta = {},
}) {
  // `data/backups` is excluded unconditionally - a backup must never be able
  // to contain an earlier backup, regardless of what the caller passes.
  const skipDirs = [path.join(dataDir, "backups"), ...exclude];
  const candidates = await walkDataDir(dataDir, skipDirs);

  await fs.promises.mkdir(path.dirname(outPath), { recursive: true });
  const partPath = `${outPath}.part`;

  const zip = new yazl.ZipFile();
  // yazl reports a source file problem on the ZipFile itself, not on its
  // outputStream, and it starts reading files as soon as they are added -
  // while this loop is still awaiting the next stat - so the listener has to
  // be on from the start. With none, Node throws the error as an uncaught
  // exception and lifecycleLogger exits the app: that is how the 03:00 daily
  // backup was closing ScreenGod overnight.
  let earlyError = null;
  zip.on("error", (error) => {
    if (!earlyError) earlyError = error;
  });
  let fileCount = 0;
  let mediaSkipped = 0;

  for (const absPath of candidates) {
    const media = isMediaFile(absPath);
    if (media && !includeMedia) {
      mediaSkipped += 1;
      continue;
    }

    // Stat ourselves rather than let yazl do it lazily: yazl's own stat
    // happens when the output stream is actually read, by which point there
    // is no way to skip the file cleanly - it surfaces as a stream error
    // instead. Statting up front turns "renamed/deleted between readdir and
    // now" into a quiet skip instead of an aborted backup.
    let stat;
    try {
      stat = await fs.promises.stat(absPath);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }

    const relParts = path.relative(dataDir, absPath).split(path.sep);
    const archivePath = `data/${relParts.join("/")}`;

    if (media) {
      // Media is already compressed (jpg/mp4/...); asking zip to compress it
      // again only burns CPU for a file that will not get smaller. It is also
      // the bulk of a weekly backup, so it streams from disk rather than
      // being held in memory.
      zip.addFile(absPath, archivePath, {
        compress: false,
        mtime: stat.mtime,
        mode: stat.mode,
      });
    } else {
      // Everything else is small (the whole non-media data folder is well
      // under a few MB) and some of it - the logs, the session store - is
      // written to while the app runs. Read it now, in one go, so the zip
      // holds a snapshot: streamed lazily, a file that grows before yazl
      // gets to it fails yazl's size check and the whole backup with it.
      let contents;
      try {
        contents = await fs.promises.readFile(absPath);
      } catch (error) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
      zip.addBuffer(contents, archivePath, { mtime: stat.mtime, mode: stat.mode });
    }
    fileCount += 1;
  }

  if (envPath) {
    let envStat = null;
    try {
      envStat = await fs.promises.stat(envPath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (envStat) {
      const envContents = await fs.promises.readFile(envPath);
      zip.addBuffer(envContents, ".env", { mtime: envStat.mtime, mode: envStat.mode });
      fileCount += 1;
    }
  }

  const manifest = {
    ...meta,
    createdAt: new Date().toISOString(),
    includesMedia: includeMedia,
    fileCount,
    mediaSkipped,
    dataDir,
    hostname: os.hostname(),
  };
  zip.addBuffer(Buffer.from(JSON.stringify(manifest, null, 2)), "backup-manifest.json");

  zip.end();
  try {
    await writeZipToFile(zip, partPath, earlyError);
  } catch (error) {
    await fs.promises.rm(partPath, { force: true });
    throw error;
  }

  await fs.promises.rename(partPath, outPath);
  // Not the size yazl's own end() callback reports: that is yazl's estimate
  // of what it is about to write, and stat is the truth of what landed on
  // disk.
  const finalStat = await fs.promises.stat(outPath);

  return { path: outPath, bytes: finalStat.size, fileCount, mediaSkipped };
}

async function listBackups(dir, kind) {
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }

  const backups = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const parsed = parseBackupFileName(entry.name);
    if (!parsed || parsed.kind !== kind) continue;

    const fullPath = path.join(dir, entry.name);
    const stat = await fs.promises.stat(fullPath);
    backups.push({ name: entry.name, path: fullPath, bytes: stat.size, createdAt: parsed.createdAt });
  }

  // Sorted by the name's own timestamp, not mtime: Drive for Desktop rewrites
  // mtimes on sync, which would otherwise reorder backups behind the app's
  // back and make "newest" lie.
  backups.sort((a, b) => b.createdAt - a.createdAt);
  return backups;
}

async function pruneBackups(dir, kind, keep) {
  const backups = await listBackups(dir, kind);
  const toDelete = backups.slice(keep);

  for (const backup of toDelete) {
    await fs.promises.unlink(backup.path);
  }

  return toDelete.map((backup) => backup.name);
}

module.exports = {
  MEDIA_EXTENSIONS,
  isMediaFile,
  backupFileName,
  parseBackupFileName,
  createBackupZip,
  listBackups,
  pruneBackups,
};
