// The control panel's "virtual screen": a live, scaled-down copy of this
// room's guest display.
//
// This used to be a screen capture (`getDisplayMedia` routed to the second
// monitor). That could only ever film a monitor physically attached to the
// machine running the control page, so it broke the moment control moved off
// that machine: a browser control page was refused outright (no user gesture),
// and a remote operator would have been filming their own desktop. Once room
// displays are LAN clients there is no local monitor to film at all.
//
// Instead we embed the real display page. It is a state-driven page, so a
// second copy receiving the same events renders identical output - exact, with
// no permissions, no video stream, and no dependency on where the operator is.

const LOGICAL_WIDTH = 1920;
const LOGICAL_HEIGHT = 1080;

document.addEventListener("DOMContentLoaded", async () => {
  const wrap = document.getElementById("preview-frame");
  const iframe = document.getElementById("display-preview");
  if (!wrap || !iframe) return;

  // Inside Electron this page is loaded from disk (file://), so a relative
  // URL would not reach the local server - ask the main process for its origin.
  let origin = location.origin;
  if (location.protocol === "file:") {
    try {
      origin = await window.electronAPI.getServerOrigin();
    } catch (err) {
      console.error("Could not resolve the local server origin:", err);
      return;
    }
  }

  // `preview=1` makes the embedded page connect as a preview client: it
  // receives everything a display does, stays silent, and is not counted as a
  // real display on the admin page.
  const params = new URLSearchParams({ preview: "1" });
  const roomId = new URLSearchParams(location.search).get("room");
  if (roomId) params.set("room", roomId);

  iframe.src = `${origin}/secondWindow.html?${params.toString()}`;

  // Scale the fixed-size display page to fit whatever box the layout gives us,
  // preserving aspect ratio and centring the result.
  function fit() {
    const scale = Math.min(
      wrap.clientWidth / LOGICAL_WIDTH,
      wrap.clientHeight / LOGICAL_HEIGHT
    );

    iframe.style.transform = `scale(${scale})`;
    iframe.style.left = `${(wrap.clientWidth - LOGICAL_WIDTH * scale) / 2}px`;
    iframe.style.top = `${(wrap.clientHeight - LOGICAL_HEIGHT * scale) / 2}px`;
  }

  fit();
  new ResizeObserver(fit).observe(wrap);
});
