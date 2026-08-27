// Shows a "back to Rooms" bar on the control page, plus which room this page
// is driving. Deliberately inert inside Electron: there the page is loaded
// from disk (file://), so "/rooms.html" would not resolve, and the native
// menu bar already provides navigation.
(function () {
  if (location.protocol !== "http:" && location.protocol !== "https:") return;

  const bar = document.getElementById("room-bar");
  if (!bar) return;

  bar.classList.remove("hidden");

  const roomId = new URLSearchParams(location.search).get("room");
  const label = document.getElementById("room-bar-name");

  // Ask the server for the room's display name; fall back to the raw id.
  if (label) {
    label.textContent = roomId || "active room";

    if (window.electronAPI && typeof window.electronAPI.listRooms === "function") {
      window.electronAPI
        .listRooms()
        .then(({ rooms, activeRoomId }) => {
          const match = rooms.find((r) => r.id === (roomId || activeRoomId));
          if (match) label.textContent = match.name;
        })
        .catch(() => {
          /* keep the id - the bar is navigation, not critical state */
        });
    }
  }
})();
