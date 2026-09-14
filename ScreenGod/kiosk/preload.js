// The bridge between the kiosk's own two pages (setup, offline) and main.js.
//
// Exposed ONLY on the kiosk's bundled file:// pages. Every page from the
// ScreenGOD server is http(s), so it gets nothing - main.js also checks the
// sender of every call, as a second lock on the same door.

"use strict";

const { contextBridge, ipcRenderer } = require("electron");

if (location.protocol === "file:") {
  contextBridge.exposeInMainWorld("kiosk", {
    getConfig: () => ipcRenderer.invoke("kiosk:get-config"),
    testServer: (address) => ipcRenderer.invoke("kiosk:test-server", address),
    save: (form) => ipcRenderer.invoke("kiosk:save", form),
    listRooms: (address) => ipcRenderer.invoke("kiosk:list-rooms", address),
    openRoom: (form, roomId) => ipcRenderer.invoke("kiosk:open-room", form, roomId),
    signIn: (form) => ipcRenderer.invoke("kiosk:sign-in", form),
    guestScreenHere: () => ipcRenderer.invoke("kiosk:guest-screen-here"),
    noGuestScreen: () => ipcRenderer.invoke("kiosk:no-guest-screen"),
    resetScreens: () => ipcRenderer.invoke("kiosk:reset-screens"),
    showLog: () => ipcRenderer.invoke("kiosk:show-log"),
    retry: () => ipcRenderer.invoke("kiosk:retry"),
    closeSetup: () => ipcRenderer.invoke("kiosk:close-setup"),
  });
}
