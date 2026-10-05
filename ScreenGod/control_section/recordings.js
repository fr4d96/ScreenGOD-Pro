// The Recordings window: what this room's cameras have recorded on the server
// PC, newest first, played in the console itself.
//
// Playback is a <video> inside this window. It is NOT sent to the players'
// display and does not touch the Media section's video output - nothing here
// talks to the display hub.
//
// The list comes from window.cameraAPI.listRecordings() (server: the
// camera-recordings-list channel, room-locked). A file is requested by NAME
// through window.cameraAPI.recordingUrl(); the server checks the name against a
// strict pattern and the room's recordings folder, so nothing here can reach
// another path. Names and labels are written with textContent only.

(function () {
  "use strict";

  const openBtn = document.getElementById("recordings-open");
  const overlay = document.getElementById("recordings-overlay");
  if (!openBtn || !overlay) return;

  const list = document.getElementById("recordings-list");
  const empty = document.getElementById("recordings-empty");
  const closeBtn = document.getElementById("recordings-close");
  const refreshBtn = document.getElementById("recordings-refresh");
  const playerOverlay = document.getElementById("recordings-player-overlay");
  const playerTitle = document.getElementById("recordings-player-title");
  const playerClose = document.getElementById("recordings-player-close");
  const playerNote = document.getElementById("recordings-player-note");
  const video = document.getElementById("recordings-video");

  let loadToken = 0;

  function formatSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function formatWhen(ms) {
    const d = new Date(ms);
    return d.toLocaleString([], { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
  }

  function showMessage(text) {
    empty.textContent = text || "";
    empty.classList.toggle("hidden", !text);
  }

  function render(recordings) {
    list.textContent = "";
    showMessage(recordings.length ? "" : "Nothing has been recorded in this room yet.");

    recordings.forEach((recording) => {
      const item = document.createElement("li");
      item.className = "recordings-item";
      const row = document.createElement("button");
      row.type = "button";
      row.className = "recordings-row";

      const camera = document.createElement("span");
      camera.className = "recordings-camera";
      camera.textContent = recording.cameraName;

      const when = document.createElement("span");
      when.className = "recordings-when";
      when.textContent = formatWhen(recording.startedAt);

      const size = document.createElement("span");
      size.className = "recordings-size";
      size.textContent = formatSize(recording.size);

      row.append(camera);
      if (recording.recording) {
        const live = document.createElement("span");
        live.className = "recordings-live";
        live.textContent = "Recording";
        row.append(live);
      }
      row.append(when, size);
      row.addEventListener("click", () => play(recording));

      // A sibling of the row, not inside it: a button in a button is invalid,
      // and a click here must not also open the player.
      const del = document.createElement("button");
      del.type = "button";
      del.className = "recordings-delete";
      del.textContent = "Delete";
      del.title = recording.recording ? "Stop this recording before deleting it" : "Delete this recording";
      del.disabled = !!recording.recording;
      del.addEventListener("click", (event) => {
        event.stopPropagation();
        remove(recording);
      });
      item.append(row, del);
      list.append(item);
    });
  }

  async function load() {
    const token = ++loadToken;
    if (!window.cameraAPI || typeof window.cameraAPI.listRecordings !== "function") {
      showMessage("Recordings are not available in this build.");
      return;
    }
    showMessage("Loading");
    let result;
    try {
      result = await window.cameraAPI.listRecordings();
    } catch (error) {
      result = { ok: false, error: "Could not reach the server." };
    }
    if (token !== loadToken) return;
    if (!result || !result.ok) {
      list.textContent = "";
      showMessage((result && result.error) || "Could not list the recordings.");
      return;
    }
    render(result.recordings || []);
  }

  async function play(recording) {
    playerTitle.dataset.file = recording.file;
    playerTitle.textContent = `${recording.cameraName} - ${formatWhen(recording.startedAt)}`;
    playerNote.textContent = recording.recording
      ? "This recording is still being made. Close and reopen it to see more."
      : "";
    playerNote.classList.toggle("hidden", !recording.recording);
    playerOverlay.classList.remove("hidden");
    try {
      video.src = await window.cameraAPI.recordingUrl(recording.file);
      const started = video.play();
      if (started && typeof started.catch === "function") started.catch(() => {});
    } catch (error) {
      playerNote.textContent = "Could not open this recording.";
      playerNote.classList.remove("hidden");
    }
  }

  // The app's own confirmation (native confirm() is suppressed in the console's
  // embedded contexts). Resolves true only on Delete.
  function confirmDelete(recording) {
    return new Promise((resolve) => {
      const dlg = document.createElement("dialog");
      dlg.className = "recordings-confirm";

      const text = document.createElement("p");
      text.textContent =
        `Delete the ${recording.cameraName} recording from ` +
        `${new Date(recording.startedAt).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}? ` +
        "This can't be undone.";

      const buttons = document.createElement("div");
      buttons.className = "recordings-confirm-buttons";
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.className = "camera-btn is-small";
      cancel.textContent = "Cancel";
      const ok = document.createElement("button");
      ok.type = "button";
      ok.className = "recordings-delete";
      ok.textContent = "Delete";
      buttons.append(cancel, ok);
      dlg.append(text, buttons);
      document.body.append(dlg);

      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        dlg.close();
        dlg.remove();
        resolve(value);
      };
      ok.addEventListener("click", () => finish(true));
      cancel.addEventListener("click", () => finish(false));
      dlg.addEventListener("cancel", (event) => {
        event.preventDefault();
        finish(false);
      });
      dlg.showModal();
      cancel.focus();
    });
  }

  async function remove(recording) {
    if (!window.cameraAPI || typeof window.cameraAPI.deleteRecording !== "function") return;
    if (!(await confirmDelete(recording))) return;
    // The player may be showing this very file; release it first.
    if (!playerOverlay.classList.contains("hidden") && playerTitle.dataset.file === recording.file) closePlayer();

    let result;
    try {
      result = await window.cameraAPI.deleteRecording(recording.file);
    } catch (error) {
      result = { ok: false, error: "Could not reach the server." };
    }
    await load();
    if (!result || !result.ok) showMessage((result && result.error) || "Could not delete the recording.");
  }

  function closePlayer() {
    video.pause();
    video.removeAttribute("src");
    video.load();
    playerOverlay.classList.add("hidden");
    delete playerTitle.dataset.file;
  }

  function open() {
    overlay.classList.remove("hidden");
    load();
  }

  function close() {
    closePlayer();
    overlay.classList.add("hidden");
  }

  openBtn.addEventListener("click", open);
  closeBtn.addEventListener("click", close);
  refreshBtn.addEventListener("click", load);
  playerClose.addEventListener("click", closePlayer);
  overlay.addEventListener("click", (event) => {
    if (event.target === overlay) close();
  });
  playerOverlay.addEventListener("click", (event) => {
    if (event.target === playerOverlay) closePlayer();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (!playerOverlay.classList.contains("hidden")) closePlayer();
    else if (!overlay.classList.contains("hidden")) close();
  });
})();
