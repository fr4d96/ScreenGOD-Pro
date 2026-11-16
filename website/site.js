/* ScreenGOD site. No network requests, no dependencies. */
(function () {
  'use strict';

  /* The only place the contact address is set; every "Request a free live demo" button is built from it. */
  var CONTACT_EMAIL = 'fredlwj96@gmail.com';

  var SUBJECT = 'ScreenGOD live demo request';
  var BODY = 'Hello,\n\nI would like a live demo of ScreenGOD.\n\nVenue size (number of rooms):\n';

  var mailto = 'mailto:' + CONTACT_EMAIL + '?subject=' + encodeURIComponent(SUBJECT) + '&body=' + encodeURIComponent(BODY);
  var buttons = document.querySelectorAll('#contact-link, [data-mailto]');
  for (var i = 0; i < buttons.length; i++) buttons[i].setAttribute('href', mailto);

  var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var hasIO = 'IntersectionObserver' in window;
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };

  function fmt(sec) {
    sec = Math.max(0, Math.round(sec));
    var m = Math.floor(sec / 60), s = sec % 60;
    return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
  }

  /* Scroll reveal with stagger */
  var groups = new Map();
  $$('.rv').forEach(function (el) {
    var p = el.parentElement, n = groups.get(p) || 0;
    groups.set(p, n + 1);
    el.style.setProperty('--d', Math.min(n * 0.09, 0.5) + 's');
  });
  if (hasIO && !reduced) {
    var rio = new IntersectionObserver(function (es) {
      es.forEach(function (e) { if (e.isIntersecting) { e.target.classList.add('in'); rio.unobserve(e.target); } });
    }, { threshold: 0.14, rootMargin: '0px 0px -6% 0px' });
    $$('.rv').forEach(function (el) { rio.observe(el); });
  } else {
    $$('.rv').forEach(function (el) { el.classList.add('in'); });
  }

  /* The hero is never left waiting on an observer: show it straight away. */
  $$('#top .rv').forEach(function (el) { el.classList.add('in'); });
  $$('#top .anim').forEach(function (el) { el.classList.add('live'); });

  /* Run animation only while on screen */
  if (hasIO && !reduced) {
    var lio = new IntersectionObserver(function (es) {
      es.forEach(function (e) { e.target.classList.toggle('live', e.isIntersecting); });
    }, { rootMargin: '80px 0px' });
    $$('.anim').forEach(function (el) { lio.observe(el); });
  }

  /* Safety net for embedded browsers whose observers never fire: reveal what is on screen. */
  function sweep() {
    $$('.rv:not(.in)').forEach(function (el) {
      var r = el.getBoundingClientRect();
      if (r.bottom > 0 && r.top < window.innerHeight) el.classList.add('in');
    });
    $$('.anim:not(.live)').forEach(function (el) {
      var r = el.getBoundingClientRect();
      if (r.bottom > 0 && r.top < window.innerHeight) el.classList.add('live');
    });
  }
  if (hasIO && !reduced) setTimeout(sweep, 1200);

  /* Header, progress line, timeline rail, hero parallax: one rAF-throttled scroll handler */
  var bar = $('#bar'), prog = $('.progress i'), rail = $('#railFill'), tl = $('#tl'), con = $('.hv .console');
  var ticking = false;
  function onScroll() {
    ticking = false;
    var y = window.pageYOffset || document.documentElement.scrollTop;
    var max = document.documentElement.scrollHeight - window.innerHeight;
    if (bar) bar.classList.toggle('scrolled', y > 24);
    if (prog) prog.style.transform = 'scaleX(' + (max > 0 ? Math.min(1, y / max) : 0) + ')';
    if (rail && tl && !reduced) {
      var r = tl.getBoundingClientRect();
      var p = (window.innerHeight * 0.62 - r.top) / r.height;
      rail.style.transform = 'scaleY(' + Math.max(0, Math.min(1, p)) + ')';
    }
    if (con && !reduced && y < 1400) con.style.transform = 'translate3d(0,' + (y * -0.07).toFixed(1) + 'px,0)';
  }
  function req() {
    if (!ticking) { ticking = true; window.requestAnimationFrame(onScroll); }
    if (hasIO && !reduced) setTimeout(sweep, 400);
  }
  window.addEventListener('scroll', req, { passive: true });
  window.addEventListener('resize', req);
  onScroll();

  /* Cursor-following highlight on tiles */
  $$('.spot').forEach(function (t) {
    t.addEventListener('pointermove', function (e) {
      var r = t.getBoundingClientRect();
      t.style.setProperty('--mx', (e.clientX - r.left) + 'px');
      t.style.setProperty('--my', (e.clientY - r.top) + 'px');
    });
  });

  if (reduced) return; /* static, readable equivalents stay as written in the HTML */

  /* Ticking clocks in the bento and the diagram (only while visible) */
  var clocks = $$('.tick[data-clock]').map(function (el) {
    return { el: el, start: +el.getAttribute('data-clock'), t: 0, host: el.closest('.anim') };
  });
  setInterval(function () {
    clocks.forEach(function (c) {
      if (c.host && !c.host.classList.contains('live')) return;
      c.t = (c.t + 1) % c.start;
      c.el.textContent = fmt(c.start - c.t);
    });
  }, 1000);

  /* Hero: a game in progress, looping */
  var hClock = $('#hClock'), hG = $('#hGClock'), hHint = $('#hHint'), hChip = $('#hChip'), hLock = $('#hLock'),
      hState = $('#hState'), hStart = $('#hStart'), hGH = hHint && hHint.parentNode;
  var rooms = $$('.hr').map(function (el) { return { el: el, start: +el.getAttribute('data-start') }; });
  var HINT = 'Read the spines in order.';
  var LOOP = 18, t = 0, typer = null;

  function setClock(sec) { var s = fmt(sec); hClock.textContent = s; hG.textContent = s; }
  function typeHint() {
    var n = 0;
    hGH.classList.remove('clearing');
    clearInterval(typer);
    typer = setInterval(function () {
      n++; hHint.textContent = HINT.slice(0, n);
      if (n >= HINT.length) clearInterval(typer);
    }, 55);
  }
  function reset() {
    clearInterval(typer);
    setClock(3600);
    hHint.textContent = '';
    hGH.classList.remove('clearing');
    hState.textContent = 'Ready'; hState.classList.add('ready');
    hChip.setAttribute('data-on', '0'); hLock.classList.add('locked');
    rooms.forEach(function (r) { r.el.textContent = fmt(r.start); });
  }
  function step() {
    if (!con.classList.contains('live')) return;
    t = (t + 1) % LOOP;
    if (t === 0) { reset(); return; }
    if (t === 1) {
      hState.textContent = 'Running'; hState.classList.remove('ready');
      hStart.classList.remove('press'); void hStart.offsetWidth; hStart.classList.add('press');
    }
    if (t >= 1) setClock(3600 - (t - 1));
    rooms.forEach(function (r) { r.el.textContent = fmt(r.start - t); });
    if (t === 4) typeHint();
    if (t === 10) { hGH.classList.add('clearing'); }
    if (t === 11) { clearInterval(typer); hHint.textContent = ''; }
    if (t === 12) { hChip.setAttribute('data-on', '1'); hLock.classList.remove('locked'); }
  }
  if (con && hClock) { reset(); setInterval(step, 1000); }
}());
