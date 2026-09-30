// The hidden update button, shared by the Rooms page and the room console.
//
// A small icon in the top-right corner, hidden until the server knows of a
// newer release. Pressing it confirms, then asks the server to install - which
// needs the admin password (the page's own needsAdmin retry asks for it) and
// every room clear. On success ScreenGod downloads the new exe, closes, backs
// the old exe up into data/backup and starts the new one, so the page loses
// its connection as part of that.
//
// The button builds its own markup, styles and confirm dialog so a page only
// has to hand over its transport:
//
//   UpdateButton.mount({
//     available: () => Promise<summary>,  // the open "update-available" channel
//     install:   () => Promise<result>,   // "update-install", via the admin retry
//     notify:    (message, kind) => void, // kind: "ok" | "error"
//     before:    element,                 // optional, see below
//   });
//
// Without `before` the button floats in the window's top-right corner. The
// room console passes `before` instead, because its dock already fills that
// strip and a floating button would sit on top of "Rooms": the button is then
// placed inline, just ahead of that element.
(function () {
  const POLL_MS = 5000;

  const STYLE = `
    .update-fab {
      position: fixed; top: 12px; right: 12px; z-index: 2147483000;
      width: 36px; height: 36px; padding: 0; border-radius: 50%;
      border: 1px solid #7a6a24; background: #3a3212; color: #e8d48a;
      display: flex; align-items: center; justify-content: center;
      cursor: pointer; opacity: 0.55;
    }
    .update-fab[hidden] { display: none; }
    .update-fab:hover, .update-fab:focus-visible, .update-fab.busy { opacity: 1; }
    .update-fab:disabled { cursor: progress; }
    .update-fab.busy svg { animation: update-fab-pulse 1.2s ease-in-out infinite; }
    @keyframes update-fab-pulse { 50% { transform: translateY(3px); } }
    .update-fab-progress {
      position: fixed; top: 52px; right: 12px; z-index: 2147483000;
      font: 11px Arial, Helvetica, sans-serif; color: #e8d48a;
    }
    .update-fab-progress[hidden] { display: none; }
    /* padding: 0 is repeated here on purpose. The plain .update-fab rule above
       sets it, but a host page's own button rules can be more specific:
       rooms.html has ".section-head button { padding: 6px 11px }", and the
       inline button sits inside a .section-head. That rule won, left 24px -
       2px border - 22px padding = 0px of room inside the circle, and the
       flex item holding the arrow shrank to nothing: an empty amber ring.
       Two classes here outrank one class plus one element. */
    .update-fab.inline { position: static; width: 24px; height: 24px; padding: 0; flex: none; }
    .update-fab.inline svg { width: 14px; height: 14px; }
    .update-fab-progress.inline { position: static; align-self: center; white-space: nowrap; }
  `;

  const ICON = `
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
         stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M12 3v12" /><path d="M7 10l5 5 5-5" /><path d="M5 20h14" />
    </svg>`;

  function humanSize(bytes) {
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }

  // In-page, not window.confirm(): native dialogs are suppressed in the
  // embedded contexts these pages run in, where confirm() returns false at
  // once and the button would silently do nothing. Styled like webShim's
  // password prompt, which follows it.
  function confirmInstall(version) {
    return new Promise((resolve) => {
      const dlg = document.createElement("dialog");
      dlg.style.cssText =
        "border:1px solid #4a4030;background:#221f19;color:#e8e2d4;border-radius:6px;" +
        "padding:16px 18px;max-width:min(420px,92vw);font:14px Arial,Helvetica,sans-serif;";

      const title = document.createElement("div");
      title.textContent = `Install ScreenGod ${version}?`;
      title.style.cssText = "font-weight:bold;font-size:16px;margin-bottom:6px;";

      const body = document.createElement("div");
      body.textContent =
        "ScreenGod will download the new version, then close, keep the current exe " +
        "in data/backup and start the new one.";
      body.style.cssText = "color:#b9a97e;margin-bottom:8px;line-height:1.4;";

      const warn = document.createElement("div");
      warn.textContent = "Every console and guest screen disconnects while it restarts.";
      warn.style.cssText = "color:#ffb3a8;margin-bottom:12px;line-height:1.4;";

      const actions = document.createElement("div");
      actions.style.cssText = "display:flex;gap:8px;justify-content:flex-end;";

      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.textContent = "Cancel";
      cancel.style.cssText = "padding:8px 14px;border-radius:4px;background:#444;color:#fff;";

      const ok = document.createElement("button");
      ok.type = "button";
      ok.textContent = "Install and restart";
      ok.style.cssText = "padding:8px 14px;border-radius:4px;background:#8a3b2b;color:#fff;";

      actions.append(cancel, ok);
      dlg.append(title, body, warn, actions);
      document.body.appendChild(dlg);

      const finish = (value) => {
        dlg.close();
        dlg.remove();
        resolve(value);
      };
      ok.onclick = () => finish(true);
      cancel.onclick = () => finish(false);
      dlg.oncancel = () => finish(false); // Esc

      dlg.showModal();
      cancel.focus(); // Enter must not restart the venue by accident
    });
  }

  function mount({ available, install, notify, before }) {
    const style = document.createElement("style");
    style.textContent = STYLE;
    document.head.appendChild(style);

    const button = document.createElement("button");
    button.type = "button";
    button.className = "update-fab";
    button.hidden = true;
    button.setAttribute("aria-label", "Install update");
    button.innerHTML = ICON;

    const progress = document.createElement("div");
    progress.className = "update-fab-progress";
    progress.hidden = true;

    if (before && before.parentElement) {
      button.classList.add("inline");
      progress.classList.add("inline");
      before.parentElement.insertBefore(button, before);
      before.parentElement.insertBefore(progress, before);
    } else {
      document.body.append(button, progress);
    }

    let installing = false;

    async function refresh() {
      const summary = await available();
      if (!summary || !summary.success) return null;

      button.hidden = !summary.updateAvailable && !installing;
      if (summary.updateAvailable) {
        button.title = `ScreenGod ${summary.version} is available - click to install`;
      }

      const download = summary.download;
      progress.hidden = !download;
      if (download) {
        progress.textContent = download.totalBytes
          ? `Downloading ${Math.floor((download.receivedBytes / download.totalBytes) * 100)}%`
          : `Downloading ${humanSize(download.receivedBytes)}`;
      }
      return summary;
    }

    async function onPress() {
      const summary = await refresh();
      if (!summary || !summary.updateAvailable) {
        notify("There is no newer release to install.", "error");
        return;
      }
      if (!(await confirmInstall(summary.version))) return;

      installing = true;
      button.disabled = true;
      button.classList.add("busy");
      notify(`Downloading ScreenGod ${summary.version}`, "ok");

      // The download runs inside the install call, so show progress meanwhile.
      const poll = setInterval(() => refresh().catch(() => {}), 1000);
      try {
        const result = await install();
        if (result && result.success) {
          notify(`Restarting into ScreenGod ${summary.version}. This page will disconnect.`, "ok");
          return;
        }
        const reason =
          result && result.needsAdmin ? "Admin password required." : result && result.error;
        notify(`Update not installed: ${reason || "unknown error"}`, "error");
      } catch (error) {
        notify(`Update not installed: ${error.message}`, "error");
      } finally {
        clearInterval(poll);
        installing = false;
        button.disabled = false;
        button.classList.remove("busy");
        await refresh().catch(() => {});
      }
    }

    button.onclick = onPress;

    refresh().catch(() => {});
    setInterval(() => {
      if (!installing) refresh().catch(() => {});
    }, POLL_MS);
  }

  window.UpdateButton = { mount };
})();
