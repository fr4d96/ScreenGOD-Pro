// Phone shell: the floating tab bar, plus the small touches that make the
// installed home-screen app feel like an app rather than a web page.
// Styled by styles/mobile.css, which keeps all of it hidden above 599px, so
// the Electron console on the venue PC is unaffected.
//
// Plain script, no module: every page that loads it is a classic-script page.
(function () {
  "use strict";

  var PHONE = window.matchMedia("(max-width: 599px)");
  var STANDALONE =
    window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
  var LAST_ROOM_KEY = "sg.lastConsoleRoom";

  function store(fn) {
    try {
      return fn(window.localStorage);
    } catch (e) {
      return null; // private mode, blocked storage: the bar still works
    }
  }

  // ---- remember which room's console was open last -----------------------
  // The Console tab goes back to it, the way a phone app reopens where you
  // were, instead of to whichever room happens to be active on the server.
  var path = location.pathname.replace(/\/+$/, "") || "/index.html";
  var page = path === "" || path === "/" ? "index.html" : path.split("/").pop();
  if (page === "index.html") {
    var current = new URLSearchParams(location.search).get("room");
    if (current) store(function (s) { s.setItem(LAST_ROOM_KEY, current); });
  }

  function consoleHref() {
    var room = store(function (s) { return s.getItem(LAST_ROOM_KEY); });
    return room ? "/index.html?room=" + encodeURIComponent(room) : "/index.html";
  }

  // ---- the tab bar ---------------------------------------------------------
  // Icons are inline so the bar works offline-from-cache and needs no font.
  var ICONS = {
    rooms:
      '<path d="M3 10.5 12 4l9 6.5"/><path d="M5 9.5V20h14V9.5"/><path d="M10 20v-5h4v5"/>',
    console:
      '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/><circle cx="12" cy="10" r="2.2"/>',
    command:
      '<rect x="3" y="3" width="7.5" height="7.5" rx="1.5"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="1.5"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="1.5"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.5"/>',
    leaderboard:
      '<path d="M8 21h8M12 17v4"/><path d="M7 4h10v5a5 5 0 0 1-10 0z"/><path d="M17 6h3v1.5A3.5 3.5 0 0 1 16.6 11M7 6H4v1.5A3.5 3.5 0 0 0 7.4 11"/>',
    inventory:
      '<path d="M21 8 12 3 3 8v8l9 5 9-5z"/><path d="M3 8l9 5 9-5M12 13v8"/>',
  };

  var TABS = [
    { id: "rooms", label: "Rooms", page: "rooms.html", href: function () { return "/rooms.html"; } },
    { id: "console", label: "Console", page: "index.html", href: consoleHref },
    { id: "command", label: "Command", page: "command.html", href: function () { return "/command.html"; } },
    { id: "leaderboard", label: "Scores", page: "leaderboard.html", href: function () { return "/leaderboard.html"; } },
    { id: "inventory", label: "Inventory", page: "inventory.html", href: function () { return "/inventory.html"; } },
  ];

  // Carry an access token across tabs. Behind ACCESS_TOKEN the link that was
  // shared is ...?token=..., and a tab that dropped it would land on login.
  var token = new URLSearchParams(location.search).get("token");
  function withToken(href) {
    if (!token) return href;
    return href + (href.indexOf("?") === -1 ? "?" : "&") + "token=" + encodeURIComponent(token);
  }

  function buildBar() {
    var nav = document.createElement("nav");
    nav.className = "sg-tab-bar";
    nav.setAttribute("aria-label", "Pages");

    TABS.forEach(function (tab) {
      var a = document.createElement("a");
      a.className = "sg-tab";
      a.href = withToken(tab.href());
      a.innerHTML =
        '<svg viewBox="0 0 24 24" aria-hidden="true">' + ICONS[tab.id] + "</svg><span>" + tab.label + "</span>";
      if (tab.page === page) {
        a.setAttribute("aria-current", "page");
        // Tapping the tab you are on goes back to the top, as on iOS.
        a.addEventListener("click", function (event) {
          event.preventDefault();
          window.scrollTo({ top: 0, behavior: "smooth" });
        });
      }
      nav.appendChild(a);
    });

    document.body.appendChild(nav);
  }

  // ---- hide the bar while typing -------------------------------------------
  // On a phone the keyboard takes half the screen; the bar would sit on top of
  // it and cover the field being typed into.
  function isTextField(el) {
    if (!el) return false;
    if (el.isContentEditable) return true;
    if (el.tagName === "TEXTAREA") return true;
    if (el.tagName !== "INPUT") return false;
    return !/^(checkbox|radio|range|button|submit|reset|color|file)$/i.test(el.type);
  }

  document.addEventListener("focusin", function (event) {
    if (isTextField(event.target)) document.body.classList.add("sg-typing");
  });
  document.addEventListener("focusout", function () {
    // Focus can move straight from one field to the next.
    setTimeout(function () {
      if (!isTextField(document.activeElement)) document.body.classList.remove("sg-typing");
    }, 0);
  });

  // iOS only applies :active to elements with a touch listener somewhere above
  // them; a passive one on the document is enough and costs nothing.
  document.addEventListener("touchstart", function () {}, { passive: true });

  // ---- installed app only ----------------------------------------------------
  if (STANDALONE) {
    // No whole-page pinch zoom: it strands the operator in a half-zoomed
    // console with no browser chrome to reset it. touch-action in mobile.css
    // stops double-tap zoom; these WebKit gesture events are the pinch.
    ["gesturestart", "gesturechange"].forEach(function (type) {
      document.addEventListener(type, function (event) {
        if (PHONE.matches) event.preventDefault();
      });
    });

    initPullToRefresh();
  }

  // Pull down at the top of the page to reload it. The installed app has no
  // reload button, and the console is useless with a dropped WebSocket.
  function initPullToRefresh() {
    var THRESHOLD = 80;
    var startY = null;
    var pulled = 0;
    var indicator = null;

    function scrollTop() {
      return window.scrollY || document.documentElement.scrollTop || 0;
    }

    // Never start a pull from something that scrolls or drags on its own.
    function blocked(target) {
      return (
        isTextField(target) ||
        (target.closest &&
          target.closest(
            "dialog, [role=dialog], .popup, .modal, video, canvas, input[type=range], .ptz-pad, .clue-section"
          ))
      );
    }

    function ensureIndicator() {
      if (indicator) return indicator;
      indicator = document.createElement("div");
      indicator.className = "sg-ptr";
      indicator.setAttribute("aria-hidden", "true");
      indicator.innerHTML =
        '<svg viewBox="0 0 24 24"><path d="M12 5v12M6 11l6 6 6-6"/></svg>';
      document.body.appendChild(indicator);
      return indicator;
    }

    function paint() {
      var el = ensureIndicator();
      var travel = Math.min(pulled, THRESHOLD * 1.4);
      el.style.transform = "translateY(" + (travel - 60) + "px)";
      el.style.opacity = String(Math.min(1, travel / THRESHOLD));
      el.classList.toggle("is-armed", pulled >= THRESHOLD);
    }

    function reset() {
      startY = null;
      pulled = 0;
      if (indicator) {
        indicator.style.transition = "transform 200ms ease, opacity 200ms ease";
        indicator.style.transform = "translateY(-60px)";
        indicator.style.opacity = "0";
        setTimeout(function () {
          if (indicator) indicator.style.transition = "";
        }, 220);
      }
    }

    document.addEventListener(
      "touchstart",
      function (event) {
        if (!PHONE.matches || event.touches.length !== 1) return;
        if (scrollTop() > 0 || blocked(event.target)) return;
        startY = event.touches[0].clientY;
        pulled = 0;
      },
      { passive: true }
    );

    document.addEventListener(
      "touchmove",
      function (event) {
        if (startY === null) return;
        var dy = event.touches[0].clientY - startY;
        if (dy <= 0 || scrollTop() > 0) {
          reset();
          return;
        }
        pulled = dy * 0.5; // resistance, so it reads as a deliberate pull
        paint();
      },
      { passive: true }
    );

    document.addEventListener("touchend", function () {
      if (startY === null) return;
      if (pulled >= THRESHOLD) {
        var el = ensureIndicator();
        el.classList.remove("is-armed");
        el.classList.add("is-loading");
        el.style.transform = "translateY(0)";
        el.style.opacity = "1";
        location.reload();
        return;
      }
      reset();
    });

    document.addEventListener("touchcancel", reset);
  }

  if (document.body) buildBar();
  else document.addEventListener("DOMContentLoaded", buildBar);
})();
