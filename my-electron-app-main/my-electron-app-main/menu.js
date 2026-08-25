const { Menu, dialog, shell, BrowserWindow } = require("electron");
const fileManager = require("./fileManager"); // Import your file manager
const path = require("path");
const fs = require("fs");

const info_text = `
DATA FOLDER
- Stores all data: configuration, clue JSON files, photos, sounds, videos, etc.
- Must always be in the same folder as the app’s .exe (inside the "Screen Human" folder).
- If missing, the data folder will be automatically created.
- The config file is also auto-generated if missing.
- Any selected images, videos, or sounds are automatically copied into this folder.

SUPPORTED FORMATS
- Sound: MP3
- Video: MP4
- Images: JPG, PNG, GIF

SAVING CHANGES
- Clues (create, edit, move, delete) are only saved when you click "Save".
- Volume levels are also saved only when you click "Save".`;

//Fix that
const { getDataFolderPath } = require("./path.js");

let haLinkerWindow = null;

function createHALinkerWindow() {
  // Don't create multiple windows
  if (haLinkerWindow && !haLinkerWindow.isDestroyed()) {
    haLinkerWindow.focus();
    return;
  }

  haLinkerWindow = new BrowserWindow({
    width: 520,
    height: 780,
    resizable: true,
    minimizable: true,
    maximizable: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
    title: "Home Assistant Linker",
    backgroundColor: "#667eea",
  });

  haLinkerWindow.loadFile("haAutomiser.html");

  // Clean up reference when window is closed
  haLinkerWindow.on("closed", () => {
    haLinkerWindow = null;
  });
}

// Add a media dropdown : wallpaper, music, sound and video button
const createMenu = (mainWindow, secondWindow) => {
  const dataFolderPath = getDataFolderPath();
  const menuTemplate = [
    {
      label: "New File",
      click() {
        dialog
          .showSaveDialog(mainWindow, {
            title: "Create New Clue File",
            defaultPath: path.join(dataFolderPath, "newFile.json"),
            filters: [{ name: "JSON Files", extensions: ["json"] }],
          })
          .then((result) => {
            if (!result.canceled && result.filePath) {
              const newFilePath = result.filePath;

              try {
                // Write a completely empty file
                fs.writeFileSync(newFilePath, "");

                // ✅ Update the path
                const fileName = path.basename(newFilePath);
                const destPath = path.join(dataFolderPath, fileName);

                // Copy into data folder if created outside
                if (!newFilePath.startsWith(dataFolderPath)) {
                  fs.copyFileSync(newFilePath, destPath);
                } else {
                  fs.writeFileSync(destPath, ""); // already in data folder
                }

                // Save as relative
                const relativePath = path.relative(dataFolderPath, destPath);
                fileManager.updateConfig("lastOpenedFile", relativePath);

                mainWindow.setTitle(
                  `Screen Human - ${path.parse(relativePath).name}`
                );

                mainWindow.webContents.send(
                  "load-file-after-reload",
                  relativePath
                );
              } catch (err) {
                console.error("Failed to create blank file:", err);
              }
            }
          })
          .catch((err) => {
            console.error("Save dialog error:", err);
          });
      },
    },
    {
      label: "Open",
      async click() {
        try {
          const relativePath = await selectFile(
            mainWindow,
            [{ name: "JSON Files", extensions: ["json"] }],
            "Open Clue File"
          );

          if (relativePath) {
            // ✅ Update the file path in fileManager
            fileManager.updateConfig("lastOpenedFile", relativePath);

            mainWindow.setTitle(
              `Screen Human - ${path.parse(relativePath).name}`
            );

            mainWindow.webContents.send("load-file-after-reload", relativePath);
          }
        } catch (err) {
          console.error("Failed to open file:", err);
        }
      },
    },
    {
      label: "Save",
      accelerator: "Ctrl+S", // ✅ Add keyboard shortcut
      click() {
        mainWindow.webContents.send("save-clues-request"); // ✅ Send request to renderer
        // Reset label back to "Save" after 1 second
      },
    },
    {
      label: "Media",
      submenu: [
        {
          label: "Wallpaper",
          async click() {
            const relativePath = await selectFile(
              mainWindow,
              [{ name: "Images", extensions: ["jpg", "png", "gif"] }],
              "Open Wallpaper File"
            );
            if (relativePath) {
              // Update config file
              fileManager.updateConfig("wallpaper", relativePath);

              // Send IPC message to renderer with new wallpaper relative path
              secondWindow.webContents.send(
                "wallpaper-selected",
                path.join(getDataFolderPath(), relativePath)
              );

              console.log(
                "Wallpaper updated to:",
                path.join(getDataFolderPath(), relativePath)
              );
            }
          },
        },
        {
          label: "Music",
          async click() {
            const relativePath = await selectFile(
              mainWindow,
              [{ name: "Music", extensions: ["mp3", "wav", "ogg"] }],
              "Open Music File"
            );
            if (relativePath) {
              fileManager.updateConfig("music", relativePath);
              mainWindow.webContents.send(
                "music-selected",
                path.join(getDataFolderPath(), relativePath)
              );
              console.log("Music set to:", relativePath);
            }
          },
        },
        {
          label: "Sound",
          async click() {
            const relativePath = await selectFile(
              mainWindow,
              [{ name: "Sounds", extensions: ["mp3", "wav", "ogg", "m4a"] }],
              "Open Sound File"
            );
            if (relativePath) {
              fileManager.updateConfig("sound", relativePath);
              mainWindow.webContents.send(
                "sound-selected",
                path.join(getDataFolderPath(), relativePath)
              );
              console.log("Sound set to:", relativePath);
            }
          },
        },
        {
          label: "Video",
          async click() {
            const relativePath = await selectFile(
              mainWindow,
              [{ name: "Videos", extensions: ["mp4"] }],
              "Open Video File"
            );
            if (relativePath) {
              fileManager.updateConfig("video", relativePath);
              mainWindow.webContents.send(
                "video-selected",
                path.join(getDataFolderPath(), relativePath)
              );
              secondWindow.webContents.send(
                "video-selected",
                path.join(getDataFolderPath(), relativePath)
              );
              console.log("Video set to:", relativePath);
            }
          },
        },
      ],
    },
    {
      label: "Language",
      submenu: [
        {
          label: "Select translation",
          async click() {
            const relativePath = await selectFile(
              mainWindow,
              [{ name: "Translation", extensions: ["json"] }],
              "Select Translated File"
            );

            if (!relativePath) return; // user canceled

            const translationData =
              fileManager.loadTranslationFile(relativePath);

            if (translationData) {
              mainWindow.webContents.send(
                "translation-loaded",
                translationData
              );
            }
          },
        },
        {
          label: "Remove translation",
          click() {
            const translationData = null;
            mainWindow.webContents.send("translation-loaded", translationData);
          },
        },
      ],
    },
    {
      label: "History",
      click() {
        filePath = path.join(dataFolderPath, "history.txt");
        shell.openPath(filePath).then((err) => {
          if (err) console.error("Error opening file:", err);
        });
      },
    },
    {
      label: "Help",
      click() {
        dialog.showMessageBox(mainWindow, {
          type: "info",
          title: "About Screen Human",
          message: "Screen Human",
          detail: info_text,
          buttons: ["OK"],
        });
      },
    },
    {
      label: "Automations",
      submenu: [
        {
          label: "Select HA Links File",
          click: async () => {
            const dataFolderPath = getDataFolderPath();

            const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
              title: "Select Home Assistant Links File",
              defaultPath: fs.existsSync(dataFolderPath) ? dataFolderPath : undefined,
              properties: ["openFile"],
              filters: [{ name: "JSON Files", extensions: ["json"] }],
            });

            if (canceled || filePaths.length === 0) return;

            const selectedPath = filePaths[0];
            let relativePath;

            // If selected file is not inside data folder, copy it there
            if (!selectedPath.startsWith(dataFolderPath)) {
              const fileName = path.basename(selectedPath);
              const destPath = path.join(dataFolderPath, fileName);
              if (!fs.existsSync(destPath)) {
                fs.copyFileSync(selectedPath, destPath);
              }
              relativePath = fileName;
            } else {
              relativePath = path.basename(selectedPath);
            }

            // Save the selected file path to config
            fileManager.updateConfig("haLinksFile", relativePath);

            dialog.showMessageBox(mainWindow, {
              type: "info",
              title: "HA Links File Selected",
              message: `Home Assistant Links file set to: ${relativePath}`,
              buttons: ["OK"],
            });

            console.log("HA Links file set to:", relativePath);
          },
        },
        {
          label: "Edit HA Links",
          accelerator: "Ctrl+H",
          click() {
            createHALinkerWindow();
          },
        },
      ],
    },
  ];

  // Build the menu from the template
  const menu = Menu.buildFromTemplate(menuTemplate);
  return menu;
};

async function selectFile(mainWindow, filters, title = "Select File") {
  const dataFolderPath = getDataFolderPath();

  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title,
    defaultPath: fs.existsSync(dataFolderPath) ? dataFolderPath : undefined,
    properties: ["openFile"],
    filters,
  });

  if (canceled || filePaths.length === 0) return null;

  const selectedPath = filePaths[0];

  // If selected file is not inside data folder, copy it there
  if (!selectedPath.startsWith(dataFolderPath)) {
    const fileName = path.basename(selectedPath);
    const destPath = path.join(dataFolderPath, fileName);
    if (!fs.existsSync(destPath)) {
      fs.copyFileSync(selectedPath, destPath);
    }
    return path.relative(dataFolderPath, destPath); // ✅ relative to data folder
  } else {
    return path.relative(dataFolderPath, selectedPath); // ✅ relative to data folder
  }
}

module.exports = { createMenu, createHALinkerWindow };
