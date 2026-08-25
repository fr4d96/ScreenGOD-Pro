const { dialog } = require("electron");
const fs = require("fs");
const path = require("path");

// Ensures a copy of `absoluteSourcePath` exists inside `dataFolderPath`.
// Returns the path relative to dataFolderPath. No-ops (just returns the
// relative path) if the source is already inside the data folder.
// Pass `overwrite: true` to always (re)copy, e.g. when the source is known
// to be freshly created and any same-named file in the data folder is stale.
function ensureInDataFolder(absoluteSourcePath, dataFolderPath, { overwrite = false } = {}) {
  if (absoluteSourcePath.startsWith(dataFolderPath)) {
    return path.relative(dataFolderPath, absoluteSourcePath);
  }

  const fileName = path.basename(absoluteSourcePath);
  const destPath = path.join(dataFolderPath, fileName);

  if (overwrite || !fs.existsSync(destPath)) {
    fs.copyFileSync(absoluteSourcePath, destPath);
  }

  return path.relative(dataFolderPath, destPath);
}

// Opens a file picker and ensures the chosen file lives inside the data
// folder, returning its relative path (or null if the dialog was cancelled).
async function pickAndImportFile(browserWindow, { filters, title = "Select File", dataFolderPath }) {
  const { canceled, filePaths } = await dialog.showOpenDialog(browserWindow, {
    title,
    defaultPath: fs.existsSync(dataFolderPath) ? dataFolderPath : undefined,
    properties: ["openFile"],
    filters,
  });

  if (canceled || filePaths.length === 0) return null;

  return ensureInDataFolder(filePaths[0], dataFolderPath);
}

module.exports = { ensureInDataFolder, pickAndImportFile };
