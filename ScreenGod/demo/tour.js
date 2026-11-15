/* ScreenGOD demo: guided tour over the real pages.
 *
 * Injected by demo/demoMode.js (injectTour) into rooms, console, command centre
 * and leaderboard pages, in demo mode only. Never loaded for the guest display
 * or a ?preview=1 page, and it refuses to run inside an iframe (the command
 * centre embeds a full console).
 *
 * One file, two uses: node tests load it with require() and get the pure parts
 * (steps, state, card placement); a browser runs it. The browser part touches
 * nothing until the DOM is ready, and edits no page: it adds its own elements
 * and one style tag.
 *
 * UI text here never uses an ellipsis.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else api.boot(root);
})(typeof window !== "undefined" ? window : this, function () {
  "use strict";

  // ---------------------------------------------------------------------------
  // Pure parts
  // ---------------------------------------------------------------------------

  var STORAGE_KEY = "screengod.demoTour.v1";
  var DEMO_ROOM = "clockwork-conservatory";
  var CONSOLE_URL = "/index.html?room=" + DEMO_ROOM;
  var BADGE_ID = "screengod-demo-badge";

  var CHAPTERS = ["Rooms", "Run a game", "Cameras and relays", "Command centre", "Leaderboard and export"];

  var PAGES = {
    rooms: { name: "Rooms", url: "/rooms.html" },
    console: { name: "the Clockwork Conservatory console", url: CONSOLE_URL },
    command: { name: "Command centre", url: "/command.html" },
    leaderboard: { name: "Leaderboard", url: "/leaderboard.html" },
  };

  // kind: "next" (explains; Next is enough), "click" (advances when the visitor
  // uses the highlighted control), "start" (click plus the pop-up check).
  // find: { sel, text?, has? } resolved against the real DOM at run time.
  var STEPS = [
    // 1 Rooms
    {
      ch: 0, page: "rooms", kind: "next", find: { sel: ".room" },
      title: "This is a room card",
      text: "Every escape room you run has a card like this one. It shows the room's cameras, whether a game is running, and the team playing. Three sample rooms are set up for you.",
    },
    {
      ch: 0, page: "rooms", kind: "click", find: { sel: "a.enter-btn", text: "Clockwork" },
      title: "Open The Clockwork Conservatory",
      text: "The arrow on a card opens that room's game console, where you run the game.",
      hint: "Click the highlighted arrow",
    },
    // 2 Run a game
    {
      ch: 1, page: "console", kind: "next", find: { sel: ".btn-start" }, guestLink: true,
      title: "Before you press Start",
      text: "Start opens the guest display, the screen your players watch, in its own small window. Your browser may block that pop-up. If it asks, or shows a blocked-pop-up icon at the right of the address bar, choose Allow for this site. You can also open the guest display yourself with the button below.",
    },
    {
      ch: 1, page: "console", kind: "start", find: { sel: ".btn-start" },
      title: "Start the game",
      text: "Press Start. The guest display opens, the intro plays for the players, and the game clock begins.",
      hint: "Click the highlighted Start button",
    },
    {
      // Start opens the Game Details dialog. It is optional, and left open it
      // covers the relay bar, so the tour has the visitor close it. With a game
      // already running there is no dialog, and the step passes itself.
      ch: 1, page: "console", kind: "click", optional: true, find: { sel: "#start-game-cancel" },
      title: "Game details",
      text: "Starting a game opens this form for the team name, team size and game master. All of it is optional and can be filled in later. For now, close it.",
      hint: "Click Close on the Game Details form",
    },
    {
      ch: 1, page: "console", kind: "next", find: { sel: "#timer-section" },
      title: "The game clock",
      text: "This is the clock the players see on the guest display. Pause, reset and the plus and minus buttons all sit right here.",
    },
    {
      ch: 1, page: "console", kind: "click", find: { sel: ".clue-box", has: ".text-clue" },
      title: "Send a text hint",
      text: "Every tile on the clue board is a hint. Click a text tile and the words appear on the guest display, and the hint is logged.",
      hint: "Click the highlighted text hint",
    },
    {
      ch: 1, page: "console", kind: "click", find: { sel: ".clue-box", has: "img" },
      title: "Send an image hint",
      text: "Picture hints fill the guest display. Click an image tile to send it.",
      hint: "Click the highlighted image hint",
    },
    {
      ch: 1, page: "console", kind: "click", find: { sel: "#remove-hint-btn-id" },
      title: "Remove the hint",
      text: "Remove Hint clears whatever the players are looking at and puts the clock back on their screen.",
      hint: "Click Remove Hint",
    },
    {
      ch: 1, page: "console", kind: "click", find: { sel: "#add" },
      title: "Add a minute",
      text: "Give a struggling team a goodwill minute. The clock jumps on the console and on the guest display.",
      hint: "Click the highlighted +1 button",
    },
    {
      ch: 1, page: "console", kind: "click", find: { sel: ".btn-stop" },
      title: "Stop the game",
      text: "When the team is out, press Stop. The clock freezes and the players see their escape time.",
      hint: "Click the highlighted Stop button",
    },
    {
      ch: 1, page: "console", kind: "next", find: { sel: "#resume-bar" },
      title: "Saved as Escaped",
      text: "Stop saves the game as Escaped straight away, with no question asked. Resume session here is the undo if Stop was a mistake. You will see this game on the leaderboard at the end of the tour.",
    },
    // 3 Cameras and relays
    {
      ch: 2, page: "console", kind: "next", find: { sel: "#camera-grid" },
      title: "The camera wall",
      text: "Every camera in the room, live, on the same screen as the clock. In this demo the pictures are simulated; at a real venue each tile is live video.",
    },
    {
      ch: 2, page: "console", kind: "click", find: { sel: "#ptz-pad" }, on: ["pointerdown", "click"],
      title: "Steer a camera",
      text: "The pad turns the selected camera up, down, left and right, and the centre button recentres it.",
      hint: "Press any arrow on the pad",
    },
    {
      ch: 2, page: "console", kind: "click", find: { sel: ".relay-chip", text: "Brass cabinet" },
      title: "Release a lock",
      text: "The bar along the bottom has one button for every lock and door in the room. Press Brass cabinet to release that lock from here.",
      hint: "Click Brass cabinet on the relay bar",
    },
    {
      ch: 2, page: "console", kind: "click", find: { sel: ".relay-chip", text: "Glasshouse door" },
      title: "Open a door",
      text: "Doors work the same way. Press Glasshouse door to open it.",
      hint: "Click Glasshouse door on the relay bar",
    },
    // 4 Command centre
    {
      ch: 3, page: "command", kind: "next", find: { sel: ".cc-room" },
      title: "Every room at once",
      text: "The command centre puts all your rooms on one screen, each with its own clock, cameras and hints. One person can watch a whole venue. This panel is one room; the others sit beside it.",
    },
    {
      ch: 3, page: "command", kind: "next", find: { sel: ".cc-display" },
      title: "The guest display, mirrored",
      text: "This small screen is a live copy of what that room's players see right now, so you can check a hint landed without walking over.",
    },
    // 5 Leaderboard
    {
      ch: 4, page: "leaderboard", kind: "next", find: { sel: "#leaderboard-rows tr" },
      title: "Your game is on the record",
      text: "Every finished game is saved here with its team, time and hints used. The game you just stopped should be near the top, saved as Escaped.",
    },
    {
      ch: 4, page: "leaderboard", kind: "next", find: { sel: "#leaderboard-export" },
      title: "Export to a workbook",
      text: "Export saves all of this as a styled Excel workbook, with a Summary sheet and a Most Used Clues sheet. We will not press it for you, because it downloads a file. Try it yourself after the tour.",
      last: true,
    },
  ];

  function chapterCounts(steps) {
    var counts = CHAPTERS.map(function () { return 0; });
    (steps || STEPS).forEach(function (s) { counts[s.ch]++; });
    return counts;
  }

  function parseParams(search) {
    var v = null;
    try { v = new URLSearchParams(search || "").get("tour"); } catch (e) { v = null; }
    return v === "1" ? "restart" : v === "0" ? "off" : null;
  }

  function clampStep(n, total) {
    n = Number(n);
    if (!isFinite(n) || n < 0) return 0;
    return Math.min(Math.floor(n), total - 1);
  }

  function parseStored(raw, total) {
    if (!raw) return null;
    try {
      var o = JSON.parse(raw);
      if (!o || (o.status !== "active" && o.status !== "skipped" && o.status !== "done")) return null;
      return { status: o.status, step: clampStep(o.step, total) };
    } catch (e) {
      return null;
    }
  }

  // What the tour does when a page loads. status "active" shows the card;
  // anything else shows only the small Guided tour button.
  function initialState(stored, search, total) {
    var param = parseParams(search);
    if (param === "restart") return { status: "active", step: 0 };
    if (param === "off") return { status: "skipped", step: stored ? stored.step : 0 };
    if (!stored) return { status: "active", step: 0 };
    return { status: stored.status, step: clampStep(stored.step, total) };
  }

  // The Guided tour button: resume where the visitor left off, or start over
  // once the tour has finished.
  function resumeState(state, total) {
    if (state.status === "done") return { status: "active", step: 0 };
    return { status: "active", step: clampStep(state.step, total) };
  }

  function pageKeyFor(pathname) {
    var p = String(pathname || "").toLowerCase();
    if (p.endsWith("/rooms.html")) return "rooms";
    if (p.endsWith("/command.html")) return "command";
    if (p.endsWith("/leaderboard.html")) return "leaderboard";
    if (p === "/" || p.endsWith("/index.html")) return "console";
    return null;
  }

  function stepAt(i) { return STEPS[clampStep(i, STEPS.length)]; }

  // Does the visitor's page satisfy the step? Console steps also need the
  // demo room, since the tour talks about its clue board and relays.
  function pageMatches(step, pageKey, search) {
    if (step.page !== pageKey) return false;
    if (pageKey === "console") {
      var room = null;
      try { room = new URLSearchParams(search || "").get("room"); } catch (e) { room = null; }
      return room === DEMO_ROOM;
    }
    return true;
  }

  function overlapArea(a, b) {
    var w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
    var h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    return w > 0 && h > 0 ? w * h : 0;
  }

  function rect(left, top, width, height) {
    return { left: left, top: top, right: left + width, bottom: top + height, width: width, height: height };
  }

  // Where the step card goes. target and avoid are {left,top,right,bottom}
  // rects in viewport pixels; size is {width,height} of the card. Prefers
  // right, left, below, above of the target; takes the first spot that fits
  // the viewport without touching the target (plus a ring margin) or anything
  // in avoid. If none does, the least-overlapping spot, trying viewport
  // corners too. Returns {left, top, side}.
  function placeCard(target, size, viewport, avoid, opts) {
    opts = opts || {};
    var gap = opts.gap == null ? 22 : opts.gap;
    var margin = opts.margin == null ? 12 : opts.margin;
    var ring = 12;
    var W = viewport.width, H = viewport.height;
    var cw = size.width, ch = size.height;
    var clampX = function (x) { return Math.max(margin, Math.min(x, W - cw - margin)); };
    var clampY = function (y) { return Math.max(margin, Math.min(y, H - ch - margin)); };
    var cx = (target.left + target.right) / 2, cy = (target.top + target.bottom) / 2;
    var cands = [
      { side: "right", left: target.right + gap, top: clampY(cy - ch / 2) },
      { side: "left", left: target.left - gap - cw, top: clampY(cy - ch / 2) },
      { side: "below", left: clampX(cx - cw / 2), top: target.bottom + gap },
      { side: "above", left: clampX(cx - cw / 2), top: target.top - gap - ch },
    ];
    var inflated = rect(target.left - ring, target.top - ring, target.right - target.left + ring * 2, target.bottom - target.top + ring * 2);
    var blockers = [inflated].concat(avoid || []);
    function fits(c) {
      return c.left >= margin - 0.5 && c.top >= margin - 0.5 && c.left + cw <= W - margin + 0.5 && c.top + ch <= H - margin + 0.5;
    }
    function cost(c) {
      var r = rect(c.left, c.top, cw, ch);
      var area = 0;
      blockers.forEach(function (b) { area += overlapArea(r, b); });
      return area;
    }
    for (var i = 0; i < cands.length; i++) {
      if (fits(cands[i]) && cost(cands[i]) === 0) return { left: Math.round(cands[i].left), top: Math.round(cands[i].top), side: cands[i].side };
    }
    var corners = [
      { side: "corner", left: W - cw - margin, top: H - ch - margin },
      { side: "corner", left: margin, top: H - ch - margin },
      { side: "corner", left: W - cw - margin, top: margin },
      { side: "corner", left: margin, top: margin },
    ];
    var best = null, bestCost = Infinity;
    cands.concat(corners).forEach(function (c) {
      var k = { side: c.side, left: clampX(c.left), top: clampY(c.top) };
      var v = cost(k);
      if (v < bestCost) { bestCost = v; best = k; }
    });
    return { left: Math.round(best.left), top: Math.round(best.top), side: best.side };
  }

  // ---------------------------------------------------------------------------
  // Browser part
  // ---------------------------------------------------------------------------

  var CSS = [
    ".sgt-spot{position:fixed;z-index:2147483000;pointer-events:none;border-radius:10px;box-shadow:0 0 0 9999px rgba(8,6,4,.78);transition:left .25s,top .25s,width .25s,height .25s}",
    ".sgt-spot.sgt-wash{box-shadow:0 0 0 9999px rgba(8,6,4,.7)}",
    ".sgt-ring{position:fixed;z-index:2147483010;pointer-events:none;border-radius:12px;border:4px solid #ffd400;box-shadow:0 0 0 3px #000,0 0 18px 6px rgba(255,212,0,.85);animation:sgt-pulse 1.3s ease-in-out infinite}",
    "@keyframes sgt-pulse{0%,100%{box-shadow:0 0 0 3px #000,0 0 10px 3px rgba(255,212,0,.7);transform:scale(1)}50%{box-shadow:0 0 0 3px #000,0 0 30px 12px rgba(255,212,0,1);transform:scale(1.02)}}",
    ".sgt-card{position:fixed;z-index:2147483100;box-sizing:border-box;width:400px;max-width:calc(100vw - 24px);max-height:calc(100vh - 24px);overflow:auto;background:#fff;color:#111;border:4px solid #ffd400;border-radius:14px;box-shadow:0 10px 40px rgba(0,0,0,.65);font:400 17px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;text-align:left}",
    ".sgt-card *{box-sizing:border-box}",
    ".sgt-head{background:#111;color:#fff;padding:10px 16px;display:flex;justify-content:space-between;align-items:baseline;gap:12px}",
    ".sgt-step{font:800 20px/1.2 system-ui,sans-serif;color:#ffd400}",
    ".sgt-chapter{font:600 16px/1.2 system-ui,sans-serif;color:#fff;text-align:right}",
    ".sgt-bar{height:8px;background:#ddd}.sgt-bar i{display:block;height:100%;background:#0a7d2c;transition:width .25s}",
    ".sgt-body{padding:14px 18px 6px}",
    ".sgt-title{margin:0 0 8px;font:800 24px/1.25 system-ui,sans-serif;color:#000}",
    ".sgt-text{margin:0 0 10px;font-size:17px;line-height:1.5;color:#1a1a1a}",
    ".sgt-hint{margin:0 0 10px;padding:10px 12px;background:#fff3b0;border:2px solid #111;border-radius:8px;font:800 17px/1.35 system-ui,sans-serif;color:#000}",
    ".sgt-note{margin:0 0 10px;padding:10px 12px;background:#ffe0dd;border:2px solid #b3261e;border-radius:8px;font:600 16px/1.45 system-ui,sans-serif;color:#000}",
    ".sgt-done{margin:0 0 10px;padding:10px 12px;background:#c9f2d4;border:2px solid #0a7d2c;border-radius:8px;font:800 17px/1.35 system-ui,sans-serif;color:#000}",
    ".sgt-extra{display:inline-block;margin:0 0 10px;padding:12px 16px;min-height:48px;background:#fff;color:#000;border:3px solid #111;border-radius:10px;font:800 17px/1.2 system-ui,sans-serif;cursor:pointer;text-decoration:none}",
    ".sgt-extra:hover{background:#ffd400}",
    ".sgt-buttons{display:flex;gap:12px;padding:6px 18px 10px}",
    ".sgt-btn{flex:1;min-height:52px;padding:10px 14px;border-radius:10px;border:3px solid #111;font:800 19px/1.2 system-ui,sans-serif;cursor:pointer}",
    ".sgt-back{background:#fff;color:#000}.sgt-back:hover{background:#eee}",
    ".sgt-next{background:#ffd400;color:#000}.sgt-next:hover{background:#ffe55c}",
    ".sgt-next.sgt-skipstep{background:#fff;font-weight:700}",
    ".sgt-btn[disabled]{opacity:.4;cursor:default}",
    ".sgt-foot{padding:4px 18px 14px;text-align:center}",
    ".sgt-skip{background:none;border:0;padding:8px 10px;color:#00408f;font:700 17px/1.2 system-ui,sans-serif;text-decoration:underline;cursor:pointer}",
    ".sgt-card button:focus-visible,.sgt-card a:focus-visible,.sgt-fab:focus-visible{outline:4px solid #0057d9;outline-offset:2px}",
    ".sgt-fab{position:fixed;z-index:2147483200;left:0;top:calc(50% + 74px);writing-mode:vertical-rl;background:#ffd400;color:#000;border:2px solid #000;border-left:0;border-radius:0 8px 8px 0;padding:12px 6px;font:800 15px/1 system-ui,sans-serif;letter-spacing:.06em;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.5)}",
    ".sgt-fab:hover{background:#ffe55c}",
    "@media (prefers-reduced-motion: reduce){.sgt-ring{animation:none}.sgt-spot,.sgt-bar i{transition:none}}",
  ].join("\n");

  function boot(win) {
    var doc = win.document;
    if (!doc || win.__screengodTour) return;
    if (win.top !== win) return; // embedded console in the command centre
    var search = win.location.search;
    var pageKey = pageKeyFor(win.location.pathname);
    if (!pageKey) return;
    var sp = new URLSearchParams(search);
    if (sp.get("preview") === "1") return;
    win.__screengodTour = true;

    var total = STEPS.length;
    var reduced = !!(win.matchMedia && win.matchMedia("(prefers-reduced-motion: reduce)").matches);

    var store = {
      get: function () { try { return win.localStorage.getItem(STORAGE_KEY); } catch (e) { return null; } },
      set: function (s) { try { win.localStorage.setItem(STORAGE_KEY, JSON.stringify(s)); } catch (e) { /* storage blocked */ } },
    };

    var state = initialState(parseStored(store.get(), total), search, total);
    store.set(state);
    if (sp.has("tour")) {
      sp.delete("tour");
      var q = sp.toString();
      try { win.history.replaceState(null, "", win.location.pathname + (q ? "?" + q : "") + win.location.hash); } catch (e) { /* ignore */ }
    }

    var els = {};       // spot, ring, card, fab
    var cur = null;     // { index, target, doneAt, blocked, ... } for the shown step
    var timers = { poll: 0, advance: 0 };
    var popup = { calls: 0, handle: null, blocked: false };

    // Watch the pop-up that Start makes (control_section/displayWindow.js).
    var realOpen = win.open;
    win.open = function () {
      var handle = realOpen.apply(win, arguments);
      popup.calls++;
      popup.handle = handle;
      var isElectron = /Electron\//.test(win.navigator.userAgent);
      popup.blocked = !handle && !isElectron;
      return handle;
    };

    function save() { store.set(state); }

    function visible(el) {
      if (!el || !el.getBoundingClientRect) return false;
      var r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return false;
      var cs = win.getComputedStyle(el);
      return cs.visibility !== "hidden" && cs.display !== "none";
    }

    function resolve(step) {
      var f = step.find;
      var list = doc.querySelectorAll(f.sel);
      for (var i = 0; i < list.length; i++) {
        var el = list[i];
        if (el.closest("[data-sgt]")) continue;
        if (f.text) {
          var label = (el.textContent || "") + " " + (el.getAttribute("aria-label") || "") + " " + (el.title || "");
          if (label.indexOf(f.text) === -1) continue;
        }
        if (f.has && !el.querySelector(f.has)) continue;
        if (visible(el)) return el;
      }
      return null;
    }

    function h(tag, cls, text) {
      var e = doc.createElement(tag);
      if (cls) e.className = cls;
      if (text != null) e.textContent = text;
      return e;
    }

    function ensureStyle() {
      if (doc.getElementById("sgt-style")) return;
      var s = h("style");
      s.id = "sgt-style";
      s.textContent = CSS;
      doc.head.appendChild(s);
    }

    function clearUi() {
      ["spot", "ring", "card"].forEach(function (k) {
        if (els[k] && els[k].parentNode) els[k].parentNode.removeChild(els[k]);
        els[k] = null;
      });
    }

    function stopTimers() {
      clearInterval(timers.poll);
      clearTimeout(timers.advance);
      timers.poll = 0;
      timers.advance = 0;
    }

    // ---- the small Guided tour button ----
    function showFab() {
      if (els.fab) return;
      var b = h("button", "sgt-fab", "Guided tour");
      b.type = "button";
      b.setAttribute("data-sgt", "1");
      b.setAttribute("aria-label", "Guided tour: start or resume");
      b.addEventListener("click", function () {
        state = resumeState(state, total);
        save();
        render();
      });
      doc.body.appendChild(b);
      els.fab = b;
    }
    function hideFab() {
      if (els.fab && els.fab.parentNode) els.fab.parentNode.removeChild(els.fab);
      els.fab = null;
    }

    // ---- navigation between steps ----
    function go(n) {
      state.step = clampStep(n, total);
      state.status = "active";
      save();
      render();
    }
    function finish(status) {
      state.status = status;
      save();
      render();
    }

    function advanceSoon(delay) {
      clearTimeout(timers.advance);
      var from = state.step;
      timers.advance = setTimeout(function () {
        if (state.status === "active" && state.step === from) {
          if (from >= total - 1) finish("done");
          else go(from + 1);
        }
      }, delay);
    }

    function markDone(message) {
      if (!cur || cur.done) return;
      cur.done = true;
      paintCard(message || "Done. Moving on.");
      // Save the next step right away: the click may be a link that leaves the page.
      if (state.step < total - 1) { state.step++; save(); state.step--; }
      advanceSoon(reduced ? 500 : 900);
    }

    // ---- drawing ----
    function build() {
      ensureStyle();
      if (!els.spot) {
        els.spot = h("div", "sgt-spot");
        els.spot.setAttribute("data-sgt", "1");
        els.ring = h("div", "sgt-ring");
        els.ring.setAttribute("data-sgt", "1");
        doc.body.appendChild(els.spot);
        doc.body.appendChild(els.ring);
      }
      if (!els.card) {
        els.card = h("div", "sgt-card");
        els.card.setAttribute("data-sgt", "1");
        els.card.setAttribute("role", "dialog");
        els.card.setAttribute("aria-live", "polite");
        els.card.setAttribute("aria-label", "Guided tour");
        doc.body.appendChild(els.card);
      }
    }

    function openGuestDisplay() {
      var url = "/secondWindow.html?room=" + encodeURIComponent(DEMO_ROOM);
      var w = win.open(url, "screengod-display-" + DEMO_ROOM, "popup,width=800,height=450");
      if (!w && !/Electron\//.test(win.navigator.userAgent)) {
        cur.blocked = true;
        paintCard();
      }
    }

    function paintCard(doneMessage) {
      if (!els.card || !cur) return;
      var step = STEPS[cur.index];
      var card = els.card;
      card.textContent = "";

      var head = h("div", "sgt-head");
      head.appendChild(h("span", "sgt-step", "Step " + (cur.index + 1) + " of " + total));
      head.appendChild(h("span", "sgt-chapter", "Chapter " + (step.ch + 1) + " of " + CHAPTERS.length + ": " + CHAPTERS[step.ch]));
      card.appendChild(head);
      var bar = h("div", "sgt-bar");
      var fill = h("i");
      fill.style.width = Math.round(((cur.index + 1) / total) * 100) + "%";
      bar.appendChild(fill);
      card.appendChild(bar);

      var body = h("div", "sgt-body");
      var actionable = step.kind === "click" || step.kind === "start";

      if (cur.mismatch) {
        var dest = PAGES[step.page];
        body.appendChild(h("h2", "sgt-title", "Next: " + step.title));
        body.appendChild(h("p", "sgt-text", "This step is on " + dest.name + ". Press the button to go there and carry on."));
        var go1 = h("a", "sgt-extra", "Go to " + dest.name);
        go1.href = dest.url;
        body.appendChild(go1);
      } else {
        body.appendChild(h("h2", "sgt-title", step.title));
        body.appendChild(h("p", "sgt-text", step.text));
        if (cur.missing) {
          body.appendChild(h("p", "sgt-note", "The highlighted control is not on screen right now, so there is nothing to point at. Press Next to carry on."));
        }
        if (doneMessage) body.appendChild(h("p", "sgt-done", doneMessage));
        else if (step.hint) body.appendChild(h("p", "sgt-hint", "Your turn: " + step.hint));
        if (cur.blocked) {
          body.appendChild(h("p", "sgt-note",
            "The guest display did not open. Your browser blocked the pop-up. Click the blocked-pop-up icon at the right of the address bar and choose Allow for this site, then press Start again. Or open the guest display yourself with the button below, then press Start."));
        }
        if (step.guestLink || cur.blocked) {
          var open = h("button", "sgt-extra", "Open the guest display");
          open.type = "button";
          open.addEventListener("click", openGuestDisplay);
          body.appendChild(open);
        }
      }
      card.appendChild(body);

      var btns = h("div", "sgt-buttons");
      var back = h("button", "sgt-btn sgt-back", "Back");
      back.type = "button";
      back.disabled = cur.index === 0;
      back.addEventListener("click", function () { go(cur.index - 1); });
      var next = h("button", "sgt-btn sgt-next");
      next.type = "button";
      var undoneAction = actionable && !cur.done && !cur.mismatch && !cur.missing;
      if (cur.mismatch) next.textContent = "Skip this step";
      else if (step.last) next.textContent = "Finish";
      else next.textContent = undoneAction ? "Skip this step" : "Next";
      if (undoneAction || cur.mismatch) next.classList.add("sgt-skipstep");
      next.addEventListener("click", function () {
        if (step.last) finish("done");
        else go(cur.index + 1);
      });
      btns.appendChild(back);
      btns.appendChild(next);
      card.appendChild(btns);

      var foot = h("div", "sgt-foot");
      var skip = h("button", "sgt-skip", step.last ? "Restart the tour" : "Skip tour");
      skip.type = "button";
      skip.addEventListener("click", function () {
        if (step.last) { state.step = 0; go(0); } else finish("skipped");
      });
      foot.appendChild(skip);
      card.appendChild(foot);
      layout();
    }

    function badgeRect() {
      var out = [];
      var b = doc.getElementById(BADGE_ID);
      if (b) { var r = b.getBoundingClientRect(); out.push(rect(r.left - 6, r.top - 6, r.width + 12, r.height + 12)); }
      if (els.fab) { var f = els.fab.getBoundingClientRect(); out.push(rect(f.left, f.top - 6, f.width + 6, f.height + 12)); }
      return out;
    }

    function layout() {
      if (!els.card || !cur) return;
      var vw = win.innerWidth || doc.documentElement.clientWidth;
      var vh = win.innerHeight || doc.documentElement.clientHeight;
      var cr = els.card.getBoundingClientRect();
      var size = { width: cr.width, height: cr.height };
      var avoid = badgeRect();
      var t = cur.target;
      if (t && doc.contains(t) && visible(t)) {
        var r = t.getBoundingClientRect();
        var pad = 8;
        var box = { left: Math.max(0, r.left - pad), top: Math.max(0, r.top - pad), right: Math.min(vw, r.right + pad), bottom: Math.min(vh, r.bottom + pad) };
        [els.spot, els.ring].forEach(function (e) {
          e.style.display = "block";
          e.style.left = box.left + "px";
          e.style.top = box.top + "px";
          e.style.width = box.right - box.left + "px";
          e.style.height = box.bottom - box.top + "px";
        });
        var pos = placeCard(box, size, { width: vw, height: vh }, avoid);
        els.card.style.left = pos.left + "px";
        els.card.style.top = pos.top + "px";
      } else {
        // Nothing to point at: dim the page lightly and centre the card.
        els.ring.style.display = "none";
        els.spot.style.display = "block";
        els.spot.style.left = "50%"; els.spot.style.top = "50%"; els.spot.style.width = "0"; els.spot.style.height = "0";
        els.card.style.left = Math.max(12, (vw - size.width) / 2) + "px";
        els.card.style.top = Math.max(12, (vh - size.height) / 2) + "px";
      }
    }

    function keepInView(t) {
      var r = t.getBoundingClientRect();
      var vh = win.innerHeight;
      if (r.top < 70 || r.bottom > vh - 20) {
        try { t.scrollIntoView({ block: "center", inline: "nearest", behavior: reduced ? "auto" : "smooth" }); } catch (e) { t.scrollIntoView(); }
      }
    }

    // Poll: targets are rebuilt by the pages (relay chips, camera tiles), may
    // appear late, and move when things scroll or resize.
    function poll() {
      if (!cur || state.status !== "active") return;
      var step = STEPS[cur.index];
      if (cur.mismatch) return;
      var t = resolve(step);
      if (t !== cur.target) {
        cur.target = t;
        if (t) { cur.missing = false; keepInView(t); }
      }
      if (!t && step.optional && !cur.done && Date.now() - cur.since > 1500) {
        markDone("Nothing to do here. Moving on.");
        return;
      }
      if (!t && !cur.missing && Date.now() - cur.since > 4000) {
        cur.missing = true;
        paintCard();
      } else if (t && cur.missing) {
        cur.missing = false;
        paintCard();
      }
      if (t) {
        var r = t.getBoundingClientRect();
        var key = [r.left, r.top, r.width, r.height].join(",");
        if (key !== cur.rectKey) { cur.rectKey = key; layout(); }
      }
      if (step.kind === "start") watchStart();
    }

    // Start: the pop-up either opened, or a browser blocked it.
    function watchStart() {
      if (cur.done) return;
      if (!cur.startAt) {
        // A game is already running (Start is disabled): nothing to press, so
        // the step must not wait for a click that cannot happen.
        var startBtn = doc.querySelector(".btn-start");
        if (startBtn && startBtn.disabled && Date.now() - cur.since > 1200) {
          markDone("A game is already running in this room, so you can carry on.");
        }
        return;
      }
      var elapsed = Date.now() - cur.startAt;
      var timerEl = doc.getElementById("timer");
      var clockMoved = timerEl && cur.timerText != null && timerEl.textContent !== cur.timerText;
      var blocked = popup.calls > cur.callsAtClick && (popup.blocked || (popup.handle && popup.handle.closed && elapsed > 1500));
      if (blocked) {
        if (!cur.blocked) { cur.blocked = true; paintCard(); }
        return;
      }
      if (clockMoved) { markDone("The game has started."); return; }
      if (elapsed > 3000 && popup.calls > cur.callsAtClick) markDone("The guest display is open and the game is starting.");
      else if (elapsed > 3000 && popup.calls === cur.callsAtClick) markDone("A guest display was already connected, so the game is starting.");
    }

    function onAction(e) {
      if (!cur || state.status !== "active" || cur.mismatch || cur.done) return;
      var step = STEPS[cur.index];
      if (step.kind !== "click" && step.kind !== "start") return;
      var on = step.on || ["click"];
      if (on.indexOf(e.type) === -1) return;
      var t = cur.target || resolve(step);
      if (!t || !t.contains(e.target)) return;
      if (e.target.closest && e.target.closest("[data-sgt]")) return;
      if (step.kind === "start") {
        cur.blocked = false;
        cur.startAt = Date.now();
        cur.callsAtClick = popup.calls;
        var timerEl = doc.getElementById("timer");
        cur.timerText = timerEl ? timerEl.textContent : null;
        return;
      }
      markDone();
    }

    function render() {
      stopTimers();
      clearUi();
      if (state.status !== "active") {
        cur = null;
        showFab();
        return;
      }
      showFab();
      build();
      var step = STEPS[state.step];
      cur = {
        index: state.step, target: null, since: Date.now(), done: false, missing: false, blocked: false,
        mismatch: !pageMatches(step, pageKey, win.location.search),
        rectKey: "", startAt: 0, callsAtClick: 0, timerText: null,
      };
      paintCard();
      if (!cur.mismatch) {
        cur.target = resolve(step);
        if (cur.target) keepInView(cur.target);
        layout();
        timers.poll = setInterval(poll, 250);
      } else {
        layout();
      }
    }

    doc.addEventListener("click", onAction, true);
    doc.addEventListener("pointerdown", onAction, true);
    win.addEventListener("resize", function () { layout(); });
    win.addEventListener("scroll", function () { layout(); }, true);
    render();
  }

  return {
    STORAGE_KEY: STORAGE_KEY,
    DEMO_ROOM: DEMO_ROOM,
    CHAPTERS: CHAPTERS,
    PAGES: PAGES,
    STEPS: STEPS,
    chapterCounts: chapterCounts,
    parseParams: parseParams,
    parseStored: parseStored,
    initialState: initialState,
    resumeState: resumeState,
    pageKeyFor: pageKeyFor,
    pageMatches: pageMatches,
    stepAt: stepAt,
    clampStep: clampStep,
    placeCard: placeCard,
    boot: boot,
  };
});
