// The inverse of backupArchive.js: takes a ScreenGOD-*.zip and puts its
// contents back under a live data/ folder. The one rule that matters more
// than any other here is "never wipe" - a restore merges a backup's files
// over the current ones, it does not make dataDir look exactly like the zip.
// A file that only exists on disk (created since the backup, or simply not
// part of what that backup kind carries) is left completely alone.
//
// Extraction always goes to a scratch folder first, never straight into
// dataDir: that is what lets us refuse a non-backup zip (no manifest) before
// a single real file is touched, and what gives EXDEV (temp folder on a
// different volume/drive than dataDir) somewhere to copy from.

const fs = require("fs");
const path = require("path");
const extract = require("extract-zip");

async function moveFile(source, target, renameImpl) {
  try {
    await renameImpl(source, target);
  } catch (error) {
    if (error.code !== "EXDEV") throw error;
    // Cross-volume: rename can't do it atomically, so copy the bytes across
    // and only then remove the source.
    await fs.promises.copyFile(source, target);
    await fs.promises.unlink(source);
  }
}

// Recursively lists every file under `dir`, returning paths relative to it
// (posix-style, forward slashes) regardless of platform - these relative
// paths are what we join back onto dataDir and what show up in error
// messages, and a backup's own archive paths are already forward-slashed.
async function walkRelative(dir) {
  const files = [];

  async function walk(currentDir, relDir) {
    let entries;
    try {
      entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }

    for (const entry of entries) {
      const entryPath = path.join(currentDir, entry.name);
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        await walk(entryPath, relPath);
        continue;
      }
      if (!entry.isFile()) continue;
      files.push(relPath);
    }
  }

  await walk(dir, "");
  return files;
}

async function restoreFromZip({ zipPath, dataDir, envPath, tempRoot, renameImpl = fs.promises.rename }) {
  const tempDir = path.join(path.resolve(tempRoot), `restore-${Date.now()}`);
  await fs.promises.mkdir(tempDir, { recursive: true });

  try {
    // extract-zip already refuses zip-slip entries (anything that would land
    // outside `dir`), so this alone protects the temp folder; dataDir gets
    // its own guard below, once we know what each entry's target is.
    await extract(zipPath, { dir: tempDir });

    const manifestPath = path.join(tempDir, "backup-manifest.json");
    let manifest;
    try {
      manifest = JSON.parse(await fs.promises.readFile(manifestPath, "utf8"));
    } catch (error) {
      throw new Error("Not a ScreenGOD backup: backup-manifest.json is missing");
    }

    const resolvedDataDir = path.resolve(dataDir);
    const extractedDataDir = path.join(tempDir, "data");
    const relFiles = await walkRelative(extractedDataDir);

    let fileCount = 0;
    for (const relPath of relFiles) {
      // "data/backups/..." never leaves the zip: restoring it would put an
      // earlier backup's contents inside dataDir/backups, right where the
      // next daily/weekly run would find and re-archive it.
      const firstSegment = relPath.split("/")[0];
      if (firstSegment === "backups") continue;

      const source = path.join(extractedDataDir, ...relPath.split("/"));
      const target = path.join(resolvedDataDir, ...relPath.split("/"));

      // Defence in depth on top of extract-zip's own zip-slip guard: nothing
      // moves anywhere but inside dataDir.
      if (!path.resolve(target).startsWith(resolvedDataDir + path.sep)) {
        throw new Error(`Refusing to restore outside dataDir: data/${relPath}`);
      }

      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      try {
        await moveFile(source, target, renameImpl);
      } catch (error) {
        throw new Error(`Could not replace data/${relPath}: ${error.code || error.message}`);
      }
      fileCount += 1;
    }

    let envRestored = false;
    if (envPath) {
      const extractedEnvPath = path.join(tempDir, ".env");
      if (fs.existsSync(extractedEnvPath)) {
        await fs.promises.mkdir(path.dirname(envPath), { recursive: true });
        await moveFile(extractedEnvPath, envPath, renameImpl);
        envRestored = true;
      }
    }

    return { fileCount, envRestored, manifest };
  } finally {
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  }
}

module.exports = { restoreFromZip };
