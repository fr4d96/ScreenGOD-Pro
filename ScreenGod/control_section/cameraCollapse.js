// Collapsing the camera panel.
//
// The wall is shown by default. "Hide" in the control strip's header row
// collapses the whole left panel and gives its width to the console; a thin
// rail on the far left is then the only way back, which is why the rail lives
// outside .camera-panel - it has to survive the panel being hidden.
//
// The state is deliberately NOT persisted: every launch starts with the wall
// visible, because a Game Master who inherits a console mid-shift should never
// have to discover that the cameras are hidden. Change that here if the
// operator asks for it.
//
// Collapsing does not stop the streams - see the note in
// styles/console-layout.css for why, and what to change if that ever matters.

(function setupCameraCollapse() {
  const appSection = document.querySelector(".app-section");
  const panel = document.getElementById("camera-monitor-view");
  const collapseButton = document.getElementById("camera-collapse");
  const rail = document.getElementById("camera-rail");

  // Every one of these ships in index.html; if the markup is ever pared back,
  // do nothing rather than throwing during page setup.
  if (!appSection || !panel || !collapseButton || !rail) {
    return;
  }

  function setCollapsed(collapsed) {
    appSection.classList.toggle("cameras-collapsed", collapsed);
    rail.classList.toggle("hidden", !collapsed);

    // Both controls describe the same panel, so both carry its state.
    collapseButton.setAttribute("aria-expanded", String(!collapsed));
    rail.setAttribute("aria-expanded", String(!collapsed));

    // Give focus to whichever control is now on screen, so a keyboard operator
    // is not left focused on a button that just disappeared.
    if (collapsed) {
      rail.focus();
    } else {
      collapseButton.focus();
    }
  }

  function isCollapsed() {
    return appSection.classList.contains("cameras-collapsed");
  }

  collapseButton.addEventListener("click", () => setCollapsed(true));
  rail.addEventListener("click", () => setCollapsed(false));

  // Read-only introspection, in the same spirit as cameras.js's hasReader:
  // lets a smoke test assert the collapsed state without poking at classes.
  window.cameraPanelCollapsed = isCollapsed;
})();
