// Puts this room's name in the camera box's title, and hides the "Rooms" link
// when it would not work.
//
// PLAN.md Phase 3: every client loads over HTTP, including Electron's own
// windows, so which room a window is driving is no longer implicit - it has to
// be on screen. It used to be on screen in a floating bar over the bottom-right
// corner of the console; it is now the title of the camera steering box, next
// to the three buttons that were the rest of that bar.
//
// The NAME is filled in unconditionally: naming the room is not navigation, and
// a page opened from disk still needs to say which room it is. Only the link is
// protocol-gated, because /rooms.html does not resolve from file://.
(function () {
  const roomId = new URLSearchParams(location.search).get("room");

  const roomsLink = document.getElementById("rooms-link");
  if (roomsLink && location.protocol !== "http:" && location.protocol !== "https:") {
    roomsLink.classList.add("hidden");
  }

  const label = document.getElementById("console-dock-room");
  if (!label) return;

  // Ask the server for the room's display name; fall back to the raw id.
  label.textContent = roomId || "Active room";

  // The venue's logo in the dock is replaced by THIS room's poster once the
  // server says there is one. It starts as the Escape Quest logo in the markup
  // and is only swapped on a successful lookup, so a room with no poster - or
  // a console that cannot reach the server - keeps a mark rather than a gap.
  const logo = document.querySelector("#console-dock .brand-logo");

  if (window.electronAPI && typeof window.electronAPI.listRooms === "function") {
    window.electronAPI
      .listRooms()
      .then(({ rooms, activeRoomId }) => {
        const match = rooms.find((r) => r.id === (roomId || activeRoomId));
        if (!match) return;
        label.textContent = match.name;
        if (logo && match.posterUrl) {
          logo.src = match.posterUrl;
          logo.alt = match.name;
          logo.classList.add("brand-logo--poster");
        }
      })
      .catch(() => {
        /* keep the id - this is a label, not critical state */
      });
  }
})();
