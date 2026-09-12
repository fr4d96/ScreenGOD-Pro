// Hiding and showing the bottom dock.
//
// The dock carries the room name and every route out of this console, pinned
// to the top of the viewport so a short screen cannot clip it (see the note in
// styles/console-layout.css for why that was necessary). This adds the ability
// to put it away.
//
// Two things about the way it hides:
//
//   1. It SLIDES UP, and leaves a handle. A control whose only "off" state is
//      invisible is one an operator cannot turn back on, and the console is
//      used on touchscreens where there is no hover to reveal anything.
//
//   2. The strip it occupies stays reserved while it is down. Reclaiming it
//      would reflow the whole console - clue boxes moving under a finger -
//      every time someone peeked, which is a worse trade than a blank strip.
//
// The state is deliberately NOT persisted, for the same reason the camera wall
// never was: a Game Master who inherits a console mid-shift should not have to
// discover that the way back to Rooms was hidden by whoever had it last.

(function setupConsoleDock() {
  const dock = document.getElementById("console-dock");
  const hideButton = document.getElementById("console-dock-hide");
  const showButton = document.getElementById("console-dock-show");

  // All three ship in index.html; if the markup is ever pared back, do nothing
  // rather than throwing during page setup.
  if (!dock || !hideButton || !showButton) return;

  function setHidden(hidden) {
    dock.classList.toggle("is-hidden", hidden);
    showButton.hidden = !hidden;

    // Both controls describe the same bar, so both carry its state.
    hideButton.setAttribute("aria-expanded", String(!hidden));
    showButton.setAttribute("aria-expanded", String(!hidden));

    // Move focus to whichever control is now on screen, so a keyboard operator
    // is not left focused on something that just slid off the top.
    if (hidden) {
      showButton.focus();
    } else {
      hideButton.focus();
    }
  }

  hideButton.addEventListener("click", () => setHidden(true));
  showButton.addEventListener("click", () => setHidden(false));

  // Read-only introspection, in the same spirit as cameras.js's hasReader:
  // lets a smoke test assert the state without poking at classes.
  window.consoleDockHidden = () => dock.classList.contains("is-hidden");
})();
