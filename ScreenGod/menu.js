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

const roomRegistry = require("./server/roomRegistry.js");

// PLAN.md Phase 3: the Electron windows are ordinary WebSocket clients now, so
// menu actions reach them through displayHub like any other client instead of
// via mainWindow.webContents.send().
const activeRoom = () => roomRegistry.getActiveRoom();

// PLAN.md Phase 2: every menu action operates on the ACTIVE room's folder.
// Resolved per call (never cached) so switching rooms takes effect
// immediately - a cached folder would silently write one room's imported
// media into another room's folder.
const getDataFolderPath = () => roomRegistry.getActiveRoom().folderPath;

let haLinkerWindow = null;

// Set by createMenu() - the local server's origin, so menu-opened windows load
// their pages the same way the main windows do (PLAN.md Phase 3).
let serverOrigin = null;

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
      // No preload - webShim.js sets the APIs up over the WebSocket, same as
      // every other client.
      contextIsolation: true,
      nodeIntegration: false,
    },
    title: "Home Assistant Linker",
    backgroundColor: "#667eea",
  });

  // HA links are per-room, so the linker has to say which room it is editing.
  const room = activeRoom();
  haLinkerWindow.loadURL(
    `${serverOrigin}/haAutomiser.html?room=${encodeURIComponent(room.id)}&local=1`
  );

  // Clean up reference when window is closed
  haLinkerWindow.on("closed", () => {
    haLinkerWindow = null;
  });
}

// Add a media dropdown : wallpaper, music, sound and video button
const createMenu = (mainWindow, secondWindow, origin) => {
  serverOrigin = origin;
  const menuTemplate = [
    {
      label: "New File",
      click() {
        dialog
          .showSaveDialog(mainWindow, {
            title: "Create New Clue File",
            defaultPath: path.join(getDataFolderPath(), "newFile.json"),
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
                const relativePath = ensureInDataFolder(newFilePath, getDataFolderPath(), {
                  overwrite: true,
                });
                fileManager.updateConfig("lastOpenedFile", relativePath);

                mainWindow.setTitle(
                  `Screen Human - ${activeRoom().name} - ${path.parse(relativePath).name}`
                );

                displayHub.toControl("load-file-after-reload", relativePath, activeRoom());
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
              `Screen Human - ${activeRoom().name} - ${path.parse(relativePath).name}`
            );

            displayHub.toControl("load-file-after-reload", relativePath, activeRoom());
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
        // Only the local control panel holds unsaved clue edits worth saving
        // from this menu; a remote operator saves from their own page.
        displayHub.toLocalControl("save-clues-request", null, activeRoom());
        // Reset label back to "Save" after 1 second
      },
    },
    // Copy, paste and friends. Replacing Electron's default menu with this
    // template dropped its Edit menu, and on macOS that is what makes Cmd+C,
    // Cmd+V, Cmd+X, Cmd+A and Cmd+Z work in a text field at all - without it
    // they did nothing anywhere in the app, so a room description could not be
    // pasted in. The roles are Electron's own, so each does the platform's
    // native thing and shows its usual shortcut.
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "pasteAndMatchStyle" },
        { role: "delete" },
        { type: "separator" },
        { role: "selectAll" },
      ],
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
                roomRegistry.getActiveRoom()
              );

              console.log("Wallpaper updated to:", relativePath);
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
              // Room audio plays from the DISPLAY client - the machine in the
              // room, wired to the TV/speakers (a Pi, in the venue setup).
              // Control panels get the same event only to update their label.
              displayHub.sendMediaToDisplay("music-selected", relativePath, activeRoom());
              displayHub.sendMediaToControl("music-selected", relativePath, activeRoom());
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
              displayHub.sendMediaToDisplay("sound-selected", relativePath, activeRoom());
              displayHub.sendMediaToControl("sound-selected", relativePath, activeRoom());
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
              // Control panel just updates a file-name label.
              displayHub.sendMediaToControl("video-selected", relativePath, activeRoom());
              // Guest display actually plays the video - needs every client.
              displayHub.sendMediaToDisplay(
                "video-selected",
                relativePath,
                roomRegistry.getActiveRoom()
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
      //
      // That channel is reached with displayHub, NOT webContents.send. This
      // item used the latter and so did nothing at all: Phase 3 removed the
      // preload, which left no ipcRenderer in these pages, and webShim.js
      // installs electronAPI.onFromMain as a WebSocket listener - an IPC send
      // arrives nowhere. toLocalControl because the menu only exists on the
      // server PC, so only that machine's console should open the modal; a
      // remote operator uses the "Cameras..." button in the camera strip.
      label: "Cameras",
      submenu: [
        {
          label: "Camera Settings",
          accelerator: "Ctrl+Shift+C",
          click() {
            displayHub.toLocalControl("open-camera-settings", null, activeRoom());
            mainWindow.focus();
          },
        },
      ],
    },
    {
      // Per-room staff documents: training material and the room reset guide.
      //
      // The screen lives in the control panel's renderer (index.html +
      // control_section/documents.js) so it works over the WS transport too,
      // and these items only ask the renderer to open it.
      //
      // Sent with displayHub.toLocalControl, NOT webContents.send: since Phase
      // 3 removed the preload there is no ipcRenderer in these pages, and
      // electronAPI.onFromMain is a WebSocket listener installed by webShim.js
      // - so an IPC send would reach nothing. toLocalControl because the menu
      // only exists on the server PC, so only that machine's console should
      // pop a modal; a remote operator opens documents from the room bar.
      //
      // The two items send a category so a Game Master lands on the one they
      // came for instead of the tab that happened to be open last.
      label: "Documents",
      submenu: [
        {
          label: "Training Documents",
          accelerator: "Ctrl+Shift+T",
          click() {
            displayHub.toLocalControl("open-documents", { category: "training" }, activeRoom());
            mainWindow.focus();
          },
        },
        {
          label: "Room Reset Guide",
          accelerator: "Ctrl+Shift+R",
          click() {
            displayHub.toLocalControl("open-documents", { category: "reset" }, activeRoom());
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

            const room = activeRoom();
            const translationData = room.loadTranslationFile(relativePath);

            if (translationData) {
              // Record the choice on the room BEFORE broadcasting, so a
              // console that reloads a second later gets the same answer as
              // one that was listening. The language a team is being played
              // in is room state, not something one renderer remembers.
              room.setTranslationFile(relativePath);
              displayHub.toControl("translation-loaded", translationData, room);
              console.log(`[room:${room.id}] Translation set to:`, relativePath);
            }
          },
        },
        {
          label: "Remove translation",
          click() {
            const room = activeRoom();
            room.setTranslationFile(null);
            displayHub.toControl("translation-loaded", null, room);
            console.log(`[room:${room.id}] Translation removed.`);
          },
        },
      ],
    },
    {
      label: "History",
      click() {
        filePath = roomRegistry.getActiveRoom().historyPath;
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
