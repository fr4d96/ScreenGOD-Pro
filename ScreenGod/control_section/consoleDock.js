// Hiding and showing the top dock.
//
// The dock carries the room name and every route out of this console, pinned
// to the top of the viewport so a short screen cannot clip it (see the note in
// styles/console-layout.css for why that was necessary). This adds the ability
// to put it away.
//
// Two things about the way it hides:
//
//   1. One FLOATING button does both jobs. It sits in the same corner whether
//      the bar is up or down, so the way back is exactly where the way out
//      was - and it is always rendered, because the console is used on
//      touchscreens where there is no hover to reveal anything.
//
//   2. Hiding GIVES BACK the strip. It used to stay reserved so nothing
//      reflowed while someone peeked, but the point of hiding the bar on an
//      iPad is the extra height, so body.dock-hidden drops the padding.
//
// The state is deliberately NOT persisted, for the same reason the camera wall
// never was: a Game Master who inherits a console mid-shift should not have to
// discover that the way back to Rooms was hidden by whoever had it last.

(function setupConsoleDock() {
  const dock = document.getElementById("console-dock");
  const toggle = document.getElementById("console-dock-toggle");

  // Both ship in index.html; if the markup is ever pared back, do nothing
  // rather than throwing during page setup.
  if (!dock || !toggle) return;

  function setHidden(hidden) {
    dock.classList.toggle("is-hidden", hidden);
    document.body.classList.toggle("dock-hidden", hidden);

    toggle.setAttribute("aria-expanded", String(!hidden));
    toggle.title = hidden ? "Show the room bar" : "Hide the room bar";
    // The arrow points the way the bar will go.
    toggle.innerHTML = hidden ? "&#9660;" : "&#9650;";
  }

  toggle.addEventListener("click", () =>
    setHidden(!dock.classList.contains("is-hidden")),
  );

  // Read-only introspection, in the same spirit as cameras.js's hasReader:
  // lets a smoke test assert the state without poking at classes.
  window.consoleDockHidden = () => dock.classList.contains("is-hidden");
})();
