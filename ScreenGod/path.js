// paths.js (used only in main process)
const { app } = require("electron");
const path = require("path");
const fs = require("fs");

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
  const dataFolderPath = path.join(baseDir, "data");

  if (!fs.existsSync(dataFolderPath)) {
    fs.mkdirSync(dataFolderPath, { recursive: true });
  }

  console.log(dataFolderPath);
  return dataFolderPath;
}

module.exports = { getDataFolderPath };
