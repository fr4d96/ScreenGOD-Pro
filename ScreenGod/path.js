// paths.js (used only in main process)
const { app } = require("electron");
const path = require("path");
const fs = require("fs");
const demoMode = require("./demo/demoMode.js");
const demoData = require("./demo/demoData.js");

function getDataFolderPath() {
  let baseDir;

  if (app.isPackaged) {
    // ✅ Use portable executable dir if available, else fallback to .exe location
    baseDir =
      process.env.PORTABLE_EXECUTABLE_DIR || path.dirname(app.getPath("exe"));
  } else {
    // Development: use project directory (where main.js lives)
    console.log("In dev mode");
    baseDir = app.getAppPath();
  }
  // Demo mode never uses data/: it has its own folder, built from the
  // committed seed on first use (demo/demoData.js).
  if (demoMode.isDemo()) {
    const demoFolder = demoData.dataDir(baseDir);
    demoData.ensureDemoData({ dir: demoFolder });
    return demoFolder;
  }

  const dataFolderPath = path.join(baseDir, "data");

  if (!fs.existsSync(dataFolderPath)) {
    fs.mkdirSync(dataFolderPath, { recursive: true });
  }

  console.log(dataFolderPath);
  return dataFolderPath;
}

module.exports = { getDataFolderPath };
