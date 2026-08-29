const { Menu, dialog, shell, BrowserWindow } = require("electron");
const fileManager = require("./fileManager"); // Import your file manager
const { ensureInDataFolder, pickAndImportFile } = require("./fileHelpers.js");
const displayHub = require("./server/displayHub.js");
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

                // Ensure a blank copy exists in the data folder (always
                // overwrite — this is a brand new file, any same-named file
                // in the data folder is stale by definition).
                const relativePath = ensureInDataFolder(newFilePath, dataFolderPath, {
                  overwrite: true,
                });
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

              // Notify every display client (Electron's secondWindow and
              // any WS display clients) of the new wallpaper
              displayHub.sendMediaToDisplay(
                "wallpaper-selected",
                relativePath,
                getDataFolderPath()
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
              // Control panel just updates a file-name label - Electron only.
              mainWindow.webContents.send(
                "video-selected",
                path.join(getDataFolderPath(), relativePath)
              );
              // Guest display actually plays the video - needs every client.
              displayHub.sendMediaToDisplay(
                "video-selected",
                relativePath,
                getDataFolderPath()
              );
              console.log("Video set to:", relativePath);
            }
          },
        },
      ],
    },
    {
      // Phase C6 (CAMERA_PLAN.md): the way into the camera settings screen.
      //
      // The screen itself lives in the control panel's renderer (index.html +
      // control_section/cameraSettings.js), not in a window of its own like
      // the Home Assistant linker, because it has to work over the WS
      // transport too - a BrowserWindow would have been Electron-only. So this
      // item just asks the renderer to open it, over the generic
      // electronAPI.onFromMain channel both transports already expose.
      label: "Cameras",
      submenu: [
        {
          label: "Camera Settings",
          accelerator: "Ctrl+Shift+C",
          click() {
            mainWindow.webContents.send("open-camera-settings");
            mainWindow.focus();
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

            const relativePath = ensureInDataFolder(filePaths[0], dataFolderPath);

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
  return pickAndImportFile(mainWindow, { filters, title, dataFolderPath });
}

module.exports = { createMenu, createHALinkerWindow };
