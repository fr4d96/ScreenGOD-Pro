const { Menu, dialog, BrowserWindow } = require("electron");
const fileManager = require("./fileManager");
const path = require("path");
const fs = require("fs");

const info_text = `
DATA FOLDER
- Stores all data: configuration, clue JSON files, photos, sounds, videos, etc.
- Must always be in the same folder as the app's .exe (inside the "Screen Human" folder).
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

const { getDataFolderPath } = require("./path.js");

// ==================== ADD THIS SECTION ====================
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
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
    title: 'Home Assistant Linker',
    backgroundColor: '#667eea'
  });

  haLinkerWindow.loadFile('haAutomiser.html');

  haLinkerWindow.webContents.openDevTools();

  // Clean up reference when window is closed
  haLinkerWindow.on('closed', () => {
    haLinkerWindow = null;
  });
}
// ==================== END OF ADDITION ====================

const createMenu = (mainWindow, secondWindow) => {
  const dataFolderPath = getDataFolderPath();
  const menuTemplate = [
    {
      label: "New File",
      click() {
        dialog
          .showSaveDialog(mainWindow, {
            title: "Create New Clue File",
            defaultPath: fs.existsSync(dataFolderPath)
              ? dataFolderPath
              : undefined,
            filters: [{ name: "JSON Files", extensions: ["json"] }],
          })
          .then((result) => {
            if (!result.canceled && result.filePath) {
              const newFilePath = result.filePath;

              try {
                fs.writeFileSync(newFilePath, "");

                const fileName = path.basename(newFilePath);
                const destPath = path.join(dataFolderPath, fileName);

                if (!newFilePath.startsWith(dataFolderPath)) {
                  fs.copyFileSync(newFilePath, destPath);
                } else {
                  fs.writeFileSync(destPath, "");
                }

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
      accelerator: "Ctrl+S",
      click() {
        mainWindow.webContents.send("save-clues-request");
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
              fileManager.updateConfig("wallpaper", relativePath);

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
    { label: "Language" },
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
    // ==================== ADD THIS NEW MENU ITEM ====================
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
      ]
    },
    // ==================== END OF MENU ITEM ADDITION ====================
  ];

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

  if (!selectedPath.startsWith(dataFolderPath)) {
    const fileName = path.basename(selectedPath);
    const destPath = path.join(dataFolderPath, fileName);
    if (!fs.existsSync(destPath)) {
      fs.copyFileSync(selectedPath, destPath);
    }
    return path.relative(dataFolderPath, destPath);
  } else {
    return path.relative(dataFolderPath, selectedPath);
  }
}

// ==================== UPDATE EXPORTS ====================
module.exports = { createMenu, createHALinkerWindow };
// ==================== END ====================