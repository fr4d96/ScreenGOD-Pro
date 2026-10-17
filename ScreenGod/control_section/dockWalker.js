// The easter egg on the figure walking along the dock (styles/seasonal.css,
// "Dock walker"): click it and it says who was here.
//
// The figure is the dock's ::before - a pseudo-element, which cannot take a
// click of its own, and click-through so it never steals one from a button it
// is passing behind. So the dock listens instead, and checks whether a click
// that landed on no control fell on the figure where it is right now: its
// animated transform says how far along it has walked.
(function () {
  const dock = document.getElementById("console-dock");
  if (!dock) return;

  // Forgiving by a few pixels: it is a moving target.
  const SLOP = 6;

  // The figure's box on screen, or null when there is none (Off, or a theme
  // with no figure).
  function figureRect() {
    const style = getComputedStyle(dock, "::before");
    if (style.content === "none" || style.display === "none") return null;
    const width = parseFloat(style.width) || 0;
    const height = parseFloat(style.height) || 0;
    const bottom = parseFloat(style.bottom) || 0;
    const shift = style.transform && style.transform !== "none" ? new DOMMatrix(style.transform).m41 : 0;
    // Positioned against the dock's padding box: inside its borders.
    const box = dock.getBoundingClientRect();
    const dockStyle = getComputedStyle(dock);
    const left = box.left + (parseFloat(dockStyle.borderLeftWidth) || 0) + shift;
    const floor = box.bottom - (parseFloat(dockStyle.borderBottomWidth) || 0) - bottom;
    return { left, right: left + width, top: floor - height, bottom: floor };
  }

  function showEasterEgg() {
    if (document.querySelector(".dock-walker-egg")) return;
    const dlg = document.createElement("dialog");
    dlg.className = "dock-walker-egg";
    const message = document.createElement("p");
    message.className = "dock-walker-egg-text";
    message.textContent = "BOO! FRED WAS HERE";
    const ok = document.createElement("button");
    ok.type = "button";
    ok.className = "camera-btn";
    ok.textContent = "OK";
    // The content sits in its own box, so a click on the dialog element
    // itself can only be the backdrop around it.
    const inner = document.createElement("div");
    inner.className = "dock-walker-egg-inner";
    inner.append(message, ok);
    dlg.append(inner);
    document.body.appendChild(dlg);

    const close = () => {
      dlg.close();
      dlg.remove();
    };
    ok.onclick = close;
    dlg.oncancel = close; // Esc
    // A click on the backdrop lands on the dialog itself.
    dlg.addEventListener("click", (event) => {
      if (event.target === dlg) close();
    });
    dlg.showModal();
    ok.focus();
  }

  dock.addEventListener("click", (event) => {
    if (event.target.closest("button, a, select, input, label, [role='button']")) return;
    const rect = figureRect();
    if (!rect) return;
    const { clientX: x, clientY: y } = event;
    if (x < rect.left - SLOP || x > rect.right + SLOP) return;
    if (y < rect.top - SLOP || y > rect.bottom + SLOP) return;
    showEasterEgg();
  });
})();
