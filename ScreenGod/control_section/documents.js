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
//   PDFs are drawn page by page onto canvases by PDF.js, vendored under
//   vendor/pdfjs. They used to go in an <iframe> pointed at the file, letting
//   the browser's own PDF viewer do the work - which was verified on Electron
//   34 and nowhere else. On iPadOS that is not a viewer at all: WebKit renders
//   a framed PDF as a flat preview of the first page that cannot be scrolled
//   by touch, and no CSS reaches inside it, because there is no scroll
//   container to reach. Staff reading a reset guide on the iPad were stuck on
//   page one. Drawing the pages ourselves is the only approach that behaves
//   the same in the Electron windows, in a desktop browser and on a tablet.
//
//   Pages render lazily, as they come near the viewport, and the canvases are
//   capped at 2x device pixels: a long reset guide on an older iPad is the
//   case that would otherwise run the tab out of memory.
//
//   Images go in an <img> and are inert. Nothing here ever builds markup from
//   a filename: titles and names are written with textContent, so a file
//   called "<img onerror=...>.pdf" is just an oddly named document.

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

  // -------------------------------------------------------------------------
  // PDF rendering
  // -------------------------------------------------------------------------

  const PDFJS_LIB = "vendor/pdfjs/pdf.min.mjs";
  const PDFJS_WORKER = "vendor/pdfjs/pdf.worker.min.mjs";
  const PDFJS_FONTS = "vendor/pdfjs/standard_fonts/";

  // A retina iPad reports 2. Going higher triples the bitmap for no visible
  // gain and brings the memory ceiling much closer on a long document.
  const MAX_PIXEL_RATIO = 2;

  // How far outside the viewport a page starts drawing - about one screen, so
  // scrolling at a normal speed always lands on a page that is already there.
  const RENDER_MARGIN_PX = 600;

  const pdfState = {
    lib: null, // the resolved PDF.js module, imported once per session
    loading: null, // the in-flight import, so two quick clicks share one fetch
    doc: null, // the open PDFDocumentProxy, for page access
    task: null, // the loading task, which is what owns the worker and tears it down
    observer: null, // drives the lazy page rendering
    token: 0, // bumped on every open and teardown, to strand stale work
    url: null, // what is on screen, so a resize can lay it out again
  };

  // Keyed by the placeholder element, so a page's job dies with its node.
  const pageJobs = new WeakMap();

  // PDF.js is an ES module and about half a megabyte. Importing it on demand
  // keeps it off the console's first paint entirely: nothing is fetched until
  // somebody opens their first PDF. import() in a classic script resolves
  // against the document, so the URL is made absolute rather than left to
  // guess - this file is served from control_section/ but runs inside
  // index.html at the root.
  function loadPdfjs() {
    if (pdfState.lib) return Promise.resolve(pdfState.lib);
    if (!pdfState.loading) {
      pdfState.loading = import(new URL(PDFJS_LIB, document.baseURI).href)
        .then((lib) => {
          lib.GlobalWorkerOptions.workerSrc = new URL(
            PDFJS_WORKER,
            document.baseURI
          ).href;
          pdfState.lib = lib;
          return lib;
        })
        .catch((error) => {
          pdfState.loading = null; // so a later attempt can retry
          throw error;
        });
    }
    return pdfState.loading;
  }

  // Replaces whatever is in the surface with a single line of text. Used for
  // "Loading" and for the failure cases, which must say something: a silently
  // blank panel is indistinguishable from the bug this file exists to fix.
  function pdfStatus(text) {
    const host = state.els.pdf;
    if (!host) return;
    host.textContent = "";
    if (!text) return;
    const line = document.createElement("div");
    line.className = "documents-pdf-status";
    line.textContent = text;
    host.appendChild(line);
  }

  // Everything that must happen before another document can be shown. The
  // token bump is what makes it safe to click through a list quickly: any
  // render still in flight checks the token and drops its result.
  function teardownPdf() {
    pdfState.token += 1;
    if (pdfState.observer) {
      pdfState.observer.disconnect();
      pdfState.observer = null;
    }

    // The loading task, not the document, is what owns the worker: a
    // PDFDocumentProxy has no destroy() of its own. Getting this wrong is not
    // a quiet leak - the throw lands mid-teardown, after the observer has
    // already been dropped, and the viewer is left showing a correct-looking
    // page that will never lazily render another one.
    const task = pdfState.task;
    pdfState.task = null;
    pdfState.doc = null;
    pdfState.url = null;
    if (state.els && state.els.pdf) state.els.pdf.textContent = "";

    // Deliberately last, and deliberately defended. Everything above leaves
    // the panel in a usable state; this is the only step that calls out to
    // PDF.js, so it is the only one that can be broken by a version bump.
    if (task) {
      try {
        // Rejects if a page render was still running, which is the expected
        // case when switching documents - not an error worth surfacing.
        const done = task.destroy();
        if (done && typeof done.catch === "function") done.catch(() => {});
      } catch (error) {
        /* Already torn down as far as this panel is concerned. */
      }
    }
  }

  async function drawPage(holder) {
    const job = pageJobs.get(holder);
    if (!job || job.drawn) return;
    job.drawn = true;
    if (job.token !== pdfState.token) return;

    const ratio = Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO);
    const viewport = job.page.getViewport({ scale: job.scale * ratio });
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);

    try {
      await job.page.render({
        canvasContext: canvas.getContext("2d"),
        viewport,
      }).promise;
    } catch (error) {
      return; // cancelled by a teardown, or a page this file cannot draw
    }
    if (job.token !== pdfState.token) return;

    holder.appendChild(canvas);
    job.page.cleanup();
  }

  function onPagesVisible(entries) {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return;
      if (pdfState.observer) pdfState.observer.unobserve(entry.target);
      drawPage(entry.target);
    });
  }

  // Opens `url` in the PDF surface. Safe to call over the top of itself.
  async function openPdf(url) {
    const host = state.els.pdf;
    if (!host) return;

    teardownPdf();
    const token = pdfState.token;
    pdfState.url = url;
    pdfStatus("Loading document...");

    let lib;
    try {
      lib = await loadPdfjs();
    } catch (error) {
      if (token === pdfState.token) pdfStatus("The PDF viewer could not be loaded.");
      return;
    }
    if (token !== pdfState.token) return;

    const task = lib.getDocument({
      url,
      // Without these, a PDF that names Helvetica without embedding it
      // renders as blank text rather than failing loudly.
      standardFontDataUrl: new URL(PDFJS_FONTS, document.baseURI).href,
    });

    let doc;
    try {
      doc = await task.promise;
    } catch (error) {
      task.destroy().catch(() => {});
      if (token === pdfState.token) pdfStatus("This document could not be opened.");
      return;
    }
    // Somebody picked another document while this one was loading.
    if (token !== pdfState.token) {
      task.destroy().catch(() => {});
      return;
    }
    pdfState.task = task;
    pdfState.doc = doc;

    // Measure every page before drawing any of them. getPage reads the page
    // dictionary, not its content, so this is cheap - and it buys placeholders
    // of the right height, which means an honest scrollbar from the first
    // paint and no lurching as pages fill in underneath the reader's thumb.
    let pages;
    try {
      pages = await Promise.all(
        Array.from({ length: doc.numPages }, (_, i) => doc.getPage(i + 1))
      );
    } catch (error) {
      if (token === pdfState.token) pdfStatus("This document could not be read.");
      return;
    }
    if (token !== pdfState.token) return;

    // clientWidth is 0 if the surface is still hidden; the resize handler will
    // lay it out properly the moment it has a real width.
    const available = host.clientWidth || host.parentElement?.clientWidth || 600;
    const width = Math.max(available - 20, 160);

    host.textContent = "";
    pdfState.observer = new IntersectionObserver(onPagesVisible, {
      root: host,
      rootMargin: RENDER_MARGIN_PX + "px 0px",
    });

    pages.forEach((page, index) => {
      const base = page.getViewport({ scale: 1 });
      const scale = width / base.width;
      const holder = document.createElement("div");
      holder.className = "documents-page";
      holder.style.width = Math.round(base.width * scale) + "px";
      holder.style.height = Math.round(base.height * scale) + "px";
      holder.setAttribute("aria-label", "Page " + (index + 1));
      pageJobs.set(holder, { page, scale, token, drawn: false });
      host.appendChild(holder);
      pdfState.observer.observe(holder);
    });
  }

  // Canvases are raster: rotating the iPad or resizing the window leaves the
  // pages at the old width, sharp but wrong. Lay out again, keeping roughly
  // the same place in the document so the reader does not lose their line.
  let resizeTimer = null;
  function onViewportResize() {
    if (!state.open || !pdfState.url) return;
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      const host = state.els.pdf;
      const url = pdfState.url;
      if (!host || !url) return;
      const ratio = host.scrollHeight ? host.scrollTop / host.scrollHeight : 0;
      openPdf(url).then(() => {
        host.scrollTop = ratio * host.scrollHeight;
      });
    }, 200);
  }

  // Swaps the viewer between the PDF surface, the image, and the placeholder.
  // Both media elements are emptied when not in use so a closed document stops
  // downloading and a stale page never flashes behind the next one.
  function renderViewer() {
    const els = state.els;
    const doc = state.selected;

    if (!doc) {
      teardownPdf();
      els.image.removeAttribute("src");
      show(els.pdf, false);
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
      // Shown before rendering starts, so the surface has a real width to
      // measure pages against.
      show(els.pdf, true);
      openPdf(doc.url);
    } else {
      teardownPdf();
      show(els.pdf, false);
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
      setMessage(`Uploading ${file.name}`);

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
    setMessage(`Deleting ${doc.name}`);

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
    // reopening always shows the current file rather than a stale render.
    // renderViewer() below reaches the no-selection branch, which tears the
    // PDF down: the worker, the page canvases and the parsed document all go.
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
      pdf: document.getElementById("documents-pdf"),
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

    // Both, not just one: iPadOS fires orientationchange, and a desktop window
    // being dragged narrower fires only resize.
    window.addEventListener("resize", onViewportResize);
    window.addEventListener("orientationchange", onViewportResize);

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
