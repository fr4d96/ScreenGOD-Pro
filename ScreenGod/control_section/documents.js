// Per-room staff documents: training material and room reset guides.
//
// WHY THIS EXISTS
//   A Game Master starting a shift needs the room's training notes, and the
//   person turning a room around between bookings needs its reset guide. Both
//   used to live in a folder on someone's laptop or a printout by the door,
//   which is exactly where they go stale. Keeping them in the room folder means
//   they travel with the room: server/room.js's Phase 2 promise is that a room
//   folder "can be copied or backed up as a self-contained unit", and a copied
//   room now arrives with its documents already attached.
//
// READ-ONLY BY DESIGN
//   This is a VIEWER. Reset guides are not tick-through checklists, and that is
//   a deliberate first version: checklist progress would be room state, which
//   means it belongs on the server alongside timerState and gameState in
//   server/room.js and has to be broadcast, or two operators working the same
//   turnaround silently see different progress. Nothing here holds per-run
//   state, so there is nothing to get out of sync.
//
// TRANSPORT
//   Everything goes through window.documentsAPI, which webShim.js installs over
//   the WebSocket, so this screen works identically in the Electron window and
//   in a LAN operator's browser tab. Same reasoning as cameraSettings.js: it is
//   a modal inside index.html, not a second BrowserWindow, precisely so the
//   served page gets the same screen from the same code.
//
// RENDERING
//   PDFs go in an iframe and are drawn by the browser's own PDF viewer, which
//   works unchanged in the Electron windows - verified on Electron 34, where
//   the viewer needs no webPreferences.plugins flag. Images go in an <img> and
//   are inert. Nothing here ever builds markup from a filename: titles and
//   names are written with textContent, so a file called "<img onerror=...>.pdf"
//   is just an oddly named document.

(function () {
  "use strict";

  // Mirrors DOCUMENT_CATEGORIES in server/room.js. Kept as a list of view
  // models rather than bare strings so the tab labels and empty-state copy live
  // next to the id they belong to.
  const CATEGORIES = [
    {
      id: "training",
      label: "Training",
      empty: "No training documents for this room yet.",
    },
    {
      id: "reset",
      label: "Room reset",
      empty: "No reset guide for this room yet.",
    },
  ];

  // What the file picker offers. The server enforces the real allowlist
  // (DOCUMENT_EXTENSIONS in server/localServer.js); this only spares the
  // operator from picking something that is going to be refused.
  const ACCEPT = ".pdf,image/png,image/jpeg,image/gif,image/webp";

  const state = {
    els: null,
    open: false,
    category: "training",
    documents: { training: [], reset: [] },
    selected: null, // the document object currently in the viewer
    roomId: null,
    busy: false,
  };

  // -------------------------------------------------------------------------
  // Small helpers
  // -------------------------------------------------------------------------

  function show(element, visible) {
    if (element) element.classList.toggle("hidden", !visible);
  }

  function setMessage(text, kind) {
    const el = state.els.message;
    el.textContent = text || "";
    el.classList.toggle("is-error", kind === "error");
    el.classList.toggle("is-success", kind === "success");
  }

  function setBusy(busy) {
    state.busy = busy;
    const els = state.els;
    [els.addBtn, els.deleteBtn].forEach((button) => {
      if (button) button.disabled = busy;
    });
  }

  // 1 048 576 -> "1.0 MB". Operators judge "is this the big one?" by size, so
  // the unit matters more than the precision.
  function formatSize(bytes) {
    if (!Number.isFinite(bytes)) return "";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function currentList() {
    return state.documents[state.category] || [];
  }

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------

  function renderTabs() {
    state.els.tabs.querySelectorAll(".documents-tab").forEach((tab) => {
      const active = tab.dataset.category === state.category;
      tab.classList.toggle("active", active);
      tab.setAttribute("aria-selected", active ? "true" : "false");
    });
  }

  function renderList() {
    const list = state.els.list;
    list.textContent = "";

    const documents = currentList();
    const category = CATEGORIES.find((c) => c.id === state.category);

    state.els.empty.textContent = category ? category.empty : "";
    show(state.els.empty, documents.length === 0);

    documents.forEach((doc) => {
      const item = document.createElement("li");
      item.className = "documents-item";
      item.classList.toggle("selected", state.selected && state.selected.name === doc.name);

      const button = document.createElement("button");
      button.type = "button";
      button.className = "documents-item-button";

      const title = document.createElement("span");
      title.className = "documents-item-title";
      title.textContent = doc.title;

      const meta = document.createElement("span");
      meta.className = "documents-item-meta";
      // The real filename is worth showing: it is what staff rename in
      // Explorer to reorder the list, and the title hides the number prefix.
      meta.textContent = `${doc.name} · ${formatSize(doc.size)}`;

      button.append(title, meta);
      button.addEventListener("click", () => select(doc));

      item.appendChild(button);
      list.appendChild(item);
    });
  }

  // Swaps the viewer between the PDF frame, the image, and the placeholder.
  // Both media elements are emptied when not in use so a closed document stops
  // downloading and a stale page never flashes behind the next one.
  function renderViewer() {
    const els = state.els;
    const doc = state.selected;

    if (!doc) {
      els.frame.removeAttribute("src");
      els.image.removeAttribute("src");
      show(els.frame, false);
      show(els.image, false);
      show(els.placeholder, true);
      els.viewerTitle.textContent = "";
      els.deleteBtn.disabled = true;
      return;
    }

    els.viewerTitle.textContent = doc.title;
    els.deleteBtn.disabled = state.busy;
    show(els.placeholder, false);

    if (doc.kind === "pdf") {
      els.image.removeAttribute("src");
      show(els.image, false);
      els.frame.src = doc.url;
      els.frame.title = doc.title;
      show(els.frame, true);
    } else {
      els.frame.removeAttribute("src");
      show(els.frame, false);
      els.image.src = doc.url;
      els.image.alt = doc.title;
      show(els.image, true);
    }
  }

  function select(doc) {
    state.selected = doc;
    renderList();
    renderViewer();
  }

  // -------------------------------------------------------------------------
  // Data
  // -------------------------------------------------------------------------

  async function refresh({ keepSelection = true } = {}) {
    const previous = keepSelection && state.selected ? state.selected.name : null;
    const previousCategory = state.category;

    try {
      const result = await window.documentsAPI.listDocuments();
      state.roomId = result.roomId;
      state.documents = {
        training: (result.categories && result.categories.training) || [],
        reset: (result.categories && result.categories.reset) || [],
      };
    } catch (error) {
      console.error("[documents] Could not list documents:", error);
      setMessage("Could not load this room's documents.", "error");
      state.documents = { training: [], reset: [] };
    }

    // Re-resolve the selection against the fresh list: the object identity is
    // gone, and the file may have been deleted by another operator.
    if (previous && previousCategory === state.category) {
      state.selected = currentList().find((doc) => doc.name === previous) || null;
    } else {
      state.selected = null;
    }

    renderTabs();
    renderList();
    renderViewer();
  }

  function switchCategory(category) {
    if (state.category === category) return;
    state.category = category;
    state.selected = null;
    renderTabs();
    renderList();
    renderViewer();
    setMessage("");
  }

  // -------------------------------------------------------------------------
  // Add / delete
  // -------------------------------------------------------------------------

  function pickAndUpload() {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ACCEPT;
    input.style.display = "none";
    document.body.appendChild(input);

    input.addEventListener("change", async () => {
      const file = input.files && input.files[0];
      input.remove();
      if (!file) return;

      const category = state.category;
      setBusy(true);
      setMessage(`Uploading ${file.name}...`);

      try {
        // onExists "rename" matches the image picker: an operator adding a
        // second revision should not be stopped to think of a new name.
        const result = await window.documentsAPI.uploadDocument(file, category, {
          onExists: "rename",
        });
        await refresh({ keepSelection: false });
        const added = currentList().find((doc) => doc.name === result.fileName);
        if (added) select(added);
        setMessage(`Added ${result.fileName}.`, "success");
      } catch (error) {
        console.error("[documents] Upload failed:", error);
        setMessage(error.message || "Could not add the document.", "error");
      } finally {
        setBusy(false);
      }
    });

    input.click();
  }

  async function deleteSelected() {
    const doc = state.selected;
    if (!doc) return;

    // A document is nobody's dependency - deleting one cannot break a running
    // game - but it is still the venue's own material, so confirm by name.
    const confirmed = window.confirm(
      `Delete "${doc.title}" (${doc.name}) from this room's ${state.category} documents?`
    );
    if (!confirmed) return;

    setBusy(true);
    setMessage(`Deleting ${doc.name}...`);

    try {
      const result = await window.documentsAPI.deleteDocument(
        state.roomId,
        doc.category,
        doc.name
      );
      if (!result.success) throw new Error(result.error || "Delete failed");
      state.selected = null;
      await refresh({ keepSelection: false });
      setMessage(`Deleted ${doc.name}.`, "success");
    } catch (error) {
      console.error("[documents] Delete failed:", error);
      setMessage(error.message || "Could not delete the document.", "error");
    } finally {
      setBusy(false);
    }
  }

  // -------------------------------------------------------------------------
  // Open / close
  // -------------------------------------------------------------------------

  async function open(category) {
    if (category && CATEGORIES.some((c) => c.id === category)) {
      state.category = category;
    }
    state.open = true;
    show(state.els.overlay, true);
    setMessage("");
    await refresh({ keepSelection: false });
  }

  function close() {
    state.open = false;
    show(state.els.overlay, false);
    // Drop the document so a large PDF is not left decoded in memory, and so
    // reopening always shows the current file rather than a cached frame.
    state.selected = null;
    renderViewer();
    setMessage("");
  }

  // -------------------------------------------------------------------------
  // Wiring
  // -------------------------------------------------------------------------

  function init() {
    const overlay = document.getElementById("documents-overlay");
    if (!overlay) return;

    state.els = {
      overlay,
      panel: overlay.querySelector(".documents-panel"),
      closeBtn: document.getElementById("documents-close"),
      tabs: document.getElementById("documents-tabs"),
      list: document.getElementById("documents-list"),
      empty: document.getElementById("documents-empty"),
      message: document.getElementById("documents-message"),
      viewerTitle: document.getElementById("documents-viewer-title"),
      frame: document.getElementById("documents-frame"),
      image: document.getElementById("documents-image"),
      placeholder: document.getElementById("documents-placeholder"),
      addBtn: document.getElementById("documents-add"),
      deleteBtn: document.getElementById("documents-delete"),
    };

    state.els.closeBtn.addEventListener("click", close);
    state.els.addBtn.addEventListener("click", pickAndUpload);
    state.els.deleteBtn.addEventListener("click", deleteSelected);

    state.els.tabs.querySelectorAll(".documents-tab").forEach((tab) => {
      tab.addEventListener("click", () => switchCategory(tab.dataset.category));
    });

    // Clicking the backdrop closes, the panel itself does not - the same
    // behaviour the camera settings modal has.
    overlay.addEventListener("click", (event) => {
      if (event.target === overlay) close();
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && state.open) close();
    });

    // Two routes in, matching cameraSettings.js: the Electron menu, and a
    // button on the page, which is the only route a browser tab has.
    document.getElementById("open-documents")?.addEventListener("click", () => open());
    window.electronAPI?.onFromMain("open-documents", (payload) =>
      open(payload && payload.category)
    );
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  // Exposed so other panels can deep-link to a category, e.g. a future
  // "reset this room" flow opening straight to the reset guide.
  window.roomDocuments = { open, close };
})();
