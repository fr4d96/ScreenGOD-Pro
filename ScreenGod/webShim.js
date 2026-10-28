// Loaded as the FIRST <script> in index.html and secondWindow.html.
//
// Defines window.mediaUrl(), then builds window.clueAPI / window.electronAPI /
// window.mediaAPI on top of a WebSocket to server/localServer.js, so every
// other renderer script (clues.js, media.js, timer.js, secondWindow.js,
// popup.js) works unchanged.
//
// PLAN.md Phase 3: this is now the ONLY transport. preload.js is gone and
// Electron's own windows load these pages over HTTP like any other client, so
// the API objects below are what every renderer gets, everywhere.
//
// See PLAN.md for the WS envelope shape and channel inventory.

// Builds a URL for a room-folder-relative path. `dataFolderBase` is whatever
// getDataFolderPath() resolved to - now always "/media/<roomId>". The file://
// branch is a leftover from the Electron-IPC era and no longer reachable.
// Each path SEGMENT is percent-encoded, mirroring server/mediaUrl.js. A clue
// image named "clue #3.png" otherwise produced a URL the browser cut at the
// "#" - the part after it is a fragment and never leaves the browser - so the
// image silently 404'd. `dataFolderBase` arrives already encoded from the
// server, so only the relative path is encoded here.
// Register the service worker that makes the console installable on a tablet.
//
// Guarded on isSecureContext because service workers are refused outside one,
// and over a tailnet the console is plain http://100.x - so this is a no-op
// there and the registration error never reaches the console log. Chrome and
// Android need this worker AND https before they will offer "Install";
// iPadOS does not use it at all - "Add to Home Screen" plus the
// apple-mobile-web-app-* meta tags is enough, and works over http today.
//
// To get the install prompt on Android/Chrome, serve the console over the
// tailnet's own HTTPS name rather than its IP (Tailscale issues a real
// certificate for it) - see PLAN.md.
if ("serviceWorker" in navigator && window.isSecureContext) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch((err) => {
      console.warn("Service worker registration failed:", err.message);
    });
  });
}

window.mediaUrl = function (dataFolderBase, relativePath) {
  if (!relativePath) return "";
  const encodedRel = String(relativePath)
    .replace(/\\/g, "/")
    .split("/")
    .filter(Boolean)
    .map(encodeURIComponent)
    .join("/");
  if (dataFolderBase && String(dataFolderBase).startsWith("/")) {
    return `${dataFolderBase}/${encodedRel}`;
  }
  return `file://${String(dataFolderBase).replace(/\\/g, "/")}/${encodedRel}`;
};

(function () {
  if (window.clueAPI) {
    // Nothing should define these before us now that preload.js is retired.
    // Kept as a cheap guard against double-loading this script.
    return;
  }

  // A display page embedded as the control panel's preview connects as
  // "preview": it receives everything a display does, but is not counted as a
  // real display and never plays audio (control_section/virtualscreen.js).
  const isPreview = new URLSearchParams(location.search).get("preview") === "1";
  const role = location.pathname.endsWith("secondWindow.html")
    ? (isPreview ? "preview" : "display")
    : "control";

  // PLAN.md Phase 2: a page declares which room it belongs to via ?room=<id>
  // (e.g. secondWindow.html?room=heist for a LAN display PC). Omitting it
  // falls back to the server's active room, which keeps Phase 1 URLs working.
  const roomId = new URLSearchParams(location.search).get("room");
  const roomParam = roomId ? `&room=${encodeURIComponent(roomId)}` : "";

  // The Electron windows load with local=1: they run on the server PC, which is
  // the machine wired to the venue's speakers.
  const isLocalClient = new URLSearchParams(location.search).get("local") === "1";
  const localParam = isLocalClient ? "&local=1" : "";

  window.currentRoomId = roomId || null;

  // wss:// on an https:// page. A page served over HTTPS may not open a plain
  // ws:// socket at all - the browser blocks it as mixed content, so the page
  // would load and then never receive a single update.
  const socketUrl =
    `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}` +
    `/ws?role=${role}${roomParam}${localParam}`;

  const ws = new WebSocket(socketUrl);

  let nextId = 0;
  const pending = new Map();
  const listeners = new Map(); // channel -> Set<callback>

  // Events that arrived before anyone listened for them.
  //
  // The server hands a newcomer the room's state the instant its socket
  // opens - clock, clue board, audio state - and that burst lands while the
  // page's other scripts are still loading (the whole chain takes ~10ms on
  // localhost, and the socket is opened by the first of them). A listener
  // registered by a later script had already missed its event: the music
  // button showed "play" over a room that was playing. Held per channel until
  // the first listener for it arrives, then replayed to it in order. Cleared
  // at window load, by which point every script has registered whatever it
  // is going to - a channel this page never listens for must not pile up.
  const early = new Map(); // channel -> data[]
  window.addEventListener("load", () => early.clear());

  const ready = new Promise((resolve) => ws.addEventListener("open", resolve));

  // The Start confirmation: acks for `send()`-shaped events that asked for
  // one, keyed the same way `pending` keys invoke replies. Separate map
  // because an ack is a different message type ("event-ack") from an
  // invoke's ("invoke-reply") and must never be confused for one - see
  // sendWithAck() below.
  const pendingAcks = new Map(); // id -> (msg) => void

  // --- connection heartbeat --------------------------------------------------
  //
  // The weak-connection heartbeat. The server (server/localServer.js) sends a plain
  // {type:"heartbeat"} message to every connected client every 5s - browser JS
  // cannot see WebSocket ping/pong frames, so aliveness has to be an ordinary
  // message a client's own code can see. ANY message counts as proof of life,
  // not just a heartbeat one: a socket that is busy relaying real events all
  // game is exactly as alive as one sitting idle between them.
  //
  // This is what catches a Start that is not merely slow but never going to
  // arrive at all - a GM on an iPad over weak wifi taps Start and, with no
  // heartbeat, gets no signal anything is wrong until the button itself
  // silently does nothing.
  const HEARTBEAT_WARN_MS = 12000;
  const HEARTBEAT_CLOSE_MS = 30000;
  let lastMessageAt = Date.now();

  function setWeakConnectionWarning(visible) {
    // Never on a guest display, matching showDisconnected()'s own rule: the
    // operator has to know the panel is stale, players never see the plumbing.
    if (role === "display") return;
    const el = document.getElementById("weak-connection-notice");
    if (!el) return; // a page with no Start button has nowhere to show this
    el.classList.toggle("hidden", !visible);
  }

  const heartbeatWatchdog = window.setInterval(() => {
    const silentFor = Date.now() - lastMessageAt;
    if (silentFor >= HEARTBEAT_CLOSE_MS) {
      // The existing reconnect path (beginReconnect, via the "close" listener
      // below) takes over from here - this only decides WHEN a silent socket
      // stops being given the benefit of the doubt.
      setWeakConnectionWarning(false);
      try { ws.close(); } catch {}
      return;
    }
    setWeakConnectionWarning(silentFor >= HEARTBEAT_WARN_MS);
  }, 2000);

  ws.addEventListener("message", (event) => {
    lastMessageAt = Date.now();
    // A message of ANY kind is proof of life, so this runs before the
    // heartbeat's own warning can be cleared below.
    setWeakConnectionWarning(false);

    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch (err) {
      console.error("[webShim] Malformed message from server:", err);
      return;
    }

    if (msg.type === "invoke-reply") {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(new Error(msg.error || "Unknown error"));
    } else if (msg.type === "event") {
      const set = listeners.get(msg.channel);
      if (set) set.forEach((cb) => cb(msg.data));
      else if (document.readyState !== "complete") {
        if (!early.has(msg.channel)) early.set(msg.channel, []);
        early.get(msg.channel).push(msg.data);
      }
    } else if (msg.type === "event-ack") {
      const entry = pendingAcks.get(msg.id);
      if (!entry) return; // timed out already, or acks a channel nobody awaited
      pendingAcks.delete(msg.id);
      entry(msg);
    }
    // "heartbeat", and anything else this build of the page does not
    // recognise, is deliberately not an else-branch error: updating
    // lastMessageAt above is its entire job, and a future message type must
    // not have to be taught to this router just to avoid a warning.
  });

  ws.addEventListener("close", (event) => {
    // Nothing left for the watchdog to watch - beginReconnect()/probe() below
    // reload the page on success, which wipes this interval along with
    // everything else; on 4401 this socket is done for good either way.
    window.clearInterval(heartbeatWatchdog);
    setWeakConnectionWarning(false);

    // 4401 is the server saying "authenticate first" (PLAN.md Phase 4). Send
    // the operator to the login page rather than leaving a dead page that
    // silently ignores every click.
    if (event.code === 4401) {
      const next = encodeURIComponent(location.pathname + location.search);
      location.replace(`/login.html?next=${next}`);
      return;
    }

    console.warn("[webShim] WebSocket connection closed.");
    beginReconnect();
  });

  // --- reconnection --------------------------------------------------------
  //
  // A dropped socket used to leave the page permanently dead: it kept showing
  // whatever it last received, and every click did nothing, until somebody
  // noticed and pressed refresh. On an unattended room PC nobody notices.
  //
  // The page RELOADS rather than resuming on the reconnected socket. The
  // server hands a fresh client the room's live clock and clue state on
  // connect, but a page also loads clue lists and media config once at startup,
  // and those can have changed while it was away. Reloading is the only way to
  // be certain everything on screen is current, and it costs a fraction of a
  // second.
  let reconnectAttempt = 0;
  let reconnecting = false;

  function beginReconnect() {
    if (reconnecting) return;
    reconnecting = true;
    showDisconnected();
    scheduleProbe();
  }

  function scheduleProbe() {
    // Back off quickly at first - most outages are a switch blip or a server
    // restart and are over in seconds - then settle at 10s so a long outage
    // does not hammer the network.
    const delay = Math.min(10000, 500 * Math.pow(2, reconnectAttempt));
    reconnectAttempt += 1;
    window.setTimeout(probe, delay);
  }

  function probe() {
    // A real WebSocket, not a fetch: the socket is what actually has to work,
    // and the server may serve HTTP while refusing upgrades.
    let socket;
    try {
      socket = new WebSocket(socketUrl);
    } catch {
      return scheduleProbe();
    }

    const giveUp = window.setTimeout(() => {
      try { socket.close(); } catch {}
      scheduleProbe();
    }, 4000);

    socket.addEventListener("open", () => {
      window.clearTimeout(giveUp);
      try { socket.close(); } catch {}
      // Back, and with certainly-current state.
      location.reload();
    });

    socket.addEventListener("error", () => {
      window.clearTimeout(giveUp);
    });

    socket.addEventListener("close", (event) => {
      window.clearTimeout(giveUp);
      // The server is up but wants credentials - reloading would bounce us to
      // the login page, which is the right destination anyway.
      if (event.code === 4401) return location.reload();
      scheduleProbe();
    });
  }

  // The operator has to know the panel is stale rather than the game being
  // quiet. Deliberately NOT shown on a guest display: players must never see
  // our plumbing, and that screen recovers on its own.
  function showDisconnected() {
    if (role === "display") return;

    let banner = document.getElementById("webshim-disconnected");
    if (!banner) {
      banner = document.createElement("div");
      banner.id = "webshim-disconnected";
      banner.style.cssText =
        "position:fixed;top:0;left:0;right:0;z-index:2147483647;" +
        "padding:8px 14px;text-align:center;" +
        "background:#7a3b34;color:#ffe6e1;" +
        "font:13px Arial,Helvetica,sans-serif;letter-spacing:.02em;";
      banner.textContent =
        "Connection to ScreenGod lost - this page is not live. Reconnecting...";
      document.body.appendChild(banner);
    }
    banner.style.display = "block";
  }

  function rawInvoke(channel, ...args) {
    return ready.then(
      () =>
        new Promise((resolve, reject) => {
          const id = `c${nextId++}`;
          pending.set(id, { resolve, reject });
          ws.send(JSON.stringify({ type: "invoke", id, channel, args }));
        })
    );
  }

  // These must never trigger the retry below, or a wrong password would prompt
  // for a password forever.
  const ADMIN_SELF_CHANNELS = new Set(["admin-unlock", "admin-lock", "admin-status"]);

  // Every call from a console page goes through here, so ONE place turns a
  // server-side "needs admin" refusal into a password prompt and a single
  // retry.
  //
  // This is what makes an action like "set the room's intro video" GATED
  // without being QUEUED: the operator is asked for the admin password, and if
  // they have it the change happens immediately. Actions worth a second pair of
  // eyes - authoring a clue board, deleting things - are proposals instead and
  // never reach this path. See ADMIN_ONLY_CHANNELS in server/localServer.js.
  async function invoke(channel, ...args) {
    const result = await rawInvoke(channel, ...args);
    if (!result || !result.needsAdmin || ADMIN_SELF_CHANNELS.has(channel)) return result;

    // Why the elevation did not happen is reported back, because "you
    // cancelled" and "that password was wrong" deserve different words and
    // only the caller knows what the action was. Without this the caller's own
    // failure message simply replaced whatever was shown here.
    const password = await askForPassword();
    if (!password) return { ...result, adminPrompt: "cancelled" };

    const unlocked = await rawInvoke("admin-unlock", password);
    if (!unlocked.success) return { ...result, adminPrompt: "wrong-password" };

    return rawInvoke(channel, ...args);
  }

  function send(channel, data) {
    ready.then(() => ws.send(JSON.stringify({ type: "event", channel, data })));
  }

  // The Start confirmation: `send()` with a reply, for the one event that
  // must not be allowed to vanish silently - the Start button.
  //
  // Deliberately NOT built on `ready` (which resolves once, on the FIRST open,
  // and stays resolved forever after - see its own comment above): the whole
  // point here is to notice a socket that is not open RIGHT NOW, which `ready`
  // can no longer tell us once the page has been open a while. `ws.readyState`
  // is checked at the moment of the call instead.
  //
  // Resolves, never rejects - `{reached:false}` covers "never sent" (not
  // open) and "sent but nothing came back in time" alike, and the caller does
  // not need to tell those apart to know what to say to the GM. A later ack
  // for a call this already timed out on is harmless: its id has already been
  // dropped from `pendingAcks`, so the ack is looked up, found missing, and
  // ignored - it can no longer resolve anything or double a message.
  function sendWithAck(channel, data, timeoutMs) {
    return new Promise((resolve) => {
      if (ws.readyState !== WebSocket.OPEN) {
        resolve({ reached: false });
        return;
      }

      const id = `e${nextId++}`;
      let settled = false;

      const timer = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        pendingAcks.delete(id);
        resolve({ reached: false });
      }, timeoutMs);

      pendingAcks.set(id, (msg) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        resolve({ reached: true, ok: msg.ok, result: msg.result, error: msg.error });
      });

      ws.send(JSON.stringify({ type: "event", id, channel, data }));
    });
  }

  function on(channel, callback) {
    if (!listeners.has(channel)) listeners.set(channel, new Set());
    listeners.get(channel).add(callback);

    const missed = early.get(channel);
    if (missed) {
      early.delete(channel);
      missed.forEach((data) => callback(data));
    }
  }

  // Minimal in-page notice. Deliberately NOT alert(): native dialogs are
  // suppressed in embedded/kiosk contexts, which is exactly where these pages
  // run, and a silently swallowed alert means the operator gets no feedback.
  function showToast(message, kind) {
    let toast = document.getElementById("webshim-toast");
    if (!toast) {
      toast = document.createElement("div");
      toast.id = "webshim-toast";
      toast.style.cssText =
        "position:fixed;left:50%;bottom:24px;transform:translateX(-50%);" +
        "z-index:2147483647;max-width:min(560px,90vw);padding:10px 16px;" +
        "border-radius:6px;font:14px Arial,Helvetica,sans-serif;" +
        "box-shadow:0 2px 12px rgba(0,0,0,.5);white-space:pre-wrap;";
      document.body.appendChild(toast);
    }

    toast.style.background = kind === "error" ? "#5c211a" : "#1e3a2a";
    toast.style.color = kind === "error" ? "#ffb3a8" : "#b7e7c8";
    toast.style.border = `1px solid ${kind === "error" ? "#7a3b34" : "#2f6b48"}`;
    toast.textContent = message;
    toast.style.display = "block";

    clearTimeout(showToast.timer);
    showToast.timer = setTimeout(() => { toast.style.display = "none"; }, 6000);
  }

  window.showRoomToast = showToast;

  // In-page password prompt.
  //
  // Not window.prompt(): native dialogs are suppressed in embedded and kiosk
  // contexts - exactly where these pages run - and a suppressed prompt()
  // returns null, which is indistinguishable from the operator pressing
  // Cancel. The action would silently never happen and nobody would know why.
  //
  // Built here rather than in a page's markup so every console page gets it,
  // including ones added later. Resolves to the password, or null if cancelled.
  //
  // The value is handed to the caller and the field is blanked immediately -
  // this page never holds the admin password beyond the call that uses it.
  function askForPassword() {
    return new Promise((resolve) => {
      const dlg = document.createElement("dialog");
      dlg.style.cssText =
        "border:1px solid #4a4030;background:#221f19;color:#e8e2d4;border-radius:6px;" +
        "padding:16px 18px;max-width:min(420px,92vw);font:14px Arial,Helvetica,sans-serif;";

      const title = document.createElement("div");
      title.textContent = "Admin password";
      title.style.cssText = "font-weight:bold;font-size:16px;margin-bottom:6px;";

      const body = document.createElement("div");
      body.textContent =
        "This changes what the room is, so it needs the admin password. " +
        "It is not saved - you will be asked again later.";
      body.style.cssText = "color:#b9a97e;margin-bottom:12px;line-height:1.4;";

      const field = document.createElement("input");
      field.type = "password";
      field.autocomplete = "new-password";   // no browser offers to remember it
      field.placeholder = "Admin password";
      field.style.cssText =
        "width:100%;padding:8px;border-radius:4px;border:1px solid #444;" +
        "background:#111;color:#fff;box-sizing:border-box;";

      const actions = document.createElement("div");
      actions.style.cssText = "display:flex;gap:8px;justify-content:flex-end;margin-top:12px;";

      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.textContent = "Cancel";
      cancel.style.cssText = "padding:8px 14px;border-radius:4px;background:#444;color:#fff;";

      const ok = document.createElement("button");
      ok.type = "button";
      ok.textContent = "Unlock";
      ok.style.cssText = "padding:8px 14px;border-radius:4px;background:#2d6a4f;color:#fff;";

      actions.append(cancel, ok);
      dlg.append(title, body, field, actions);
      document.body.appendChild(dlg);

      const finish = (value) => {
        field.value = "";
        dlg.close();
        dlg.remove();
        resolve(value);
      };

      ok.onclick = () => finish(field.value.trim() || null);
      cancel.onclick = () => finish(null);
      field.onkeydown = (event) => {
        if (event.key === "Enter") { event.preventDefault(); ok.click(); }
      };
      dlg.oncancel = () => finish(null);   // Esc

      dlg.showModal();
      field.focus();
    });
  }

  // The web transport has no native file dialog, so "Browse Image" opens a
  // browser file picker and uploads the file into the room's folder. The
  // resolved value is a path RELATIVE to the room folder - exactly what
  // Electron's dialog:openImage returns - so popup.js is unchanged.
  async function uploadFile(file, { onExists = "rename", category = null } = {}) {
    const roomId = window.currentRoomId || (await invoke("get-room-id"));
    const query = new URLSearchParams({ name: file.name, onExists });
    // Present only for staff documents, which land in documents/<category>/
    // instead of the room folder proper. See handleUpload in localServer.js.
    if (category) query.set("category", category);

    const response = await fetch(
      `/upload/${encodeURIComponent(roomId)}?${query.toString()}`,
      { method: "POST", body: file }
    );

    const result = await response.json().catch(() => ({
      success: false,
      error: `Upload failed (HTTP ${response.status})`,
    }));

    if (!result.success) throw new Error(result.error || "Upload failed");
    return result;
  }

  function pickAndUploadImage() {
    return new Promise((resolve) => {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = "image/png,image/jpeg,image/gif,image/webp";
      input.style.display = "none";
      document.body.appendChild(input);

      // "change" never fires if the picker is dismissed, so the promise would
      // hang forever; window focus returning with no file selected is the
      // signal that the operator cancelled.
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        input.remove();
        resolve(value);
      };

      input.addEventListener("change", async () => {
        const file = input.files && input.files[0];
        if (!file) return finish(null);

        try {
          showToast(`Uploading ${file.name}...`);
          const result = await uploadFile(file);
          showToast(`Uploaded ${result.fileName}`);
          finish(result.fileName);
        } catch (error) {
          console.error("[webShim] Image upload failed:", error.message);
          showToast(`Could not upload the image: ${error.message}`, "error");
          finish(null);
        }
      });

      window.addEventListener(
        "focus",
        () => setTimeout(() => { if (!input.files || !input.files.length) finish(null); }, 500),
        { once: true }
      );

      input.click();
    });
  }

  // Exposed so other pages (e.g. the control panel) can upload without
  // going through the image picker.
  window.uploadRoomMedia = uploadFile;

  window.clueAPI = {
    // `fileName` is for hints.html, the Rooms page's "Edit hints": it reads and
    // saves one named clue file of the room instead of the assigned one. A
    // save carries it in the payload because an event has a single argument.
    saveClues: (collection, fileName) =>
      send("save-clues", fileName ? { containers: collection, fileName } : collection),
    readClues: (fileName) => invoke("get-clues", fileName || null),
    // A clue file's settings record (theme, media) - hints.html uses the
    // theme so editing the Halloween hints looks like the Halloween console.
    getFileSettings: (roomId, fileName) => invoke("get-clue-file-settings", roomId, fileName),
    onSaveClues: (callback) => on("save-clues-request", callback),
    onClueSaved: (callback) => on("clues-saved", callback),
    // Another console saved the clue file. Carries no clues - see the server's
    // save-clues handler for why it is a notice rather than the new board.
    onCluesChanged: (callback) => on("clues-changed", callback),
    getDataFolderPath: () => invoke("get-data-folder-path"),
    getThumbnailPath: (fullImagePath) => invoke("get-thumbnail-path", fullImagePath),
  };

  // Game history is server-owned room state (server/room.js), so the page
  // reports events and renders what comes back rather than keeping its own
  // list. Three consoles on one room therefore show the same log.
  window.historyAPI = {
    record: (entry) => send("history-record", entry),
    clear: () => send("history-clear"),
    onUpdated: (callback) => on("history-updated", callback),
  };

  window.electronAPI = {
    openImageDialog: () => pickAndUploadImage(),
    sendToMain: (channel, data) => send(channel, data),
    onFromMain: (channel, callback) => on(channel, callback),
    sendToSecondWindow: (channel, data) => send("to-second-window", { channel, data }),
    onFromSecondWindow: (channel, callback) => on(channel, callback),
    onLoadFileAfterReload: (callback) => on("load-file-after-reload", callback),
    saveTimes: (start, end, time) => invoke("save-times", start, end, time),
    onTranslationLoaded: (callback) => on("translation-loaded", callback),

    // The language this room is being played in. `listLanguages` reports what
    // the room folder actually holds; `setLanguage(null)` goes back to the
    // original clues. Both take the room from this socket, so a console only
    // ever changes its own room's language.
    listLanguages: () => invoke("list-languages"),
    setLanguage: (code) => invoke("set-language", null, code),
    // A translation file's TEXT, saved by the room as its `code` translation.
    getLanguage: (code) => invoke("get-language", null, code),
    addLanguage: (code, content, overwrite = false) =>
      invoke("add-language", null, { code, content, overwrite }),
    // Fired for EVERY console on the room, including the one that made the
    // change, so two GMs on one room never disagree about the language.
    onLanguageChanged: (callback) => on("language-changed", callback),
    // The room's seasonal console theme changed (a clue file was assigned).
    onThemeChanged: (callback) => on("theme-changed", callback),

    loadHALinks: () => invoke("load-ha-links"),
    saveHALinks: (links) => invoke("save-ha-links", links),
    getHAEntities: () => invoke("get-ha-entities"),
    getHAAreas: () => invoke("get-ha-areas"),
    getContainers: () => invoke("get-containers"),
    // Used by control_section/roomBar.js to show this room's display name.
    listRooms: () => invoke("list-rooms"),
    // Over HTTP the server is simply where this page came from.
    getServerOrigin: () => Promise.resolve(location.origin),
    getHALinksFile: () => invoke("get-ha-links-file"),
    onDoMinimizeContainer: (callback) => on("do-minimize-container", callback),
    onDoMaximizeContainer: (callback) => on("do-maximize-container", callback),
    onDoToggleContainer: (callback) => on("do-toggle-container", callback),
  };

  // Admin elevation and the approval queue.
  //
  // There is deliberately no "remember me" here and no place to put one: the
  // password goes straight into an invoke and is never held by this page. The
  // server keys elevation to this WebSocket, so closing or reloading the page
  // ends it - see server/auth.js.
  window.adminAPI = {
    unlock: (password) => rawInvoke("admin-unlock", password),
    lock: () => rawInvoke("admin-lock"),
    status: () => rawInvoke("admin-status"),
    // Exposed so a page can ask on its own terms - the media picker uses the
    // automatic prompt in invoke() instead.
    askForPassword: () => askForPassword(),
    listPending: () => invoke("list-pending"),
    approve: (roomId, id) => invoke("approve-pending", roomId, id),
    reject: (roomId, id) => invoke("reject-pending", roomId, id),
    pendingCount: () => invoke("pending-count"),
    onPendingCount: (callback) => on("pending-count", callback),
  };

  // The hidden update button (control_section/updateButton.js). Availability
  // is open to any console; installing goes through invoke() so the admin
  // password is asked for.
  window.updateAPI = {
    available: () => rawInvoke("update-available"),
    install: () => invoke("update-install"),
  };

  // Stage 2: the session / authoritative-clock channels, over WS. Mirrors
  // preload.js exactly - see the three-place rule in LEADERBOARD_PLAN.md.
  // Without this a browser control tab would run a game that never gets
  // recorded, with no error anywhere.
  // The Start confirmation's timeout: long enough that an ordinary round trip
  // never trips it, short enough that a GM on a dead connection is told
  // quickly rather than left wondering.
  const START_ACK_TIMEOUT_MS = 3000;

  window.sessionAPI = {
    // Stage 3: the Start Game dialog's values ride along on the same
    // notification.
    //
    // The Start confirmation: no longer truly fire-and-forget. The tap now
    // waits (briefly) for the server to say the message actually arrived -
    // see sendWithAck() above - because the alternative on a weak connection
    // is a GM who presses Start and, with nothing telling them otherwise,
    // assumes it worked. Still never THROWS or retries: a dropped Start is
    // reported once, here, and left for the GM to press again themselves (see
    // clues_section/clues.js and control_section/startButton.js for why an
    // automatic retry is exactly what could double-start a game).
    notifyGameStarted: (details) => {
      sendWithAck("game-started", details, START_ACK_TIMEOUT_MS).then((ack) => {
        if (!ack.reached) {
          showToast(
            "Start didn't reach ScreenGod - start the game from the room PC.",
            "error"
          );
          return;
        }
        // The stale-Start guard: gameSessionService.startGame() ignored this
        // Start because it disagreed with the session actually running -
        // that is not "it didn't reach", it is "it reached, and a game is
        // already going".
        if (ack.result && ack.result.stale) {
          showToast("A game is already running in this room.", "error");
        }
        // Any other outcome (started, duplicate, superseded) already has its
        // own on-screen life - the timer starting, the board resetting - and
        // needs no extra toast here.
      });
    },
    notifyGameStopped: () => send("game-stopped"),

    // The other direction: an admin ended this room's game from the Rooms
    // page (server/localServer.js's `force-end-game`). The server has already
    // closed the session and stopped the room clock by the time this arrives,
    // so what is left for the console is its own half - freeze its display,
    // put up the Finish dialog, offer Resume. Without this the operator's page
    // would sit showing a running game that no longer exists anywhere else.
    onForceEndGame: (callback) => on("game-force-ended", callback),
    notifyTimerStarted: () => send("timer-started"),
    notifyTimerResumed: () => send("timer-resumed"),
    notifyTimerPaused: () => send("timer-paused"),
    notifyTimerAdjusted: (deltaSeconds) => send("timer-adjusted", { deltaSeconds }),

    // Stage 4: the browser half. Without this a control tab would send hints
    // that reached the players and recorded nothing, with no error anywhere -
    // the exact silent divergence the three-place rule exists to prevent.
    notifyHintSent: (hint) => send("hint-sent", hint),
    getOfficialDurationSeconds: () => invoke("get-official-duration-seconds"),
    getRoomIdentity: () => invoke("get-room-identity"),
    getActiveSession: () => invoke("get-active-session"),

    // The browser half of the two channels the new Start/Stop flow adds.
    // Without `update-session-details` a served control tab would collect a
    // team name and a Game Master and silently throw them away; without
    // `resume-session` its Resume Session button would do nothing at all.
    updateSessionDetails: (details) => invoke("update-session-details", details),
    resumeSession: (payload) => invoke("resume-session", payload),

    // Stage 5: the Finish Game dialog's three channels. Without these a
    // browser control tab would stop a game, freeze its clock, and then have
    // no way to say whether the team escaped - leaving every game it ran
    // stuck IN_PROGRESS.
    getPendingFinish: () => invoke("get-pending-finish"),
    finalizeSession: (finish) => invoke("finalize-session", finish),
    getOrphanSessions: () => invoke("get-orphan-sessions"),

    // Stage 6: the browser half of the leaderboard read. Without it a served
    // control tab would open the modal to a permanently empty table with no
    // error anywhere - the exact silent divergence the three-place rule exists
    // to prevent, and the reason the plan calls for cross-transport checks on
    // this stage specifically.
    getAnalyticsReport: (filters) => invoke("get-analytics-report", filters),

    // The browser half of the leaderboard's per-row delete. Without it a
    // served control tab would show a Delete button that silently did
    // nothing - the same three-place divergence the entry above guards
    // against, on the one channel where the silence would be mistaken for
    // "the record is gone".
    deleteSession: (sessionId) => invoke("delete-session", { sessionId }),

    // The browser half of the leaderboard's per-row edit. Without it a
    // served control tab would show an Edit button that called into thin
    // air - the same three-place divergence deleteSession above guards
    // against, on the sibling action that CORRECTS a record instead of
    // removing it.
    updateSessionRecord: (patch) => invoke("update-session-record", patch),

    // Stage 7: the browser half of the workbook export. Without it a served
    // control tab would show an Export button that did nothing - and, worse,
    // a game finished from that tab would get no export attempt and no
    // stale-workbook warning either, which is precisely the silent divergence
    // the three-place rule exists to prevent.
    exportWorkbook: () => invoke("export-workbook"),
    getWorkbookInfo: () => invoke("get-workbook-info"),

    // Stage 3 staff manager - the browser half of the three-place rule. Without
    // these four a served control tab would open the Start dialog to an empty
    // Game Master dropdown and no way to fill it.
    getStaff: () => invoke("get-staff"),
    getActiveStaff: () => invoke("get-active-staff"),
    addStaff: (staffName) => invoke("add-staff", { staffName }),
    setStaffActive: (staffId, active) =>
      invoke("set-staff-active", { staffId, active }),
  };

  window.mediaAPI = {
    getMediaConfig: () => invoke("load-config"),
    onWallpaperSelected: (callback) => on("wallpaper-selected", callback),
    onMusicSelected: (callback) => on("music-selected", callback),
    onSoundSelected: (callback) => on("sound-selected", callback),
    onVideoSelected: (callback) => on("video-selected", callback),
    saveVolumes: (volumes) => send("save-volumes", volumes),
    // The browser's equivalent of the Media menu's Music and Video items.
    // `kind` is "music" or "video"; a null fileName clears the slot.
    listRoomMedia: (kind) => invoke("list-room-media", kind),
    assignRoomMedia: (kind, fileName) => invoke("assign-room-media", kind, fileName),
    uploadRoomMedia: (file, options) => uploadFile(file, options),
  };

  // Phase C4: the same camera API the Electron preload exposes, over the WS
  // transport, so camera configuration is not Electron-IPC-only.
  //
  // Camera VIDEO is deliberately absent: getStreamInfo() returns WHEP URLs and
  // the page connects to MediaMTX directly. Video must NEVER be proxied
  // through this WebSocket (CAMERA_PLAN.md Phase C4). Note that MediaMTX is
  // loopback-only, so a page served to another machine can hold this API but
  // cannot reach the video - that, and authentication, is Phase C4's stated
  // out-of-scope work.
  // Per-room staff documents: training material and room reset guides. Read-only
  // for the operators who USE them during a shift - listing and viewing need
  // nothing but the URL the server returns. Upload and delete are here so the
  // same screen can maintain them, over either transport.
  window.documentsAPI = {
    listDocuments: (roomId) => invoke("list-documents", roomId),
    deleteDocument: (roomId, category, fileName) =>
      invoke("delete-document", roomId, category, fileName),
    uploadDocument: (file, category, options = {}) =>
      uploadFile(file, { ...options, category }),
  };

  // What the venue physically owns. Deliberately the smallest surface that
  // lets a console count something: read the list, move one item's quantity.
  // Creating, renaming, re-filing, flagging and setting minimums are all
  // decisions rather than tallies, and they stay on inventory.html - see
  // control_section/roomInventory.js for why the console only counts.
  //
  // Not room-scoped, and that is not an oversight: an item's room is a FIELD
  // on the record, not the socket's room (ipc/inventoryHandlers.js), so the
  // caller filters. `updateItem` takes a PARTIAL patch - passing only
  // { itemId, quantity } leaves every other field of the record untouched,
  // which is what stops a count change from writing back a stale name or note
  // over someone else's edit.
  window.inventoryAPI = {
    getInventory: () => invoke("get-inventory"),
    updateItem: (patch) => invoke("update-inventory-item", patch),
  };

  // The troubleshooting tracker (ipc/issueHandlers.js). Cross-room like
  // inventoryAPI just above: pass a roomId to filter to one room's issues -
  // what the console's own Report Issues panel wants - or call with none for
  // the venue-wide list rooms.html's issues tab is built from.
  window.issuesAPI = {
    getIssues: (roomId) => invoke("get-issues", roomId),
    createIssue: (issue) => invoke("create-issue", issue),
    resolveIssue: (id, resolvedBy, resolution) =>
      invoke("resolve-issue", { id, resolvedBy, resolution }),
    unresolveIssue: (id) => invoke("unresolve-issue", { id }),
    deleteIssue: (id) => invoke("delete-issue", { id }),
  };

  // The Game Master to-do list (ipc/todoHandlers.js). getTodos(roomId) hands
  // back that room's items AND the venue-wide ones (roomId null) in one list;
  // the panel splits them. Never cached - two consoles may be open at once.
  window.todosAPI = {
    getTodos: (roomId) => invoke("get-todos", roomId),
    getAllTodos: () => invoke("get-all-todos"),
    createTodo: (todo) => invoke("create-todo", todo),
    setTodoDone: (id, done) => invoke("set-todo-done", { id, done }),
    setTodoDue: (id, dueAt) => invoke("set-todo-due", { id, dueAt }),
    deleteTodo: (id) => invoke("delete-todo", { id }),
  };

  window.cameraAPI = {
    getCameras: () => invoke("get-cameras"),
    getCameraStatus: () => invoke("get-camera-status"),
    saveCamera: (camera) => invoke("save-camera", camera),
    deleteCamera: (id) => invoke("delete-camera", id),
    testCamera: (camera) => invoke("test-camera", camera),
    getStreamInfo: (id) => invoke("get-camera-stream-info", id),
    // Read-only listing of Home Assistant camera entities, for the camera
    // settings screen's picker - see "list-ha-cameras" in server/localServer.js.
    listHaCameras: () => invoke("list-ha-cameras"),
    // Home Assistant WebRTC signalling only - the offer/answer/candidate
    // exchange for a camera whose getStreamInfo() came back streamKind
    // "webrtc". No video rides these calls; see the channel comment beside
    // "camera-webrtc-offer" in server/localServer.js.
    webrtcOffer: (id, offerSdp) => invoke("camera-webrtc-offer", id, offerSdp),
    webrtcClose: (sessionId) => invoke("camera-webrtc-close", sessionId),
    restartService: () => invoke("restart-camera-service"),
    ptz: (id, action) => invoke("camera-ptz", id, action),
    // Phase C11: the controls beside the pad. `value` is only meaningful for
    // the controls that take one (volume, preset name); the rest ignore it.
    control: (id, action, value) => invoke("camera-control", id, action, value),
    controlState: (id) => invoke("camera-control-state", id),
    // The gear panel on a Home Assistant camera's tile. A setting is named by
    // its `key` from listControls - never an entity id; the server looks the
    // entity up itself (see "camera-setting-set" in server/localServer.js).
    listControls: (id) => invoke("camera-settings-list", id),
    setControl: (id, key, value) => invoke("camera-setting-set", id, key, value),
    // A tile's Presets panel, for any camera with saved positions. `action` is
    // "goto", "save" or "delete"; `name` is a preset name, never an entity.
    listPresets: (id) => invoke("camera-presets-list", id),
    preset: (id, action, name) => invoke("camera-preset", id, action, name),
    // A tile's Record button. `action` is "start" or "stop"; the recording is
    // made and kept on the server PC, and getCameraStatus() reports it.
    recording: (id, action, mode, container) => invoke("camera-recording", id, action, mode, container),
    // The Recordings window. recordingUrl() is the playback address of one file
    // of THIS room, by name; the server resolves and checks it.
    listRecordings: () => invoke("camera-recordings-list"),
    deleteRecording: (fileName) => invoke("camera-recording-delete", fileName),
    recordingUrl: async (fileName) => {
      const roomId = window.currentRoomId || (await invoke("get-room-id"));
      return `/camera-recordings/${encodeURIComponent(roomId)}/${encodeURIComponent(fileName)}`;
    },
    // One ~3 second piece of a Home Assistant camera's browser recording, under
    // the id the server issued on start. Raw body; the server picks the file.
    uploadRecordingChunk: async (recordingId, blob, { newFile = false } = {}) => {
      const roomId = window.currentRoomId || (await invoke("get-room-id"));
      const response = await fetch(
        `/camera-recording/${encodeURIComponent(roomId)}/${encodeURIComponent(recordingId)}${newFile ? "?newFile=1" : ""}`,
        { method: "POST", body: blob }
      );
      return response.json().catch(() => ({ success: false, error: `Upload failed (HTTP ${response.status})` }));
    },
    // A tile's presence badge. presenceState() is who this room's cameras saw
    // lately, as [{ cameraId, kind, ageMs }], for a console that just opened;
    // onPresence then fires with { cameraId, kind, ageMs: 0 } on each new
    // sighting. `kind` is "person" or "motion". See camera/cameraPresence.js.
    presenceState: () => invoke("camera-presence-state"),
    onPresence: (callback) => on("camera-presence", callback),
    // One line into data/camera-disconnects.log per disconnect event; see
    // camera/cameraDisconnectLog.js. Diagnostic only - the caller
    // (CameraStream) never awaits it and never depends on the answer.
    logCameraDisconnect: (record) => invoke("log-camera-disconnect", record),
    // The wall order, as camera ids. Array order is the order they are shown in.
    reorderCameras: (ids) => invoke("reorder-cameras", ids),
  };

  // RELAY_PLAN.md R5. The LonHand relay boards - one per room, or two where
  // the operator added a second board.
  //
  // Note what is NOT here: there is no way to read a board's state, because the
  // protocol is write-only and the board reports nothing. getStatus returns
  // each channel's `commandedState` - a memory of what was last SENT from this
  // machine - and never a reading. UI code must keep calling it that.
  //
  // There is also no way to fetch a board password. The store has no accessor
  // for one and this shim could not reach it if it did.
  window.relayAPI = {
    getStatus: () => invoke("get-relay-status"),

    // Settings.
    // boardNumber is 1 (the default) or 2, the optional second board.
    saveBoard: (board, boardNumber = 1) => invoke("save-relay-board", board, boardNumber),
    // Only board 2 can be removed; refused while a channel still uses it.
    removeBoard: (boardNumber = 2) => invoke("remove-relay-board", boardNumber),
    saveChannel: (channel) => invoke("save-relay-channel", channel),
    deleteChannel: (id) => invoke("delete-relay-channel", id),

    // A TCP connect and nothing more. A success means a socket opened, not
    // that the board understood anything - the reply says so itself.
    testConnection: (boardNumber = 1) => invoke("test-relay-connection", boardNumber),

    // The one call here that ASKS THE BOARD. Comes back with what its relays
    // are actually doing, over the HTTP bridge on port 80 rather than the
    // command socket. Still only the coil: a channel reading "on" means the
    // relay is energised, never that a door is shut.
    readBoardState: () => invoke("read-relay-board-state"),

    // The tail of this room's relay log, newest first. What was SENT, and when.
    getAudit: (limit) => invoke("get-relay-audit", limit),

    // Commands. `state` is "on" or "off".
    //
    // Neither takes an actor or an origin: the server stamps those from the
    // connection, and anything passed here would be ignored. That is
    // deliberate - a client must not be able to describe itself in an audit
    // log that exists to record what clients did.
    // Called by the panel as it opens: re-authenticates (dropping the cached
    // driver so the stored password is re-read) and locks every held channel
    // still reading "unknown". Does NOT touch a channel already commanded this
    // session, so opening the panel mid-game cannot undo a team's progress.
    prepare: () => invoke("relay-prepare"),

    set: (channelId, state) => invoke("relay-set", channelId, state),
  };

  // Home Assistant light bulbs, scoped to the room. `set` sends a fresh
  // command; it never polls for the result - the UI refreshes.
  // The Base44 assistant. `roomId` is accepted so the caller reads the way the
  // console thinks - "ask THIS room's assistant" - but it is not what scopes
  // the conversation: the server uses the room the socket is already connected
  // to, so a console cannot reach another room's thread by passing its id.
  //
  // `ask` resolves to {ok:true, reply} or {ok:false, error} and does not
  // reject for an expected failure, because every one of those failures has a
  // sentence worth putting in front of the operator. It can take up to a
  // minute.
  window.agentAPI = {
    isConfigured: () => invoke("agent-configured"),
    ask: (roomId, text) => invoke("agent-ask", roomId, text),
  };

  window.lightAPI = {
    getStatus: () => invoke("get-room-lights"),
    listAvailable: () => invoke("get-available-lights"),
    save: (lights) => invoke("save-room-lights", lights),
    set: (entityId, command) => invoke("light-set", entityId, command),
    startEffect: (entityId) => invoke("light-effect", entityId, "start"),
    stopEffect: (entityId) => invoke("light-effect", entityId, "stop"),
    startCleaning: () => invoke("light-cleaning", "start"),
    stopCleaning: () => invoke("light-cleaning", "stop"),
    startMine: () => invoke("light-mine", "start"),
    stopMine: () => invoke("light-mine", "stop"),
  };

  // The room's smart plugs (ipc/plugHandlers.js): the Special Effects page's
  // on/off buttons, and the admin's choice in the Lights panel's Configure.
  window.plugAPI = {
    getStatus: () => invoke("get-room-plugs"),
    listAvailable: () => invoke("get-available-plugs"),
    save: (plugs) => invoke("save-room-plugs", plugs),
    set: (entityId, state) => invoke("plug-set", entityId, state),
  };

  window.soundEffectsAPI = {
    getState: () => invoke("sfx-state"),
    play: (name) => invoke("sfx-toggle", name, "play"),
    stop: (name) => invoke("sfx-toggle", name, "stop"),
    isEnabled: () => invoke("sfx-enabled"),
  };
})();
