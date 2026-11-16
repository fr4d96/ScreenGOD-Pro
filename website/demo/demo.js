/* ScreenGOD interactive demo.
   A simulation: the screens use the product's own markup and stylesheets (see styles/), the behaviour is written
   here. All state lives in this page. Nothing is fetched, nothing is sent anywhere. */
(function () {
  'use strict';

  var D = window.SGD_DATA;
  var REDUCED = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  var DURATION = 3600;
  var REF_DATE = '2026-11-15';
  var STAFF_IDS = ['S001', 'S002', 'S003'];

  /* ---------- helpers ---------- */
  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  function fmt(sec) { sec = Math.max(0, Math.round(sec)); return pad(Math.floor(sec / 60)) + ':' + pad(sec % 60); }
  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function setText(node, v) { if (node && node.textContent !== v) node.textContent = v; }
  function tog(node, cls, on) { if (node && node.classList.contains(cls) !== !!on) node.classList.toggle(cls, !!on); }
  function nowStamp() { var d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()); }
  function plain(s) { return String(s).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(); }

  var toastTimer = 0;
  function toast(msg) {
    var t = $('#sgd-toast');
    t.textContent = msg || 'Not part of this demo';
    t.hidden = false;
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(function () { t.hidden = true; }, 2200);
  }

  /* ---------- state ---------- */
  function freshRoom() {
    return {
      started: false, running: false, finished: false, secs: DURATION, elapsed: 0, played: 0,
      team: '', size: '', gm: 0, hints: 0, history: [], histKey: 0,
      shown: null, seen: {}, disp: { kind: 'none', text: '', img: '' },
      released: {}, flags: { fire: false, struggling: false, nohints: false },
      sel: 0, main: 0, pan: {}, rec: {}, resume: false, order: null, mini: {},
      customText: '', cmdSection: null
    };
  }
  var S;
  function freshState() {
    return {
      view: 'rooms', from: 'rooms', room: 0, mine: null, r: D.rooms.map(freshRoom),
      descOpen: {}, lbRoom: '', lbPeriod: 'all', lbStaff: '', sheet: 'summary', modal: null, detailsFor: -1
    };
  }
  S = freshState();
  function R(i) { return S.r[i === undefined ? S.room : i]; }
  function inGame(r) { return r.started && !r.finished; }

  function log(r, kind, label, detail) {
    r.history.unshift({ kind: kind, label: label, detail: detail || '', clock: fmt(r.secs) });
    r.histKey++;
  }

  /* ---------- game logic ---------- */
  function startGame(ri, silent) {
    var r = R(ri);
    if (!inGame(r)) {
      var keepFlags = { fire: false, struggling: false, nohints: false };
      r.started = true; r.running = true; r.finished = false; r.secs = DURATION; r.elapsed = 0; r.played = 0; r.hints = 0;
      r.history = []; r.histKey++; r.shown = null; r.seen = {}; r.disp = { kind: 'none', text: '', img: '' };
      r.flags = keepFlags; r.resume = false; r.team = ''; r.size = '';
      if (S.mine && S.mine.room === ri) S.mine = null;
      log(r, 'game', 'Game started');
    }
    if (!silent) { S.room = ri; openDetails(ri); }
    paintAll();
  }
  function togglePause(ri) {
    var r = R(ri);
    if (!inGame(r)) return;
    r.running = !r.running;
    log(r, 'timer', r.running ? 'Timer started' : 'Timer paused');
    paintAll();
  }
  function addMinute(ri, d) {
    var r = R(ri);
    if (r.finished) return;
    r.secs = Math.max(0, Math.min(DURATION + 3600, r.secs + d * 60));
    if (!r.started && d !== 0) r.started = false;
    log(r, d > 0 ? 'time-add' : 'time-sub', d > 0 ? 'Time added' : 'Time removed', d > 0 ? '+1:00' : '−1:00');
    paintAll();
  }
  function resetClock(ri) {
    var r = R(ri);
    var wasRunning = inGame(r);
    var keepHist = r.history;
    var fresh = freshRoom();
    fresh.released = r.released; fresh.sel = r.sel; fresh.main = r.main; fresh.pan = r.pan; fresh.order = r.order; fresh.cmdSection = r.cmdSection;
    S.r[ri] = fresh;
    fresh.history = keepHist; fresh.histKey = r.histKey + 1;
    if (S.mine && S.mine.room === ri && r.resume) S.mine = S.mine;
    if (wasRunning || r.finished) log(fresh, 'timer', 'Timer reset');
    paintAll();
  }
  function stopGame(ri) {
    var r = R(ri);
    if (!inGame(r)) return;
    r.running = false; r.finished = true;
    r.elapsed = Math.max(1, r.played);
    log(r, 'game', 'Game stopped');
    r.resume = true;
    S.mine = {
      team: r.team || 'Your team', room: ri, secs: r.elapsed, hints: r.hints,
      staff: D.staff[r.gm], when: nowStamp(), mine: true
    };
    paintAll();
  }
  function resumeGame(ri) {
    var r = R(ri);
    if (!r.finished) return;
    r.finished = false; r.running = true; r.resume = false;
    if (S.mine && S.mine.room === ri) S.mine = null;
    paintAll();
  }
  function clueByKey(ri, key) {
    var out = null;
    D.rooms[ri].containers.forEach(function (c) { c.clues.forEach(function (q, k) { if (c.id + ':' + k === key) out = { c: c, q: q, k: k }; }); });
    return out;
  }
  function showHint(ri, key) {
    var r = R(ri), f = clueByKey(ri, key);
    if (!f) return;
    if (r.shown === key) { clearHint(ri); return; }
    r.shown = key; r.seen[key] = true;
    if (f.q.i) r.disp = { kind: 'image', text: '', img: f.q.i };
    else r.disp = { kind: 'text', text: f.q.t, img: '' };
    if (inGame(r)) r.hints++;
    log(r, 'hint', 'Hint shown', f.q.i ? f.q.alt : f.q.t);
    paintAll();
  }
  function clearHint(ri) {
    var r = R(ri);
    if (r.shown) {
      var f = clueByKey(ri, r.shown);
      log(r, 'hint-off', 'Hint cleared', f ? (f.q.i ? f.q.alt : f.q.t) : '');
    } else if (r.disp.kind !== 'none') {
      log(r, 'hint-off', 'Hint cleared', r.disp.text);
    }
    r.shown = null; r.disp = { kind: 'none', text: '', img: '' };
    paintAll();
  }
  function customHint(ri, text) {
    var r = R(ri);
    text = plain(text);
    if (!text) return false;
    r.shown = null; r.disp = { kind: 'text', text: text, img: '' };
    if (inGame(r)) r.hints++;
    log(r, 'hint', 'Hint shown', text);
    paintAll();
    return true;
  }
  function toggleRelay(ri, label) {
    var r = R(ri);
    r.released[label] = !r.released[label];
    paintAll();
  }
  function setFlag(ri, name) {
    var r = R(ri);
    if (!inGame(r)) return;
    r.flags[name] = !r.flags[name];
    paintAll();
  }

  function tick() {
    var changed = false;
    S.r.forEach(function (r) {
      if (r.running && !r.finished) {
        r.secs -= 1; r.played += 1;
        if (r.secs <= 0) { r.secs = 0; r.running = false; log(r, 'timer', 'Time is up'); }
        changed = true;
      }
    });
    if (changed) paintAll(); else paintLive();
  }

  /* ---------- simulated camera feeds (canvas) ---------- */
  var camStart = Date.now();
  function drawFeed(canvas) {
    var key = canvas.getAttribute('data-cam').split(':'), ri = +key[0], ci = +key[1];
    var name = D.rooms[ri].cams[ci] || '';
    var pan = R(ri).pan[ri + ':' + ci] || { x: 0, y: 0 };
    var ctx = canvas.getContext('2d'), w = canvas.width, h = canvas.height;
    var t = REDUCED ? 0 : (Date.now() - camStart) / 1000;
    var ox = pan.x * 36, oy = pan.y * 22;
    var sky = ctx.createLinearGradient(0, 0, 0, h);
    sky.addColorStop(0, '#1b2230'); sky.addColorStop(1, '#0d1118');
    ctx.fillStyle = sky; ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#161c27'; ctx.fillRect(0, h * 0.68 + oy, w, h);
    ctx.fillStyle = 'rgba(120,160,210,' + (0.18 + 0.08 * Math.sin(t * 0.7)).toFixed(3) + ')';
    ctx.fillRect(w * 0.1 + ox, h * 0.14 + oy, w * 0.2, h * 0.3);
    var x = w * (0.5 + 0.38 * Math.sin(t * 0.6 + ci * 1.3)) + ox;
    var bob = REDUCED ? 0 : Math.abs(Math.sin(t * 3.2)) * 5;
    ctx.fillStyle = '#3b4558';
    ctx.fillRect(x - 14, h * 0.5 - bob + oy, 28, 70);
    ctx.beginPath(); ctx.arc(x, h * 0.46 - bob + oy, 14, 0, Math.PI * 2); ctx.fill();
    if (!REDUCED) {
      for (var i = 0; i < 70; i++) {
        ctx.fillStyle = 'rgba(255,255,255,' + (Math.random() * 0.08).toFixed(3) + ')';
        ctx.fillRect(Math.random() * w, Math.random() * h, 2, 2);
      }
      ctx.fillStyle = 'rgba(255,255,255,0.05)'; ctx.fillRect(0, (t * 90) % h, w, 3);
    }
    ctx.font = 'bold 20px sans-serif'; ctx.fillStyle = 'rgba(255,255,255,0.92)'; ctx.textAlign = 'left';
    ctx.fillText('Simulated camera', 16, 32);
    ctx.font = '16px sans-serif'; ctx.fillStyle = 'rgba(255,255,255,0.7)';
    ctx.fillText(name, 16, 56);
    ctx.textAlign = 'right';
    ctx.fillText(new Date().toLocaleTimeString(), w - 16, h - 16);
    ctx.textAlign = 'left';
  }
  function drawFeeds() {
    if (document.hidden) return;
    $$('canvas.sgd-feed').forEach(function (c) {
      if (c.getClientRects().length) drawFeed(c);
    });
  }
  function feedCanvas(ri, ci) { return '<canvas class="sgd-feed" width="640" height="360" data-cam="' + ri + ':' + ci + '" role="img" aria-label="Simulated camera: ' + esc(D.rooms[ri].cams[ci]) + '"></canvas>'; }

  /* ---------- guest display ---------- */
  var guests = [];
  function makeGuest(host, ri) {
    host.innerHTML = '<div class="g-timer">60:00</div><div class="g-clue"><p></p></div><div class="g-image" hidden><img alt=""><div class="g-image-time"></div></div><div class="g-vignette"></div>';
    var g = host.classList.contains('sgd-guest') ? host : host;
    guests = guests.filter(function (x) { return document.body.contains(x.el); });
    guests.push({ el: host, ri: ri });
    fitGuest(host);
    paintGuest(host, ri);
  }
  function fitGuest(el) {
    var p = el.parentNode;
    if (!p || !p.clientWidth) return;
    var w = p.clientWidth, h = p.clientHeight;
    var s = Math.min(w / 1920, h / 1080);
    var left = Math.max(0, (w - 1920 * s) / 2), top = Math.max(0, (h - 1080 * s) / 2);
    el.style.transform = 'translate(' + left.toFixed(2) + 'px,' + top.toFixed(2) + 'px) scale(' + s.toFixed(5) + ')';
  }
  function paintGuest(el, ri) {
    var r = R(ri), tm = $('.g-timer', el), p = $('.g-clue p', el), im = $('.g-image', el);
    var final = r.finished;
    setText(tm, final ? fmt(r.elapsed) : fmt(r.secs));
    tm.className = 'g-timer' + (!final && r.started && r.secs <= 300 ? ' red' : (!final && r.started && r.secs <= 600 ? ' amber' : ''));
    tog(el, 'is-final', !final && r.started && r.secs <= 60 && r.running);
    var text = final ? 'ESCAPED!' : (r.disp.kind === 'text' ? r.disp.text : '');
    setText(p, text);
    tog(p, 'is-long', text.length > 60);
    var showImg = !final && r.disp.kind === 'image';
    if (im.hidden === showImg) im.hidden = !showImg;
    if (showImg) {
      var img = $('img', im);
      if (img.getAttribute('src') !== r.disp.img) img.setAttribute('src', r.disp.img);
      setText($('.g-image-time', im), fmt(r.secs));
    }
  }
  function paintGuests() {
    guests.forEach(function (g) { if (g.el.getClientRects().length) paintGuest(g.el, g.ri); });
  }
  function fitAllGuests() { guests.forEach(function (g) { fitGuest(g.el); }); }

  /* ---------- views ---------- */
  var VIEWS = ['rooms', 'console', 'command', 'leaderboard'];
  function showView(v, opts) {
    opts = opts || {};
    if (v === 'leaderboard') S.lbFrom = S.view === 'console' ? 'console' : 'rooms';
    S.view = v;
    closeModal();
    VIEWS.forEach(function (n) { $('#view-' + n).hidden = n !== v; });
    $$('link[data-views]').forEach(function (l) {
      l.media = l.getAttribute('data-views').split(' ').indexOf(v) >= 0 ? 'all' : 'not all';
    });
    if (v === 'rooms') buildRooms();
    if (v === 'console') buildConsole();
    if (v === 'command') buildCommand();
    if (v === 'leaderboard') buildLeaderboard(opts);
    window.requestAnimationFrame(function () { fitAllGuests(); drawFeeds(); positionTour(); });
    fitAllGuests();
    paintAll();
  }

  /* ---------- Rooms page ---------- */
  var ICON_ENTER = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"></path><polyline points="10 17 15 12 10 7"></polyline><line x1="15" y1="12" x2="3" y2="12"></line></svg>';
  var ICON_CHEV = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>';
  var FLAG_PATHS = {
    fire: '<path d="M12 3c1 3.5 5 5.5 5 10a5 5 0 0 1-10 0c0-2 1-3 2-4 .3 1.2 1 1.8 1.8 2C10.5 8.5 11 5.5 12 3z"/>',
    struggling: '<circle cx="10" cy="11" r="5.5"/><path d="M10 11.5a1 1 0 1 1 1-1 2.5 2.5 0 1 1-2.5-2.5"/><path d="M3 19h16a2 2 0 0 0 2-2v-4"/><path d="M21 13l1-3M19 13l-.5-3"/>',
    nohints: '<path d="M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 3z"/><path d="M10 19h4M4 4l16 16"/>'
  };
  var FLAG_LABEL = { fire: 'Fire', struggling: 'Slow', nohints: 'No hints' };
  function flagSvg(name, size) {
    return '<svg viewBox="0 0 24 24" width="' + size + '" height="' + size + '" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + FLAG_PATHS[name] + '</svg>';
  }

  function camOrder(ri) {
    var n = D.rooms[ri].cams.length, main = R(ri).main, out = [main];
    for (var i = 0; i < n; i++) if (i !== main) out.push(i);
    return out;
  }
  function buildRooms() {
    var html = '';
    D.rooms.forEach(function (room, ri) {
      var open = !!S.descOpen[ri];
      var cams = camOrder(ri).map(function (ci, pos) {
        var nm = esc(room.cams[ci]);
        return '<div class="room-cam ' + (pos === 0 ? 'is-main' : 'is-small') + '" style="order: ' + pos + ';"' +
          (pos === 0 ? '' : ' tabindex="0" role="button" data-main="' + ri + ':' + ci + '" title="Make ' + nm + ' the main camera"') + '>' +
          feedCanvas(ri, ci) + '<span class="room-cam-label">' + nm + '</span></div>';
      }).join('');
      html += '<div class="room" data-room="' + ri + '"><div class="room-head"><span class="room-name">' + esc(room.name) + '</span>' +
        '<a class="enter-btn" href="#" data-enter="' + ri + '" title="Open the ' + esc(room.name) + ' console" aria-label="Open the ' + esc(room.name) + ' console">' + ICON_ENTER + '</a></div>' +
        '<button class="room-desc-toggle" type="button" aria-expanded="' + open + '" data-desc="' + ri + '"><span class="room-desc-toggle-chevron" aria-hidden="true">' + ICON_CHEV + '</span><span>Description</span></button>' +
        '<div class="room-desc"' + (open ? '' : ' hidden') + '><p class="room-desc-text">' + esc(room.desc) + '</p><div class="room-desc-actions"><button type="button" data-nop>Edit description</button></div></div>' +
        '<div class="room-cams">' + cams + '</div>' +
        '<div class="meta">Clue file: <strong>' + esc(room.file) + '</strong> · 0 control / 0 display client(s) connected</div>' +
        '<div class="progress-slot"></div><div class="team-flags"></div>' +
        '<div class="room-setup"><button class="media-toggle setup-toggle" type="button" aria-expanded="false" data-nop><span class="arrow">▶</span><span>Room setup</span></button></div></div>';
    });
    $('#rooms').innerHTML = html;
    paintRooms();
  }
  function barHtml(r) {
    var left = Math.min(1, Math.max(0, r.secs / DURATION));
    var along = 'calc(' + left.toFixed(4) + ' * (100% - var(--bar-walker-width)))';
    var elapsed = DURATION - r.secs;
    var right = r.running ? fmt(r.secs) + ' left' : fmt(r.secs) + ' left · paused';
    var rc = r.running ? '' : ' class="paused-text"';
    return '<div class="bar-wrap"><div class="bar-track">' +
      (left > 0 ? '<div class="bar-fill' + (r.secs <= 300 ? ' warn' : '') + '" style="width: calc(' + along + ' + 6px);"></div>' : '') +
      '<div class="bar-walker" style="left: ' + along + ';"></div></div>' +
      '<div class="bar-label"><span>' + fmt(elapsed) + ' elapsed of ' + fmt(DURATION) + '</span><span' + rc + '>' + right + '</span></div></div>';
  }
  function paintRooms() {
    $$('#rooms .room').forEach(function (card) {
      var ri = +card.getAttribute('data-room'), r = R(ri), slot = $('.progress-slot', card);
      var key = r.running + ':' + r.finished + ':' + r.secs + ':' + r.started;
      if (slot.getAttribute('data-key') !== key) {
        slot.setAttribute('data-key', key);
        if (!r.started || r.finished || (r.secs === DURATION && !r.running)) slot.innerHTML = '<div class="idle">' + (r.finished ? 'Finished' : 'Not running') + '</div>';
        else slot.innerHTML = barHtml(r);
      }
      var fl = '';
      ['fire', 'struggling', 'nohints'].forEach(function (n) {
        if (inGame(r) && r.flags[n]) fl += '<span class="team-flag ' + n + '">' + flagSvg(n, 18) + FLAG_LABEL[n] + '</span>';
      });
      var ft = $('.team-flags', card);
      if (ft.innerHTML !== fl) ft.innerHTML = fl;
    });
  }

  /* ---------- Console ---------- */
  var ICON_PRESET = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3h12v18l-6-4.5L6 21z"></path></svg>';
  var ICON_POWER = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" class="relay-chip-icon"><path d="M7.2 6.4a7.2 7.2 0 1 0 9.6 0"></path><path d="M12 2.8v8.6"></path></svg>';

  function buildConsole() {
    var ri = S.room, room = D.rooms[ri], r = R(ri);
    setText($('#console-dock-room'), room.name);
    var cams = room.cams.map(function (nm, ci) {
      return '<div class="camera-tile' + (ci === r.sel ? ' is-selected' : '') + '" data-camera-id="' + ci + '" data-rotation="0">' + feedCanvas(ri, ci) +
        '<div class="camera-tile-bar"><span class="camera-tile-name">' + esc(nm) + '</span><span class="camera-state state-live" title="">Live</span>' +
        '<button class="camera-record-btn' + (r.rec[ci] ? ' is-recording' : '') + '" type="button" data-rec="' + ci + '" title="Record this camera\'s video to the server PC" aria-label="Record">Record</button><span class="camera-zoom hidden"></span></div>' +
        '<button class="camera-fullscreen-btn" type="button" data-nop title="Show this camera full screen">⛶</button>' +
        '<button class="camera-tile-settings-btn" type="button" data-nop title="Camera controls">⚙</button>' +
        '<button class="camera-tile-presets-btn" type="button" data-nop title="Presets" aria-label="Presets">' + ICON_PRESET + '</button></div>';
    }).join('');
    $('#camera-grid').innerHTML = cams;
    buildClues();
    makeGuest($('#sgd-guest-console'), ri);
    $('#console-dock').classList.remove('is-hidden');
    $('#view-console').classList.remove('dock-hidden');
    r.histKeyShown = -1; r.relayKey = '';
  }
  function containerOrder(ri) {
    var r = R(ri);
    if (!r.order) r.order = D.rooms[ri].containers.map(function (c) { return c.id; });
    return r.order;
  }
  function buildClues() {
    var ri = S.room, r = R(ri), room = D.rooms[ri], html = '';
    containerOrder(ri).forEach(function (id) {
      var c = room.containers.filter(function (x) { return x.id === id; })[0];
      html += '<div class="clue-container" data-container-id="' + c.id + '"><div class="name-and-btn"><div class="name-and-info"><div class="clue-name" title="Edit" data-nop>' + esc(c.name) + '</div>' +
        '<button class="clue-info" title="Solution" data-info="' + c.id + '">i</button></div>' +
        '<div class="btn-min-and-del"><button class="btn-arrow" data-move="' + c.id + ':-1" title="Move up">▲</button><button class="btn-arrow" data-move="' + c.id + ':1" title="Move down">▼</button>' +
        '<button class="btn-minimize" data-min="' + c.id + '" title="Minimize">-</button><button class="btn-del" data-nop title="Delete">×</button></div></div>' +
        '<div class="clue-grid"' + (r.mini[c.id] ? ' hidden' : '') + '>';
      c.clues.forEach(function (q, k) {
        var key = c.id + ':' + k;
        if (q.i) html += '<div class="clue-box" data-container-id="' + c.id + '" data-clue-key="' + key + '" data-clue-id="' + (c.id * 100 + k + 1) + '" title="' + esc(q.alt) + '"><img class="image-clue" src="' + esc(q.i) + '" alt="' + esc(q.alt) + '"></div>';
        else html += '<div class="clue-box" data-container-id="' + c.id + '" data-clue-key="' + key + '" data-clue-id="' + (c.id * 100 + k + 1) + '" title="' + esc(q.t) + '"><p class="text-clue">' + esc(q.t) + '</p></div>';
      });
      html += '<div class="btn-plus" title="New clue" data-nop>➕</div></div></div>';
    });
    html += '<button class="btn-new-clue-container" data-nop>New Section</button> <button class="btn-save-clues" id="save-clues-btn" type="button" data-nop> Save clues </button>';
    $('#clue-section-id').innerHTML = html;
    paintClueMarks();
  }
  function paintClueMarks() {
    var r = R(S.room);
    $$('#clue-section-id .clue-box').forEach(function (b) {
      var k = b.getAttribute('data-clue-key');
      tog(b, 'clicked', r.shown === k);
      tog(b, 'clicked-before', r.shown !== k && !!r.seen[k]);
      b.style.display = '';
    });
    $$('#clue-section-id .clue-grid').forEach(function (g) {
      var id = +g.parentNode.getAttribute('data-container-id');
      g.hidden = !!r.mini[id];
    });
  }
  function relayStrip(ri) {
    var r = R(ri), key = D.rooms[ri].relays.map(function (x) { return r.released[x.label] ? 1 : 0; }).join('');
    var el = $('#relay-strip-items');
    if (el.getAttribute('data-key') === ri + key) return;
    el.setAttribute('data-key', ri + key);
    el.innerHTML = D.rooms[ri].relays.map(function (x, i) {
      var rel = !!r.released[x.label];
      return '<button type="button" class="relay-chip ' + (rel ? 'is-released' : 'is-locked') + '" data-relay="' + esc(x.label) + '" title="' + esc(x.label) + ' - ' + (rel ? 'Released' : 'Locked') + ' - ' + (x.kind === 'door' ? 'a door' : 'a lock') + '">' + ICON_POWER + '<span class="relay-chip-label">' + esc(x.label) + '</span></button>';
    }).join('');
  }
  function paintConsole() {
    var ri = S.room, r = R(ri), v = $('#view-console');
    var timer = $('#timer', v);
    setText(timer, fmt(r.secs));
    tog(timer, 'red', r.started && !r.finished && r.secs <= 300);
    setText($('#playPause', v), r.running ? '⏸️' : '▶️');
    var bar = $('#timer-progress-bar', v);
    tog(bar, 'is-started', r.started && (r.running || r.secs !== DURATION || r.finished));
    tog(bar, 'red', r.started && r.secs <= 300);
    bar.style.setProperty('--timer-progress', String(Math.min(1, Math.max(0, r.secs / DURATION)).toFixed(4)));
    var stop = $('.btn-stop', v), start = $('.btn-start', v);
    stop.disabled = !inGame(r);
    stop.title = inGame(r) ? 'End game' : 'No game is running - press Start to begin one';
    // As in the product: Start is disabled while a game is running.
    start.disabled = inGame(r);
    start.title = 'Play video and timer';
    tog($('#resume-bar', v), 'hidden', !r.resume);
    setText($('#resume-bar-text', v), 'Game saved as Escaped.');
    $$('.team-flag-btn', v).forEach(function (b) {
      var n = b.classList.contains('fire') ? 'fire' : b.classList.contains('struggling') ? 'struggling' : 'nohints';
      b.disabled = !inGame(r);
      var on = inGame(r) && r.flags[n];
      tog(b, 'is-on', on);
      b.setAttribute('aria-pressed', String(on));
    });
    var badges = '';
    ['fire', 'struggling', 'nohints'].forEach(function (n) { if (inGame(r) && r.flags[n]) badges += '<span class="timer-flag-badge ' + n + '">' + flagSvg(n, 16) + FLAG_LABEL[n].toUpperCase() + '</span>'; });
    var fb = $('#timer-flag-badges', v);
    if (fb.innerHTML !== badges) fb.innerHTML = badges;
    var hb = $('#game-history-hints', v);
    hb.hidden = !inGame(r);
    setText(hb, r.hints + (r.hints === 1 ? ' hint' : ' hints'));
    if (r.histKeyShown !== r.histKey + ':' + ri) {
      r.histKeyShown = r.histKey + ':' + ri;
      $('#game-history-list', v).innerHTML = r.history.map(function (e) {
        return '<li class="history-entry history-' + e.kind + '"><span class="history-clock">' + e.clock + '</span><span class="history-label">' + esc(e.label) + '</span>' +
          (e.detail ? '<span class="history-detail" title="' + esc(e.detail) + '">' + esc(e.detail) + '</span>' : '') + '</li>';
      }).join('');
    }
    relayStrip(ri);
    paintClueMarks();
    $$('.camera-tile', v).forEach(function (t, i) { tog(t, 'is-selected', i === r.sel); });
  }

  /* Game Details dialog */
  function openDetails(ri) {
    var d = $('#start-game-dialog'), r = R(ri);
    $('#start-game-team-name').value = r.team;
    $('#start-game-team-size').value = r.size;
    $('#start-game-staff').innerHTML = D.staff.map(function (s, i) { return '<option value="' + i + '"' + (i === r.gm ? ' selected' : '') + '>' + esc(s) + '</option>'; }).join('');
    S.detailsFor = ri;
    d.classList.remove('hidden');
    $('#start-game-team-name').focus({ preventScroll: true });
    positionTour();
  }
  function closeDetails(save) {
    var d = $('#start-game-dialog');
    if (d.classList.contains('hidden')) return;
    if (save && S.detailsFor >= 0) {
      var r = R(S.detailsFor);
      r.team = plain($('#start-game-team-name').value).slice(0, 80);
      r.size = $('#start-game-team-size').value;
      r.gm = +$('#start-game-staff').value || 0;
      setText($('#start-game-message'), 'Saved.');
    }
    d.classList.add('hidden');
    S.detailsFor = -1;
    positionTour();
  }

  /* ---------- Command centre ---------- */
  var SVG_P = function (p, fill) { return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + p + '</svg>'; };
  function ccBtn(cls, title, icon, label, attrs) {
    return '<button class="cc-ctl ' + cls + '" type="button" title="' + title + '" ' + (attrs || '') + '><span class="cc-ctl-icon">' + icon + '</span>' + (label ? '<span class="cc-ctl-label">' + label + '</span>' : '') + '</button>';
  }
  function buildCommand() {
    var html = '';
    D.rooms.forEach(function (room, ri) {
      var cams = camOrder(ri).map(function (ci, pos) {
        var nm = esc(room.cams[ci]);
        return '<div class="cc-cam ' + (pos === 0 ? 'is-main' : 'is-small') + '" data-rotation="0" style="order: ' + pos + ';"' + (pos === 0 ? '' : ' tabindex="0" role="button" data-ccmain="' + ri + ':' + ci + '" title="Make ' + nm + ' the main camera"') + '>' +
          feedCanvas(ri, ci) + '<span class="cc-cam-label">' + nm + '</span><span class="cc-cam-state live">Live</span><button class="cc-cam-quality" type="button" disabled title="No main stream is configured for this camera">SD</button></div>';
      }).join('');
      var empties = '';
      for (var e = room.cams.length; e < 4; e++) empties += '<div class="cc-cam is-empty is-small" style="order: ' + e + ';"></div>';
      html += '<div class="cc-room" data-room="' + ri + '"><div class="cc-room-head"><span class="cc-room-name">' + esc(room.name) + '</span><span class="cc-room-timer is-idle">60:00</span><span class="cc-room-state is-idle">idle</span>' +
        '<button class="cc-room-open" type="button" data-open="' + ri + '" title="Open ' + esc(room.name) + '">Open room</button></div>' +
        '<div class="cc-cams">' + cams + empties + '</div>' +
        '<div class="cc-stage"><div class="cc-display"><div class="cc-display-catch"></div><div class="sgd-guest" data-guest="' + ri + '"></div></div><div class="cc-controls">' +
        '<div class="cc-ctl-row">' + ccBtn('is-start', 'Open the room and start the game', SVG_P('<path d="M7 5l12 7-12 7z" fill="currentColor" stroke="none"></path>'), 'Start', 'data-cc="start"') +
        ccBtn('is-stop', 'End game', SVG_P('<rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none"></rect>'), 'Stop', 'data-cc="stop" disabled') + '</div>' +
        '<div class="cc-ctl-row">' + ccBtn('', 'Play the ping sound in the room', SVG_P('<path d="M4 10v4h3l5 4V6L7 10z"></path><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11"></path>'), 'Ping', 'data-cc="ping"') +
        '<div class="cc-ctl-joined">' + ccBtn('', 'Take a minute off', SVG_P('<path d="M6 12h12"></path>'), '1', 'data-cc="sub" disabled') + ccBtn('', 'Add a minute', SVG_P('<path d="M12 6v12M6 12h12"></path>'), '1', 'data-cc="add" disabled') + '</div></div>' +
        '<form class="cc-ctl-row cc-custom-hint" data-cchint="' + ri + '"><input class="cc-custom-input" type="text" placeholder="Type a hint" aria-label="Custom hint for ' + esc(room.name) + '" maxlength="200">' +
        ccBtn('cc-custom-send', 'Send this hint to the room\'s screen', SVG_P('<path d="M4 12l16-8-6 16-2.5-6.5z"></path>'), '', 'type="submit" disabled') + '</form></div></div>' +
        '<div class="cc-hint-bar" hidden><span class="cc-hint-text"></span><button class="cc-hint-remove" type="button" data-cc="remove">Remove hint</button></div>' +
        '<div class="cc-hints"><div class="cc-hints-title">Hints</div><div class="cc-hints-pick"><div class="cc-hint-picker"><button class="cc-hint-trigger is-empty" type="button" aria-haspopup="listbox" aria-expanded="false" data-picker="' + ri + '"><span class="cc-hint-trigger-label">Choose a section</span><span class="cc-hint-count" hidden></span><span class="cc-hint-chevron">' + SVG_P('<path d="M6 9l6 6 6-6"></path>').replace('stroke-width="2"', 'stroke-width="2.5"') + '</span></button></div></div><div class="cc-hints-body"></div></div></div>';
    });
    $('#grid').innerHTML = html;
    guests = guests.filter(function (g) { return document.body.contains(g.el); });
    $$('#grid .sgd-guest').forEach(function (g) { makeGuest(g, +g.getAttribute('data-guest')); });
    $$('#grid .cc-room').forEach(function (c) { var ri = +c.getAttribute('data-room'); if (R(ri).cmdSection !== null) showSection(ri, R(ri).cmdSection); });
    paintCommand();
  }
  function closeMenus() {
    $$('.cc-hint-menu').forEach(function (m) { m.remove(); });
    $$('[data-picker]').forEach(function (b) { b.setAttribute('aria-expanded', 'false'); });
  }
  function showSection(ri, idx) {
    var card = $('#grid .cc-room[data-room="' + ri + '"]'), room = D.rooms[ri], r = R(ri);
    r.cmdSection = idx;
    var trig = $('.cc-hint-trigger', card), body = $('.cc-hints-body', card);
    if (idx === null) {
      trig.classList.add('is-empty'); setText($('.cc-hint-trigger-label', trig), 'Choose a section'); $('.cc-hint-count', trig).hidden = true; body.innerHTML = ''; return;
    }
    var c = room.containers[idx];
    trig.classList.remove('is-empty'); setText($('.cc-hint-trigger-label', trig), c.name);
    body.innerHTML = c.clues.map(function (q, k) {
      var key = c.id + ':' + k;
      return '<button class="cc-hint-clue" type="button" data-cckey="' + key + '" title="' + esc(q.i ? q.alt : q.t) + '">' + (q.i ? '<img src="' + esc(q.i) + '" alt="' + esc(q.alt) + '">' : '<span class="cc-hint-clue-text">' + esc(q.t) + '</span>') + '</button>';
    }).join('');
    paintCommand();
  }
  function paintCommand() {
    $$('#grid .cc-room').forEach(function (card) {
      var ri = +card.getAttribute('data-room'), r = R(ri), g = inGame(r);
      var t = $('.cc-room-timer', card), st = $('.cc-room-state', card);
      setText(t, fmt(r.secs));
      t.className = 'cc-room-timer' + (g && r.secs <= 300 ? ' is-red' : (r.running ? '' : ' is-idle'));
      var label = r.running ? 'running' : 'idle';
      setText(st, label); st.className = 'cc-room-state is-' + label;
      tog(card, 'is-running', r.running);
      $('[data-cc="stop"]', card).disabled = !g;
      $('[data-cc="add"]', card).disabled = !g;
      $('[data-cc="sub"]', card).disabled = !g;
      var inp = $('.cc-custom-input', card);
      $('.cc-custom-send', card).disabled = !inp.value.trim();
      var hb = $('.cc-hint-bar', card);
      hb.hidden = r.disp.kind === 'none' || r.finished;
      if (!hb.hidden) setText($('.cc-hint-text', card), r.disp.kind === 'image' ? 'Image hint' : r.disp.text);
      $$('.cc-hint-clue', card).forEach(function (b) {
        var k = b.getAttribute('data-cckey');
        tog(b, 'is-shown', !!r.seen[k]); tog(b, 'is-current', r.shown === k);
      });
      if (r.cmdSection !== null) {
        var c = D.rooms[ri].containers[r.cmdSection], used = 0;
        c.clues.forEach(function (q, k) { if (r.seen[c.id + ':' + k]) used++; });
        var cnt = $('.cc-hint-trigger .cc-hint-count', card);
        cnt.hidden = false; setText(cnt, used + '/' + c.clues.length); tog(cnt, 'is-used', used > 0);
      }
    });
    var running = S.r.filter(function (r) { return r.running; }).length;
    setText($('#view-command .cc-summary'), '3 rooms, ' + running + ' running');
  }

  /* ---------- Leaderboard ---------- */
  function allGames() {
    var list = D.games.map(function (g, i) {
      return { team: g[0], room: g[1], staff: g[2], when: g[3], res: g[4], secs: g[5], hints: g[6], eligible: !!g[8], id: i };
    });
    if (S.mine) list.push({ team: S.mine.team, room: S.mine.room, staff: D.staff.indexOf(S.mine.staff), when: S.mine.when, res: 'E', secs: S.mine.secs, hints: S.mine.hints, eligible: true, mine: true, id: 99 });
    return list;
  }
  function periodOk(g, p) {
    if (g.mine || p === 'all') return true;
    var d = g.when.slice(0, 10), ref = new Date(REF_DATE + 'T00:00:00Z'), gd = new Date(d + 'T00:00:00Z');
    var days = Math.round((ref - gd) / 86400000);
    if (p === 'today') return days === 0;
    if (p === 'week') return days >= 0 && days < 7;
    if (p === 'month') return d.slice(0, 7) === REF_DATE.slice(0, 7);
    if (p === 'year') return d.slice(0, 4) === REF_DATE.slice(0, 4);
    return true;
  }
  function filtered() {
    return allGames().filter(function (g) {
      if (S.lbRoom && D.rooms[g.room].id !== S.lbRoom) return false;
      if (S.lbStaff && STAFF_IDS[g.staff] !== S.lbStaff) return false;
      return periodOk(g, S.lbPeriod);
    });
  }
  function buildLeaderboard(opts) {
    if (opts && opts.room !== undefined) { S.lbRoom = opts.room; S.lbPeriod = 'all'; S.lbStaff = ''; }
    $('#leaderboard-room').value = S.lbRoom;
    $('#leaderboard-period').value = S.lbPeriod;
    $('#leaderboard-staff').value = S.lbStaff;
    setText($('#leaderboard-done'), S.lbFrom === 'console' ? 'Back to console' : 'Back to rooms');
    $('#leaderboard-close').title = S.lbFrom === 'console' ? 'Back to console' : 'Back to rooms';
    paintLeaderboard();
  }
  function paintLeaderboard() {
    var list = filtered(), ranked = list.filter(function (g) { return g.res === 'E' && g.eligible; }).sort(function (a, b) { return a.secs - b.secs; });
    var rows = ranked.map(function (g, i) {
      var hints = g.hints > 0 ? '<td class="is-num is-hints"><button type="button" class="leaderboard-hint-toggle" data-nop title="Show the hints sent in this game" aria-expanded="false">' + g.hints + '</button></td>' : '<td class="is-num is-hints" title="No hints were sent in this game">0</td>';
      return '<tr class="' + (i < 3 ? 'is-rank-' + (i + 1) : '') + (g.mine ? ' is-mine' : '') + '"><td class="is-rank" title="' + (i + 1) + '">' + (i + 1) + '</td><td class="is-team" title="' + esc(g.team) + '">' + esc(g.team) + (g.mine ? '<span class="sgd-you">Your game</span>' : '') + '</td>' +
        '<td title="' + esc(D.rooms[g.room].name) + '">' + esc(D.rooms[g.room].name) + '</td><td class="is-num" title="' + fmt(g.secs) + '">' + fmt(g.secs) + '</td>' + hints +
        '<td class="is-num is-overtime" title="—">—</td><td title="' + esc(D.staff[g.staff]) + '">' + esc(D.staff[g.staff]) + '</td><td class="is-when" title="' + g.when + '">' + g.when + '</td>' +
        '<td class="is-action"><button type="button" class="leaderboard-edit-btn" data-nop title="Edit ' + esc(g.team) + '">Edit</button><button type="button" class="leaderboard-delete-btn" data-nop title="Delete ' + esc(g.team) + '">Delete</button></td></tr>';
    }).join('');
    $('#leaderboard-rows').innerHTML = rows;
    var empty = $('#leaderboard-empty');
    empty.classList.toggle('hidden', ranked.length > 0);
    empty.textContent = ranked.length ? '' : 'No games match these filters.';
    setText($('#leaderboard-message'), list.length + ' games · ' + ranked.length + ' ranked');
    var rn = S.lbRoom ? D.rooms.filter(function (x) { return x.id === S.lbRoom; })[0].name : 'All rooms';
    setText($('#leaderboard-modal h2'), '🏆 Leaderboard · ' + rn);
  }

  /* ---------- Export: the workbook preview ---------- */
  function stats(list) {
    var done = list.filter(function (g) { return g.res !== 'A'; });
    var esc_ = list.filter(function (g) { return g.res === 'E'; });
    var times = esc_.map(function (g) { return g.secs; });
    var avg = times.length ? times.reduce(function (a, b) { return a + b; }, 0) / times.length : 0;
    var fastest = esc_.slice().sort(function (a, b) { return a.secs - b.secs; })[0];
    var hints = done.length ? done.reduce(function (a, g) { return a + g.hints; }, 0) / done.length : 0;
    return { games: list.length, escaped: esc_.length, rate: done.length ? Math.round(1000 * esc_.length / done.length) / 10 : 0, avg: avg, fastest: fastest, hints: hints };
  }
  function sheetHtml(name) {
    var base = allGames().filter(function (g) { return !g.mine; });
    var st = stats(base), cols = '<tr><th class="row"></th>', rows = '', rn = 0;
    ['A', 'B', 'C', 'D', 'E', 'F'].forEach(function (l) { cols += '<th class="col">' + l + '</th>'; });
    cols += '</tr>';
    function row(cells, cls) { rn++; rows += '<tr' + (cls ? ' class="' + cls + '"' : '') + '><th class="row">' + rn + '</th>' + cells + '</tr>'; }
    if (name === 'summary') {
      row('<td colspan="6" class="title">ScreenGOD Leaderboard: Summary</td>');
      row('<td colspan="6">Sample data. Made-up teams, rooms and times.' + (S.mine ? ' Your own game is not counted in these figures.' : '') + '</td>');
      row('<td class="hd" colspan="2">Measure</td><td class="hd" colspan="4">Value</td>');
      [['Games played', st.games], ['Escaped', st.escaped], ['Escape rate', st.rate + '%'], ['Average escape time', fmt(st.avg)],
        ['Fastest escape', st.fastest ? fmt(st.fastest.secs) + ' (' + st.fastest.team + ')' : '-'], ['Hints per game', st.hints.toFixed(1)]].forEach(function (p, i) {
        row('<td colspan="2">' + esc(p[0]) + '</td><td colspan="4" class="n" style="text-align:left">' + esc(p[1]) + '</td>', i % 2 ? 'band' : '');
      });
      row('<td colspan="6"></td>');
      row('<td class="hd">Room</td><td class="hd n">Games</td><td class="hd n">Escaped</td><td class="hd n">Escape rate</td><td class="hd n">Fastest</td><td class="hd n">Hints per game</td>');
      D.rooms.forEach(function (rm, i) {
        var s = stats(base.filter(function (g) { return g.room === i; }));
        row('<td>' + esc(rm.name) + '</td><td class="n">' + s.games + '</td><td class="n">' + s.escaped + '</td><td class="n">' + s.rate + '%</td><td class="n">' + (s.fastest ? fmt(s.fastest.secs) : '-') + '</td><td class="n">' + s.hints.toFixed(1) + '</td>', i % 2 ? 'band' : '');
      });
    } else {
      var all = D.use.slice().sort(function (a, b) { return b[3] - a[3]; }), max = all[0][3], total = all.reduce(function (a, c) { return a + c[3]; }, 0);
      row('<td colspan="6" class="title">Most Used Clues</td>');
      row('<td colspan="6">Hints that actually reached the players, most sent first.</td>');
      row('<td class="hd">Room</td><td class="hd" colspan="2">Clue</td><td class="hd n">Times sent</td><td class="hd" colspan="2">Share of all hints</td>');
      all.forEach(function (c, i) {
        row('<td>' + esc(D.rooms[c[0]].name) + '</td><td colspan="2">' + esc(c[1] + ' — ' + c[2]) + '</td><td class="n">' + c[3] + '</td><td colspan="2"><span class="bar" style="width:' + Math.round(110 * c[3] / max) + 'px"></span>' + Math.round(100 * c[3] / total) + '%</td>', i % 2 ? 'band' : '');
      });
    }
    return '<table role="presentation"><thead>' + cols + '</thead><tbody>' + rows + '</tbody></table>';
  }
  function paintSheet() {
    var g = $('#xl-grid');
    if (!g) return;
    g.innerHTML = sheetHtml(S.sheet);
    $$('.xl-tabs button').forEach(function (b) { b.setAttribute('aria-selected', b.getAttribute('data-sheet') === S.sheet ? 'true' : 'false'); });
  }
  function openExport() {
    S.sheet = 'summary'; S.modal = 'export';
    var m = $('#sgd-modal');
    m.innerHTML = '<div class="sgd-dialog" role="dialog" aria-modal="true" aria-labelledby="sgd-dlg-title"><h2 id="sgd-dlg-title">Export preview</h2>' +
      '<p>In the product, Export saves a styled workbook. Here you can look inside it; nothing is downloaded.</p>' +
      '<div class="xl"><div class="xl-bar"><span>ScreenGOD_Data.xlsx</span><span>Preview only</span></div><div class="xl-grid" id="xl-grid" tabindex="0" aria-label="Workbook preview"></div>' +
      '<div class="xl-tabs" role="tablist" aria-label="Sheets"><button type="button" role="tab" data-sheet="summary">Summary</button><button type="button" role="tab" data-sheet="clues">Most Used Clues</button></div></div>' +
      '<div class="row"><button type="button" class="camera-btn" disabled>Download is off in this demo</button><button type="button" class="camera-btn is-primary" data-close-modal>Close</button></div></div>';
    m.hidden = false;
    paintSheet();
    var b = $('[data-close-modal]', m); if (b) b.focus({ preventScroll: true });
    positionTour();
  }
  function closeModal() {
    var m = $('#sgd-modal');
    if (m.hidden) return;
    m.hidden = true; m.innerHTML = ''; S.modal = null;
  }

  /* ---------- painting ---------- */
  function paintLive() {
    if (S.view === 'rooms') paintRooms();
    else if (S.view === 'command') paintCommand();
    else if (S.view === 'console') paintConsole();
    paintGuests();
    updateTour();
  }
  function paintAll() {
    if (S.view === 'rooms') paintRooms();
    else if (S.view === 'console') paintConsole();
    else if (S.view === 'command') paintCommand();
    else if (S.view === 'leaderboard') paintLeaderboard();
    paintGuests();
    updateTour();
  }

  /* ---------- events ---------- */
  var NOP_IDS = ['rules-open', 'camera-settings-open', 'recordings-open', 'room-inventory-open', 'open-documents', 'relay-open', 'console-dock-language-add',
    'end-reset-now', 'report-issues-open', 'console-todo-open', 'relay-strip-refresh', 'camera-reconnect', 'create-room', 'admin-open', 'issues-open', 'todo-open',
    'play-btn-sound', 'sfx-stop-all', 'sfx-settings-btn', 'leaderboard-refresh'];
  document.addEventListener('click', function (e) {
    var t = e.target, el;
    if (!(t instanceof Element)) return;
    closeMenusIfOutside(t);

    if ((el = t.closest('[data-go]'))) { e.preventDefault(); showView(el.getAttribute('data-go')); return; }
    if ((el = t.closest('[data-enter]'))) { e.preventDefault(); S.room = +el.getAttribute('data-enter'); showView('console'); return; }
    if ((el = t.closest('[data-open]'))) { S.room = +el.getAttribute('data-open'); showView('console'); return; }
    if ((el = t.closest('[data-main]'))) { var p = el.getAttribute('data-main').split(':'); R(+p[0]).main = +p[1]; buildRooms(); drawFeeds(); return; }
    if ((el = t.closest('[data-ccmain]'))) { var q = el.getAttribute('data-ccmain').split(':'); R(+q[0]).main = +q[1]; buildCommand(); drawFeeds(); return; }
    if ((el = t.closest('[data-desc]'))) { var di = +el.getAttribute('data-desc'); S.descOpen[di] = !S.descOpen[di]; buildRooms(); return; }
    if (t.closest('#refresh')) { buildRooms(); return; }
    if (t.closest('[data-nop]') || (t.id && NOP_IDS.indexOf(t.id) >= 0) || t.closest(NOP_IDS.map(function (i) { return '#' + i; }).join(','))) {
      var idEl = t.closest('#play-btn-sound'); if (idEl) { toast('Ping played in the room (simulated)'); return; }
      if (t.closest('#leaderboard-refresh')) { paintLeaderboard(); return; }
      e.preventDefault(); toast(); return;
    }

    /* console */
    var v = $('#view-console');
    if (!v.hidden && v.contains(t)) {
      var ri = S.room, r = R(ri);
      if (t.closest('.btn-start')) { startGame(ri); return; }
      if (t.closest('.btn-stop')) { stopGame(ri); return; }
      if (t.closest('#add')) { addMinute(ri, 1); return; }
      if (t.closest('#subtract')) { addMinute(ri, -1); return; }
      if (t.closest('#playPause')) { togglePause(ri); return; }
      if (t.closest('#reset')) { resetClock(ri); return; }
      if (t.closest('#resume-bar-btn')) { resumeGame(ri); return; }
      if (t.closest('.send-hint')) { var ta = $('#custom-clue-input'); if (customHint(ri, ta.value)) ta.value = ''; return; }
      if (t.closest('.clear-hint')) { $('#custom-clue-input').value = ''; return; }
      if (t.closest('.remove-hint-btn')) { clearHint(ri); return; }
      if ((el = t.closest('.clue-box'))) { showHint(ri, el.getAttribute('data-clue-key')); return; }
      if ((el = t.closest('[data-info]'))) { openSolution(+el.getAttribute('data-info')); return; }
      if ((el = t.closest('[data-move]'))) {
        var mv = el.getAttribute('data-move').split(':'), ord = containerOrder(ri), at = ord.indexOf(+mv[0]), to = at + (+mv[1]);
        if (to >= 0 && to < ord.length) { ord.splice(to, 0, ord.splice(at, 1)[0]); buildClues(); }
        return;
      }
      if ((el = t.closest('[data-min]'))) { var id = +el.getAttribute('data-min'); r.mini[id] = !r.mini[id]; paintClueMarks(); return; }
      if ((el = t.closest('[data-relay]'))) { toggleRelay(ri, el.getAttribute('data-relay')); return; }
      if ((el = t.closest('.team-flag-btn'))) { setFlag(ri, el.classList.contains('fire') ? 'fire' : el.classList.contains('struggling') ? 'struggling' : 'nohints'); return; }
      if ((el = t.closest('[data-rec]'))) { e.stopPropagation(); var ci = +el.getAttribute('data-rec'); r.rec[ci] = !r.rec[ci]; tog(el, 'is-recording', r.rec[ci]); return; }
      if ((el = t.closest('.camera-tile'))) { r.sel = $$('.camera-tile').indexOf(el); paintConsole(); return; }
      if ((el = t.closest('.ptz-btn'))) { ptz(ri, el.getAttribute('data-ptz')); return; }
      if (t.closest('#leaderboard-open')) { showView('leaderboard', { room: D.rooms[ri].id }); return; }
      if (t.closest('#history-open')) { showView('leaderboard', { room: D.rooms[ri].id }); return; }
      if (t.closest('#game-history-clear')) { r.history = []; r.histKey++; paintConsole(); return; }
      if (t.closest('#console-dock-toggle')) {
        var hid = !v.classList.contains('dock-hidden');
        v.classList.toggle('dock-hidden', hid); $('#console-dock').classList.toggle('is-hidden', hid);
        var tb = $('#console-dock-toggle'); tb.setAttribute('aria-expanded', String(!hid)); tb.title = hid ? 'Show the room bar' : 'Hide the room bar'; tb.textContent = hid ? '▼' : '▲';
        return;
      }
      if (t.closest('#camera-ctl-toggle')) { var pn = $('#camera-ctl-panel'); pn.classList.toggle('hidden'); return; }
      if (t.closest('#camera-ctl-close')) { $('#camera-ctl-panel').classList.add('hidden'); return; }
      if (t.closest('#media-collapse-toggle')) {
        var ms = $('#media-section'), col = ms.classList.toggle('is-collapsed');
        $('#media-collapse-toggle').setAttribute('aria-expanded', String(!col)); return;
      }
      if ((el = t.closest('.media-section .tab'))) {
        var tab = el.getAttribute('data-tab');
        $$('.media-section .tab').forEach(function (x) { tog(x, 'active', x === el); });
        ['music', 'sound', 'video'].forEach(function (n) { tog($('#media-row-' + n), 'hidden', n !== tab); });
        return;
      }
      if (t.closest('.media-btn, .media-upload-btn')) { toast(); return; }
      if (t.closest('#start-game-close, #start-game-cancel')) { closeDetails(false); return; }
      if (t.closest('#start-game-confirm')) { closeDetails(true); return; }
      if (t.closest('#start-game-manage-staff, #start-game-add-staff')) { toast(); return; }
      if (t.closest('.solution-close')) { $('.solution-popup-container').classList.add('hidden'); return; }
    }

    /* command */
    var cv = $('#view-command');
    if (!cv.hidden && cv.contains(t)) {
      var card = t.closest('.cc-room');
      var cri = card ? +card.getAttribute('data-room') : 0;
      if ((el = t.closest('[data-cc]'))) {
        var a = el.getAttribute('data-cc');
        if (a === 'start') startGame(cri, true);
        else if (a === 'stop') stopGame(cri);
        else if (a === 'add') addMinute(cri, 1);
        else if (a === 'sub') addMinute(cri, -1);
        else if (a === 'ping') toast('Ping played in the room (simulated)');
        else if (a === 'remove') clearHint(cri);
        return;
      }
      if ((el = t.closest('[data-picker]'))) { togglePicker(el, cri); return; }
      if ((el = t.closest('.cc-hint-item'))) {
        var sidx = el.getAttribute('data-sec'); closeMenus(); showSection(cri, sidx === '' ? null : +sidx); return;
      }
      if ((el = t.closest('.cc-hint-clue'))) { showHint(cri, el.getAttribute('data-cckey')); return; }
      if (t.closest('#picker-toggle')) { var pp = $('#picker-panel'); pp.hidden = !pp.hidden; $('#picker-toggle').setAttribute('aria-expanded', String(!pp.hidden)); return; }
      if (t.closest('#cc-refresh')) { buildCommand(); return; }
      if (t.closest('.cc-picker-actions button, .cc-picker-row')) { return; }
    }

    /* leaderboard */
    var lv = $('#view-leaderboard');
    if (!lv.hidden && lv.contains(t)) {
      if (t.closest('#leaderboard-close, #leaderboard-done')) { showView(S.lbFrom === 'console' ? 'console' : 'rooms'); return; }
      if (t.closest('#leaderboard-export')) { openExport(); return; }
      if ((el = t.closest('.leaderboard-tab'))) {
        if (el.getAttribute('data-lb-tab') !== 'leaderboard') { toast(); }
        return;
      }
    }
    if ((el = t.closest('.xl-tabs [data-sheet]'))) { S.sheet = el.getAttribute('data-sheet'); paintSheet(); updateTour(); return; }
    if (t.closest('[data-close-modal]')) { closeModal(); updateTour(); return; }
    if (t.closest('#sgd-reset')) { resetDemo(); return; }
    if (t.closest('#sgd-tour-toggle') || t.closest('.sgt-fab')) { toggleTour(); return; }
  });
  document.addEventListener('change', function (e) {
    var t = e.target;
    if (t.id === 'leaderboard-room') { S.lbRoom = t.value; paintLeaderboard(); }
    else if (t.id === 'leaderboard-period') { S.lbPeriod = t.value; paintLeaderboard(); }
    else if (t.id === 'leaderboard-staff') { S.lbStaff = t.value; paintLeaderboard(); }
  });
  document.addEventListener('input', function (e) {
    if (e.target.classList && e.target.classList.contains('cc-custom-input')) paintCommand();
  });
  document.addEventListener('submit', function (e) {
    var f = e.target.closest ? e.target.closest('[data-cchint]') : null;
    if (!f) return;
    e.preventDefault();
    var inp = $('.cc-custom-input', f);
    if (customHint(+f.getAttribute('data-cchint'), inp.value)) inp.value = '';
    paintCommand();
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      if (S.modal) { closeModal(); updateTour(); }
      else if (!$('#start-game-dialog').classList.contains('hidden')) closeDetails(false);
      closeMenus();
    }
  });
  function closeMenusIfOutside(t) {
    if (!t.closest('.cc-hint-menu') && !t.closest('[data-picker]')) closeMenus();
  }
  function togglePicker(btn, ri) {
    var was = btn.getAttribute('aria-expanded') === 'true';
    closeMenus();
    if (was) return;
    btn.setAttribute('aria-expanded', 'true');
    var room = D.rooms[ri], r = R(ri), stage = $('#sgd-stage').getBoundingClientRect(), b = btn.getBoundingClientRect();
    var menu = document.createElement('div');
    menu.className = 'cc-hint-menu'; menu.setAttribute('role', 'listbox');
    var html = '<button class="cc-hint-item" type="button" role="option" data-sec=""><span class="cc-hint-item-label">None</span></button>';
    room.containers.forEach(function (c, i) {
      var used = 0; c.clues.forEach(function (q, k) { if (r.seen[c.id + ':' + k]) used++; });
      html += '<button class="cc-hint-item" type="button" role="option" data-sec="' + i + '"><span class="cc-hint-item-label">' + esc(c.name) + '</span><span class="cc-hint-count' + (used ? ' is-used' : '') + '">' + used + '/' + c.clues.length + '</span></button>';
    });
    menu.innerHTML = html;
    menu.style.left = (b.left - stage.left) + 'px'; menu.style.top = (b.bottom - stage.top + 4) + 'px'; menu.style.minWidth = b.width + 'px';
    $('#view-command').appendChild(menu);
  }
  function openSolution(id) {
    var c = D.rooms[S.room].containers.filter(function (x) { return x.id === id; })[0];
    var p = $('.solution-popup-container');
    $('.solution-title', p).textContent = c.name;
    $('.solution-text', p).innerHTML = c.sol.split('\n').map(function (l) { return '<p>' + esc(l) + '</p>'; }).join('');
    $$('.solution-input, .cancelBtn, .confirmBtn', p).forEach(function (x) { x.style.display = 'none'; });
    p.classList.remove('hidden');
  }
  function ptz(ri, dir) {
    var r = R(ri), k = ri + ':' + r.sel, p = r.pan[k] || { x: 0, y: 0 };
    var d = { 'top-left': [-1, -1], up: [0, -1], 'top-right': [1, -1], left: [-1, 0], right: [1, 0], 'bottom-left': [-1, 1], down: [0, 1], 'bottom-right': [1, 1] }[dir];
    if (dir === 'reset') p = { x: 0, y: 0 };
    else if (d) p = { x: Math.max(-2, Math.min(2, p.x + d[0] * 0.5)), y: Math.max(-2, Math.min(2, p.y + d[1] * 0.5)) };
    r.pan[k] = p;
    drawFeeds();
  }

  function resetDemo() {
    stopTour(true);
    S = freshState();
    closeDetails(false);
    $('.solution-popup-container').classList.add('hidden');
    $('#custom-clue-input').value = '';
    guests = [];
    showView('rooms');
    toast('Demo reset');
  }

  /* ---------- Guided tour ---------- */
  var CHAPTERS = ['Rooms', 'Run a game', 'Cameras and doors', 'Stop and save', 'Command centre', 'Leaderboard and export'];
  var T = { on: false, step: 0, started: false };
  function needGame(ri) { var r = R(ri); if (r.finished) resetClock(ri); if (!inGame(R(ri))) startGame(ri, true); }
  function firstTile() { return $('#view-console .clue-box'); }
  var STEPS = [
    { ch: 0, view: 'rooms', target: '#rooms .room',
      title: 'Your rooms', text: 'This is the Rooms page, the first screen in ScreenGOD. Each card is one room, with a live camera, its clue file and whether a game is running.',
      hint: 'read the card, then press Next', done: function () { return true; }, act: function () {} },
    { ch: 0, view: 'rooms', target: '#rooms .room .enter-btn',
      title: 'Open a room', text: 'The arrow in the corner of a card opens that room\'s game console. Press it now.',
      hint: 'click the highlighted arrow', done: function () { return S.view === 'console'; }, act: function () { S.room = 0; showView('console'); } },
    { ch: 1, view: 'console', target: '#view-console .btn-start',
      title: 'Start the game', text: 'Start begins the clock for the players and opens the Game Details box.',
      hint: 'click Start', pre: function () { var r = R(0); if (r.finished) resetClock(0); }, done: function () { return inGame(R(0)); }, act: function () { S.room = 0; startGame(0); } },
    { ch: 1, view: 'console', target: '#start-game-dialog .game-setup-panel',
      title: 'Game details', text: 'Type the team name, how many players and who is running the game. It all goes on the leaderboard.',
      hint: 'click Save Details', pre: function () { needGame(0); if ($('#start-game-dialog').classList.contains('hidden')) openDetails(0); },
      done: function () { return $('#start-game-dialog').classList.contains('hidden'); }, act: function () { var n = $('#start-game-team-name'); if (!n.value) n.value = 'Your team'; closeDetails(true); } },
    { ch: 1, view: 'console', target: '#view-console .command-column .timer-section',
      title: 'The game clock', text: 'The big clock is what the game master watches. +1 and -1 give or take a minute, the pause button stops the clock, and the arrow resets it.',
      hint: 'click +1 to give a minute', pre: function () { needGame(0); }, done: function () { return R(0).history.some(function (h) { return h.label === 'Time added'; }); }, act: function () { addMinute(0, 1); } },
    { ch: 1, view: 'console', target: '#view-console .clue-section .clue-box',
      title: 'Send a hint', text: 'Every square is a hint. Click one and it appears on the guest display in the room, and turns green here.',
      hint: 'click the first hint', pre: function () { needGame(0); }, done: function () { return !!R(0).shown; }, act: function () { showHint(0, '1:0'); } },
    { ch: 1, view: 'console', target: '#view-console .virtual-screen-section',
      title: 'What the players see', text: 'This is a copy of the guest display: the clock on top and your hint below it. It matches the real screen in the room.',
      hint: 'look at the preview, then press Next', pre: function () { needGame(0); if (!R(0).shown) showHint(0, '1:0'); }, done: function () { return true; }, act: function () {} },
    { ch: 1, view: 'console', target: '#view-console .remove-hint-btn',
      title: 'Take the hint away', text: 'Remove Hint clears the guest display, ready for the next one.',
      hint: 'click Remove Hint', pre: function () { needGame(0); if (!R(0).shown) showHint(0, '1:0'); }, done: function () { return R(0).disp.kind === 'none'; }, act: function () { clearHint(0); } },
    { ch: 2, view: 'console', target: '#view-console .camera-panel .camera-grid',
      title: 'Camera wall', text: 'Every camera in the room, live. Click a tile to choose it, then use the arrow pad below to turn it. These feeds are simulated.',
      hint: 'click the second camera', pre: function () { needGame(0); }, done: function () { return R(0).sel === 1; }, act: function () { R(0).sel = 1; paintConsole(); } },
    { ch: 2, view: 'console', target: '#view-console .relay-strip-items .relay-chip',
      title: 'Locks and doors', text: 'Along the bottom is one button for every lock and door in the room. Press one to release it, press again to lock it.',
      hint: 'click the first button', pre: function () { needGame(0); }, done: function () { var rl = D.rooms[0].relays[0].label; return !!R(0).released[rl]; }, act: function () { toggleRelay(0, D.rooms[0].relays[0].label); } },
    { ch: 3, view: 'console', target: '#view-console .btn-stop',
      title: 'Stop the game', text: 'When the team is out, press Stop. The game is saved as Escaped straight away, with its time and hints.',
      hint: 'click Stop', pre: function () { needGame(0); }, done: function () { return R(0).finished; }, act: function () { stopGame(0); } },
    { ch: 3, view: 'console', target: '#view-console .resume-bar',
      title: 'Stopped by mistake?', text: 'A short bar offers Resume session. The guest display now shows ESCAPED! with the final time.',
      hint: 'read the bar, then press Next', pre: function () { var r = R(0); if (!r.finished) { needGame(0); stopGame(0); } }, done: function () { return true; }, act: function () {} },
    { ch: 3, view: 'console', target: '#view-console .console-dock-rooms',
      title: 'Back to the rooms', text: 'This takes you back to the Rooms page, where the other two screens are one click away.',
      hint: 'click Rooms', done: function () { return S.view === 'rooms'; }, act: function () { showView('rooms'); } },
    { ch: 4, view: 'rooms', target: '#view-rooms [data-go="command"]',
      title: 'Command centre', text: 'Command centre puts every room on one screen. Open it from the top of the Rooms page.',
      hint: 'click Command centre', done: function () { return S.view === 'command'; }, act: function () { showView('command'); } },
    { ch: 4, view: 'command', target: '#view-command .cc-room',
      title: 'Every room at once', text: 'Each column is a room, with its clock, cameras, guest display and hint box. Start, stop, add time and send a hint without leaving this page.',
      hint: 'type a hint under Type a hint and send it, or press Next', pre: function () {}, done: function () { return true; }, act: function () {} },
    { ch: 5, view: 'rooms', target: '#view-rooms [data-go="leaderboard"]',
      title: 'Leaderboard', text: 'Back on the Rooms page, Leaderboard lists every finished game.',
      hint: 'click Leaderboard', done: function () { return S.view === 'leaderboard'; }, act: function () { showView('leaderboard'); } },
    { ch: 5, view: 'leaderboard', target: '#leaderboard-rows .is-mine, #leaderboard-rows tr',
      title: 'Your game is on it', text: 'The game you just saved is listed as yours. Use the Room, Period and Staff filters to narrow the table.',
      hint: 'look at the table, then press Next', pre: function () { if (!S.mine) { needGame(0); stopGame(0); showView('leaderboard'); } }, done: function () { return true; }, act: function () {} },
    { ch: 5, view: 'leaderboard', target: '#leaderboard-export',
      title: 'Export', text: 'Export makes a styled workbook. In this demo it opens a preview instead of downloading.',
      hint: 'click Export', done: function () { return S.modal === 'export'; }, act: function () { openExport(); } },
    { ch: 5, view: 'leaderboard', target: '.xl-tabs [data-sheet="clues"]',
      title: 'Most Used Clues', text: 'The workbook has a Summary sheet and a Most Used Clues sheet. Your own game is left out of the figures.',
      hint: 'click Most Used Clues', pre: function () { if (S.modal !== 'export') openExport(); }, done: function () { return S.sheet === 'clues'; }, act: function () { S.sheet = 'clues'; paintSheet(); } }
  ];

  var tourEls = null;
  function tourDom() {
    if (tourEls) return tourEls;
    var spot = document.createElement('div'); spot.className = 'sgt-spot'; spot.hidden = true;
    var ring = document.createElement('div'); ring.className = 'sgt-ring'; ring.hidden = true;
    var card = document.createElement('div'); card.className = 'sgt-card'; card.hidden = true; card.setAttribute('role', 'dialog'); card.setAttribute('aria-label', 'Guided tour');
    card.innerHTML = '<div class="sgt-head"><span class="sgt-step"></span><span class="sgt-chapter"></span></div><div class="sgt-bar"><i></i></div>' +
      '<div class="sgt-body"><h2 class="sgt-title"></h2><p class="sgt-text"></p><p class="sgt-status"></p></div>' +
      '<div class="sgt-buttons"><button type="button" class="sgt-btn sgt-back">Back</button><button type="button" class="sgt-btn sgt-next">Next</button></div>' +
      '<div class="sgt-foot"><button type="button" class="sgt-link sgt-stop">Stop tour</button></div>';
    var fab = document.createElement('button'); fab.type = 'button'; fab.className = 'sgt-fab'; fab.textContent = 'Guided tour';
    document.body.appendChild(spot); document.body.appendChild(ring); document.body.appendChild(card); document.body.appendChild(fab);
    $('.sgt-back', card).addEventListener('click', function () { goStep(T.step - 1); });
    $('.sgt-next', card).addEventListener('click', nextStep);
    $('.sgt-stop', card).addEventListener('click', function () { stopTour(); });
    tourEls = { spot: spot, ring: ring, card: card, fab: fab };
    return tourEls;
  }
  function tourLabel() { return T.on ? 'Stop tour' : (T.started ? 'Resume guided tour' : 'Start guided tour'); }
  function paintTourButtons() {
    var b = $('#sgd-tour-toggle');
    setText(b, tourLabel()); tog(b, 'is-on', T.on);
    var e = tourDom();
    setText(e.fab, T.on ? 'Stop tour' : (T.started ? 'Resume tour' : 'Guided tour'));
    e.fab.setAttribute('aria-label', tourLabel());
  }
  function toggleTour() { if (T.on) stopTour(); else startTour(); }
  function startTour() {
    T.on = true; T.started = true;
    goStep(T.step >= STEPS.length ? 0 : T.step);
  }
  function stopTour(silent) {
    if (!T.on && !silent) return;
    T.on = false;
    if (silent) { T.started = false; T.step = 0; }
    var e = tourDom(); e.spot.hidden = true; e.ring.hidden = true; e.card.hidden = true;
    paintTourButtons();
  }
  function goStep(n) {
    if (n < 0) n = 0;
    if (n >= STEPS.length) { T.step = STEPS.length; stopTour(); T.step = 0; T.started = false; paintTourButtons(); toast('Tour finished. Everything is still yours to explore.'); return; }
    T.step = n;
    var s = STEPS[n];
    if (S.view !== s.view) showView(s.view);
    if (s.pre) s.pre();
    if (S.view !== s.view) showView(s.view);
    paintTourButtons();
    updateTour();
    window.requestAnimationFrame(function () { scrollToTarget(); positionTour(); });
  }
  function nextStep() {
    var s = STEPS[T.step];
    if (!s.done()) s.act();
    goStep(T.step + 1);
  }
  function findTarget(sel) {
    var parts = sel.split(','), i, el;
    for (i = 0; i < parts.length; i++) {
      el = $(parts[i].trim());
      if (el && el.getClientRects().length) return el;
    }
    return null;
  }
  function scrollToTarget() {
    if (!T.on) return;
    var el = findTarget(STEPS[T.step].target);
    if (el && el.scrollIntoView) { try { el.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (x) { /* older browsers */ } }
  }
  function updateTour() {
    if (!T.on) return;
    var e = tourDom(), s = STEPS[T.step], card = e.card, done = s.done();
    card.hidden = false;
    setText($('.sgt-step', card), 'Step ' + (T.step + 1) + ' of ' + STEPS.length);
    setText($('.sgt-chapter', card), CHAPTERS[s.ch]);
    $('.sgt-bar i', card).style.width = Math.round(100 * (T.step + 1) / STEPS.length) + '%';
    setText($('.sgt-title', card), s.title);
    setText($('.sgt-text', card), s.text);
    var st = $('.sgt-status', card);
    setText(st, done ? 'Done. Press Next.' : 'Your turn: ' + s.hint + '. Or press Next and the demo does it for you.');
    tog(st, 'done', done);
    $('.sgt-back', card).disabled = T.step === 0;
    setText($('.sgt-next', card), T.step === STEPS.length - 1 ? 'Finish' : 'Next');
    positionTour();
  }
  function positionTour() {
    if (!T.on) return;
    var e = tourDom(), s = STEPS[T.step], el = findTarget(s.target), card = e.card;
    var vw = window.innerWidth, vh = window.innerHeight, pad = 6;
    if (!el) { e.spot.hidden = true; e.ring.hidden = true; card.style.left = Math.max(12, (vw - card.offsetWidth) / 2) + 'px'; card.style.top = '56px'; return; }
    var r = el.getBoundingClientRect();
    var sr = $('#sgd-stage').getBoundingClientRect();
    var x0 = Math.max(r.left, sr.left), y0 = Math.max(r.top, sr.top), x1 = Math.min(r.right, sr.right), y1 = Math.min(r.bottom, sr.bottom);
    if (x1 <= x0 || y1 <= y0) { x0 = r.left; y0 = r.top; x1 = r.right; y1 = r.bottom; }
    var box = { l: x0 - pad, t: y0 - pad, w: x1 - x0 + 2 * pad, h: y1 - y0 + 2 * pad };
    [e.spot, e.ring].forEach(function (n) { n.hidden = false; n.style.left = box.l + 'px'; n.style.top = box.t + 'px'; n.style.width = box.w + 'px'; n.style.height = box.h + 'px'; });
    var cw = card.offsetWidth || 380, ch = card.offsetHeight || 300, gap = 14, left, top;
    var spaceR = vw - (box.l + box.w), spaceL = box.l, spaceB = vh - (box.t + box.h), spaceT = box.t;
    if (spaceR >= cw + gap + 8) { left = box.l + box.w + gap; top = box.t; }
    else if (spaceL >= cw + gap + 8) { left = box.l - cw - gap; top = box.t; }
    else if (spaceB >= ch + gap + 8) { left = box.l; top = box.t + box.h + gap; }
    else if (spaceT >= ch + gap + 8) { left = box.l; top = box.t - ch - gap; }
    else { left = vw - cw - 12; top = vh - ch - 12; }
    left = Math.max(12, Math.min(vw - cw - 12, left)); top = Math.max(44, Math.min(vh - ch - 12, top));
    card.style.left = left + 'px'; card.style.top = top + 'px';
  }
  window.addEventListener('resize', function () { fitAllGuests(); positionTour(); });
  window.addEventListener('scroll', positionTour, true);

  /* ---------- init ---------- */
  function init() {
    $('#start-game-team-name-hint').textContent = 'Optional.';
    tourDom();
    paintTourButtons();
    if (window.ResizeObserver) {
      var ro = new ResizeObserver(function () { fitAllGuests(); positionTour(); });
      ro.observe($('#sgd-stage'));
    }
    $('#sgd-stage').addEventListener('scroll', positionTour, true);
    showView('rooms');
    window.setInterval(tick, 1000);
    window.setInterval(drawFeeds, REDUCED ? 1000 : 100);
    drawFeeds();
  }
  init();
})();
