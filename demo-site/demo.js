/* ScreenGOD interactive demo. A simulation: all state lives in this page, nothing is fetched. */
(function () {
  'use strict';

  var REDUCED = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  /* ---------- Invented data ---------- */
  var ROOMS = [
    {
      name: "The Clockmaker's Study", duration: 3600, team: 'Brass Owls', players: 4, staff: 'Imogen', ambient: false,
      cams: ['Main room', 'Workbench', 'Hallway', 'Entrance'],
      relays: [
        { name: 'Study maglock', kind: 'lock' }, { name: 'Drawer lock', kind: 'lock' },
        { name: 'Hidden bookcase door', kind: 'door' }, { name: 'Exit door', kind: 'door', egress: true }
      ],
      clues: [
        { title: 'The pendulum', kind: 'text', text: 'Look closely at the pendulum. The numbers on the dial are not in order.' },
        { title: 'The brass key', kind: 'text', text: 'The brass key fits the drawer beneath the workbench.' },
        { title: 'Gear diagram', kind: 'image', img: 'assets/clue-gears.svg', text: '' }
      ]
    },
    {
      name: 'The Lighthouse Keeper', duration: 3600, team: 'Paper Lanterns', players: 5, staff: 'Teo', ambient: true,
      cams: ['Lamp room', 'Cellar', 'Gallery', 'Entrance'],
      relays: [
        { name: 'Lamp room maglock', kind: 'lock' }, { name: 'Chart cabinet lock', kind: 'lock' },
        { name: 'Cellar hatch door', kind: 'door' }, { name: 'Exit door', kind: 'door', egress: true }
      ],
      clues: [
        { title: 'The logbook', kind: 'text', text: 'The last page of the logbook was torn out. Check the lamp room.' },
        { title: 'Signal flags', kind: 'text', text: 'Match the flag colours to the signal chart.' },
        { title: 'Sea chart', kind: 'image', img: 'assets/clue-chart.svg', text: '' }
      ]
    },
    {
      name: 'The Midnight Express', duration: 3600, team: 'Velvet Ravens', players: 3, staff: 'Priya', ambient: true,
      cams: ['Dining car', 'Sleeper', 'Guard van', 'Entrance'],
      relays: [
        { name: 'Carriage maglock', kind: 'lock' }, { name: 'Luggage locker lock', kind: 'lock' },
        { name: 'Guard van door', kind: 'door' }, { name: 'Exit door', kind: 'door', egress: true }
      ],
      clues: [
        { title: 'The tickets', kind: 'text', text: 'The third ticket has been stamped twice.' },
        { title: 'Station names', kind: 'text', text: 'Put the station names in the order the train visits them.' },
        { title: 'Route map', kind: 'image', img: 'assets/clue-route.svg', text: '' }
      ]
    }
  ];

  var GAMES = [
    { team: 'Quiet Foxes', room: 0, res: 'escaped', t: 2412, hints: 2, players: 4, date: '12 Nov' },
    { team: 'Midnight Marmalade', room: 0, res: 'escaped', t: 2755, hints: 3, players: 5, date: '9 Nov' },
    { team: 'Lost Compass', room: 0, res: 'failed', t: 3600, hints: 5, players: 3, date: '8 Nov' },
    { team: 'Tea and Mystery', room: 0, res: 'escaped', t: 3304, hints: 4, players: 2, date: '6 Nov' },
    { team: 'Copper Kettles', room: 1, res: 'escaped', t: 2190, hints: 1, players: 4, date: '13 Nov' },
    { team: 'Moth Society', room: 1, res: 'escaped', t: 2968, hints: 3, players: 6, date: '10 Nov' },
    { team: 'Salt and Sparrow', room: 1, res: 'failed', t: 3600, hints: 4, players: 3, date: '7 Nov' },
    { team: 'Northern Lamps', room: 1, res: 'escaped', t: 3411, hints: 5, players: 4, date: '5 Nov' },
    { team: 'The Last Biscuit', room: 2, res: 'escaped', t: 2530, hints: 2, players: 5, date: '14 Nov' },
    { team: 'Hollow Pines', room: 2, res: 'escaped', t: 3077, hints: 3, players: 4, date: '11 Nov' },
    { team: 'Gilded Hares', room: 2, res: 'failed', t: 3600, hints: 6, players: 2, date: '9 Nov' },
    { team: 'Wandering Owls', room: 2, res: 'escaped', t: 3198, hints: 4, players: 3, date: '4 Nov' },
    { team: 'Cinder and Smoke', room: 0, res: 'escaped', t: 2899, hints: 2, players: 4, date: '3 Nov' },
    { team: 'Brass Buttons', room: 1, res: 'escaped', t: 2644, hints: 2, players: 5, date: '2 Nov' }
  ];

  /* Made-up counts of how often each clue was sent. Keyed by room index and clue index. */
  var CLUE_COUNTS = [[31, 24, 12], [27, 18, 22], [21, 29, 9]];

  /* ---------- Helpers ---------- */
  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function h(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  function fmt(sec) { sec = Math.max(0, Math.ceil(sec)); return pad(Math.floor(sec / 60)) + ':' + pad(sec % 60); }
  function fmtTod(d) { return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); }
  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function setText(node, v) { if (node.textContent !== v) node.textContent = v; }
  function toggleCls(node, cls, on) { if (node.classList.contains(cls) !== !!on) node.classList.toggle(cls, !!on); }

  /* ---------- State ---------- */
  var S = {
    page: 'console', sub: 'game', room: 0, rooms: [], records: [], lbFilter: -1,
    sheet: 'summary', modal: null, opener: null, tourIdx: 0, explore: false, stepDone: {}, last: Date.now()
  };

  function newRoom(i, live) {
    var def = ROOMS[i];
    var r = {
      ms: def.duration * 1000, elapsed: 0, started: false, running: false, finished: null,
      hints: [], text: '', img: '', flashN: 0, restartAt: 0, log: [],
      relays: def.relays.map(function (x) { return x.kind === 'lock' ? 'locked' : 'closed'; }),
      relockAt: [0, 0, 0, 0]
    };
    if (live) {
      r.started = true; r.running = true;
      r.ms = live.remaining * 1000; r.elapsed = (def.duration - live.remaining) * 1000;
      if (live.img) r.img = def.clues[2].img; else r.text = def.clues[live.clue].text;
      r.hints.push({ at: 600, label: live.img ? def.clues[2].title : def.clues[live.clue].title, kind: live.img ? 'Image' : 'Text' });
      r.flashN = 1;
    }
    return r;
  }
  function liveFor(i) {
    if (i === 1) return { remaining: 38 * 60 + 12, clue: 0 };
    if (i === 2) return { remaining: 11 * 60 + 40, img: true };
    return null;
  }
  function resetAll() {
    S.records = [];
    S.rooms = ROOMS.map(function (d, i) { return newRoom(i, liveFor(i)); });
  }

  /* ---------- Game actions ---------- */
  function emit(name) {
    var step = STEPS[S.tourIdx];
    if (!S.explore && step && step.done === name && !S.stepDone[S.tourIdx]) {
      S.stepDone[S.tourIdx] = true;
      paintTour();
    }
  }
  function startGame(i, silent) {
    var r = S.rooms[i];
    if (r.started || r.finished) return;
    r.started = true; r.running = true;
    if (!silent) emit('start');
    paintAll();
  }
  function togglePause(i) {
    var r = S.rooms[i];
    if (!r.started || r.finished) return;
    r.running = !r.running;
    emit(r.running ? 'resume' : 'pause');
    paintAll();
  }
  function addTime(i, sec) {
    var r = S.rooms[i];
    if (r.finished) return;
    r.ms = Math.max(1000, r.ms + sec * 1000);
    if (sec > 0) emit('addtime');
    paintAll();
  }
  function sendHint(i, label, kind, text, img) {
    var r = S.rooms[i];
    r.text = text || ''; r.img = img || '';
    r.flashN++;
    r.hints.push({ at: r.elapsed / 1000, label: label, kind: kind });
    emit(kind === 'Image' ? 'hint-image' : 'hint-text');
    paintAll();
  }
  function sendClue(i, idx) {
    var c = ROOMS[i].clues[idx];
    if (c.kind === 'image') sendHint(i, c.title, 'Image', '', c.img);
    else sendHint(i, c.title, 'Text', c.text, '');
  }
  function clearHint(i) {
    var r = S.rooms[i];
    r.text = ''; r.img = '';
    paintAll();
  }
  function dropRecord(i) {
    S.records = S.records.filter(function (g) { return g.room !== i; });
  }
  function resetRoom(i) {
    dropRecord(i);
    S.rooms[i] = newRoom(i, null);
    paintAll();
  }
  function finish(i, result, auto) {
    var r = S.rooms[i];
    if (r.finished) return;
    r.running = false; r.finished = result;
    if (!(auto && ROOMS[i].ambient)) {
      S.records.push({
        team: ROOMS[i].team, room: i, res: result, t: result === 'failed' ? ROOMS[i].duration : Math.round(r.elapsed / 1000),
        hints: r.hints.length, players: ROOMS[i].players, date: 'Just now', mine: true
      });
    }
    if (i === 0) emit('finished');
    paintAll();
  }
  function logRelay(i, msg) {
    var r = S.rooms[i];
    r.log.unshift(fmtTod(new Date()) + '  ' + msg);
    if (r.log.length > 5) r.log.length = 5;
  }
  function releaseLock(i, ch) {
    var r = S.rooms[i];
    if (r.relays[ch] !== 'locked') return;
    r.relays[ch] = 'released'; r.relockAt[ch] = Date.now() + 8000;
    logRelay(i, ROOMS[i].relays[ch].name + ' released');
    emit('release');
    paintAll();
  }
  function toggleDoor(i, ch) {
    var r = S.rooms[i];
    var opening = r.relays[ch] === 'closed';
    r.relays[ch] = opening ? 'open' : 'closed';
    logRelay(i, ROOMS[i].relays[ch].name + (opening ? ' opened' : ' closed'));
    if (opening) emit('open');
    paintAll();
  }

  function tick() {
    var now = Date.now(), dt = now - S.last;
    S.last = now;
    if (dt > 2000) dt = 250; /* tab was in the background: do not jump the clocks */
    S.rooms.forEach(function (r, i) {
      if (r.running && !r.finished) {
        r.ms -= dt; r.elapsed += dt;
        if (r.ms <= 0) { r.ms = 0; finish(i, 'failed', true); }
      }
      r.relockAt.forEach(function (t, ch) {
        if (r.relays[ch] === 'released' && now >= t) {
          r.relays[ch] = 'locked';
          logRelay(i, ROOMS[i].relays[ch].name + ' locked again');
        }
      });
      if (r.finished === 'failed' && ROOMS[i].ambient) {
        if (!r.restartAt) r.restartAt = now + 15000;
        else if (now >= r.restartAt) S.rooms[i] = newRoom(i, { remaining: 44 * 60, clue: 1 });
      }
    });
    paintAll();
  }

  /* ---------- Guest display ---------- */
  function makeGD() {
    var root = h('div', 'gd');
    root.innerHTML = '<div class="gd-bg"></div><img class="gd-img" alt=""><div class="gd-shade"></div>' +
      '<div class="gd-timer">60:00</div><div class="gd-text"></div>' +
      '<div class="gd-vignette"></div><div class="gd-flash"></div>' +
      '<div class="gd-result"><b></b><span></span></div>';
    root._r = {
      timer: $('.gd-timer', root), text: $('.gd-text', root), img: $('.gd-img', root), flash: $('.gd-flash', root),
      resB: $('.gd-result b', root), resS: $('.gd-result span', root), flashN: 0, src: ''
    };
    return root;
  }
  function paintGD(root, i) {
    var r = S.rooms[i], g = root._r, secs = Math.ceil(r.ms / 1000);
    setText(g.timer, fmt(secs));
    toggleCls(g.timer, 'amber', secs <= 600 && secs > 300);
    toggleCls(g.timer, 'red', secs <= 300);
    toggleCls(root, 'final', r.running && secs <= 60);
    toggleCls(root, 'done', !!r.finished);
    toggleCls(root, 'escaped', r.finished === 'escaped');
    toggleCls(root, 'failed', r.finished === 'failed');
    if (r.finished) {
      setText(g.resB, r.finished === 'escaped' ? 'ESCAPED' : 'TIME UP');
      setText(g.resS, ROOMS[i].team + (r.finished === 'escaped' ? ' got out in ' + fmt(r.elapsed / 1000) : ' ran out of time'));
    }
    var txt = r.text;
    if (!txt && !r.img && !r.started) txt = 'Waiting for the game to start';
    if (g.text.textContent !== txt) g.text.textContent = txt;
    toggleCls(g.text, 'gd-wait', !r.text && !r.img && !r.started);
    var src = r.img || '';
    if (g.src !== src) { g.src = src; if (src) g.img.setAttribute('src', src); else g.img.removeAttribute('src'); }
    toggleCls(root, 'has-img', !!src);
    if (g.flashN !== r.flashN) {
      g.flashN = r.flashN;
      if (!REDUCED) { g.flash.classList.remove('go'); void g.flash.offsetWidth; g.flash.classList.add('go'); }
    }
  }

  /* ---------- Cameras (simulated, drawn on canvas) ---------- */
  var PALETTES = [
    { a: '#2a1d10', b: '#0c0805', f: '#4a3822', p: '#ecc97f', tint: 'rgba(214,168,76,0.09)' },
    { a: '#10252e', b: '#05090c', f: '#25444f', p: '#9fd3e8', tint: 'rgba(61,143,174,0.10)' },
    { a: '#15261b', b: '#060a07', f: '#2c4a38', p: '#86d3a6', tint: 'rgba(47,138,92,0.10)' }
  ];
  function seeded(n) { var x = Math.sin(n * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); }

  function drawCam(canvas, t) {
    var ri = +canvas.getAttribute('data-room'), ci = +canvas.getAttribute('data-cam');
    var ctx = canvas.getContext('2d'), w = canvas.width, hgt = canvas.height, pal = PALETTES[ri];
    var grad = ctx.createLinearGradient(0, 0, 0, hgt);
    grad.addColorStop(0, pal.a); grad.addColorStop(1, pal.b);
    ctx.fillStyle = grad; ctx.fillRect(0, 0, w, hgt);
    /* floor line and furniture */
    ctx.fillStyle = 'rgba(255,255,255,0.04)'; ctx.fillRect(0, hgt * 0.55, w, hgt * 0.45);
    ctx.fillStyle = pal.f;
    for (var k = 0; k < 3; k++) {
      var fx = 20 + seeded(ri * 10 + ci * 3 + k) * (w - 110), fw = 40 + seeded(ri + ci + k * 7) * 50, fh = 22 + seeded(k + ci * 5) * 28;
      ctx.fillRect(fx, hgt * 0.62 - fh, fw, fh);
    }
    /* door on the corridor and entrance feeds follows the relay state */
    if (ci >= 2) {
      var open = S.rooms[ri].relays[ci] === 'open';
      ctx.fillStyle = open ? 'rgba(255,236,190,0.9)' : '#090705';
      ctx.fillRect(w - 62, hgt * 0.22, 40, hgt * 0.42);
      ctx.strokeStyle = pal.f; ctx.lineWidth = 3; ctx.strokeRect(w - 62, hgt * 0.22, 40, hgt * 0.42);
      if (open) {
        var lg = ctx.createRadialGradient(w - 42, hgt * 0.5, 4, w - 42, hgt * 0.5, 90);
        lg.addColorStop(0, 'rgba(255,236,190,0.35)'); lg.addColorStop(1, 'rgba(255,236,190,0)');
        ctx.fillStyle = lg; ctx.fillRect(0, 0, w, hgt);
      }
    }
    /* lamp flicker */
    var flick = REDUCED ? 0.5 : 0.5 + 0.5 * Math.sin(t * 7 + ci) * Math.sin(t * 2.3);
    var lamp = ctx.createRadialGradient(60 + ci * 40, 30, 2, 60 + ci * 40, 30, 120);
    lamp.addColorStop(0, 'rgba(255,220,150,' + (0.12 + 0.1 * flick).toFixed(3) + ')'); lamp.addColorStop(1, 'rgba(255,220,150,0)');
    ctx.fillStyle = lamp; ctx.fillRect(0, 0, w, hgt);
    /* people */
    var n = [3, 2, 1, 1][ci], base = S.rooms[ri].started ? 1 : 0.4;
    for (var p = 0; p < n; p++) {
      var x = w * 0.45 + Math.sin(t * 0.55 + p * 2.1 + ri) * w * 0.28;
      var y = hgt * 0.66 + Math.cos(t * 0.4 + p * 1.7) * hgt * 0.1;
      var glow = ctx.createRadialGradient(x, y - 8, 1, x, y - 8, 26);
      glow.addColorStop(0, 'rgba(255,255,255,' + (0.22 * base) + ')'); glow.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = glow; ctx.fillRect(x - 30, y - 40, 60, 60);
      ctx.fillStyle = pal.p; ctx.globalAlpha = 0.85 * base;
      ctx.beginPath(); ctx.arc(x, y - 22, 6, 0, 6.2832); ctx.fill();
      ctx.beginPath(); ctx.ellipse(x, y - 8, 8, 14, 0, 0, 6.2832); ctx.fill();
      ctx.globalAlpha = 1;
    }
    /* grain, scanlines, vignette, tint */
    if (!REDUCED) {
      ctx.fillStyle = 'rgba(255,255,255,0.09)';
      for (var g = 0; g < 140; g++) ctx.fillRect((Math.random() * w) | 0, (Math.random() * hgt) | 0, 1, 1);
    }
    ctx.fillStyle = 'rgba(0,0,0,0.16)';
    for (var y2 = 0; y2 < hgt; y2 += 3) ctx.fillRect(0, y2, w, 1);
    var vg = ctx.createRadialGradient(w / 2, hgt / 2, hgt * 0.4, w / 2, hgt / 2, w * 0.7);
    vg.addColorStop(0, 'rgba(0,0,0,0)'); vg.addColorStop(1, 'rgba(0,0,0,0.55)');
    ctx.fillStyle = vg; ctx.fillRect(0, 0, w, hgt);
    ctx.fillStyle = pal.tint; ctx.fillRect(0, 0, w, hgt);
    /* overlay text */
    ctx.font = '11px monospace'; ctx.textBaseline = 'top';
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.fillText('CAM ' + (ci + 1) + '  ' + ROOMS[ri].cams[ci].toUpperCase(), 8, 7);
    ctx.fillStyle = '#f5bf7a'; ctx.textAlign = 'right';
    ctx.fillText('SIMULATED', w - 8, 7);
    ctx.textAlign = 'left'; ctx.fillStyle = 'rgba(255,255,255,0.7)';
    ctx.fillText(fmtTod(new Date()), 8, hgt - 17);
  }
  function makeCam(ri, ci) {
    var box = h('div', 'cam');
    var c = document.createElement('canvas');
    c.width = 320; c.height = 180;
    c.setAttribute('data-room', ri); c.setAttribute('data-cam', ci);
    c.setAttribute('role', 'img');
    c.setAttribute('aria-label', 'Simulated camera feed: ' + ROOMS[ri].cams[ci] + ', ' + ROOMS[ri].name);
    box.appendChild(c);
    var lab = h('div', 'cam-label');
    lab.appendChild(h('span', '', ROOMS[ri].cams[ci]));
    lab.appendChild(h('em', '', 'Simulated'));
    box.appendChild(lab);
    return box;
  }
  var camStart = Date.now();
  function drawAllCams() {
    if (document.hidden) return;
    var t = REDUCED ? 0 : (Date.now() - camStart) / 1000;
    $$('canvas[data-cam]').forEach(function (c) {
      if (c.getClientRects().length) drawCam(c, t);
    });
  }

  /* ---------- Console ---------- */
  var C = {};
  var ICON_LOCK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>';
  var ICON_DOOR = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 21V4h12v17M4 21h16"/><circle cx="15" cy="12.5" r="1" fill="currentColor"/></svg>';

  function buildConsoleRoom() {
    var i = S.room, def = ROOMS[i];
    C.sel.value = String(i);
    setText(C.team, def.team);
    setText(C.teamMeta, def.players + ' players, staff ' + def.staff);
    setText(C.clueRoom, def.name);
    C.clueList.innerHTML = '';
    def.clues.forEach(function (c, idx) {
      var li = h('li', 'clue-row');
      var th = h('div', 'clue-thumb');
      if (c.kind === 'image') { var im = h('img'); im.src = c.img; im.alt = ''; th.appendChild(im); } else th.textContent = 'Text';
      var mid = h('div');
      mid.appendChild(h('div', 'clue-title', c.title));
      mid.appendChild(h('div', 'clue-text', c.kind === 'image' ? 'Image hint, shown full screen' : c.text));
      var b = h('button', 'btn small primary', 'Send');
      b.type = 'button';
      b.setAttribute('aria-label', 'Send hint: ' + c.title);
      if (idx === 0) b.setAttribute('data-tour', 'send-text');
      if (idx === 2) b.setAttribute('data-tour', 'send-image');
      b.addEventListener('click', function () { sendClue(S.room, idx); });
      li.appendChild(th); li.appendChild(mid); li.appendChild(b);
      C.clueList.appendChild(li);
    });
    C.camwall.innerHTML = '';
    for (var ci = 0; ci < 4; ci++) C.camwall.appendChild(makeCam(i, ci));
    C.relayList.innerHTML = '';
    C.relayRows = def.relays.map(function (rl, ch) {
      var li = h('li', 'relay');
      li.innerHTML = rl.kind === 'lock' ? ICON_LOCK : ICON_DOOR;
      var nm = h('div');
      nm.appendChild(h('div', 'relay-name', rl.name));
      var meta = h('div', 'relay-meta');
      nm.appendChild(meta);
      var badge = h('span', 'state-badge');
      var btn = h('button', 'btn small', '');
      btn.type = 'button';
      if (ch === 0) btn.setAttribute('data-tour', 'relay-release');
      if (ch === 3) btn.setAttribute('data-tour', 'relay-open');
      btn.addEventListener('click', function () {
        if (rl.kind === 'lock') releaseLock(S.room, ch); else toggleDoor(S.room, ch);
      });
      li.appendChild(nm); li.appendChild(badge); li.appendChild(btn);
      C.relayList.appendChild(li);
      return { li: li, meta: meta, badge: badge, btn: btn, kind: rl.kind, egress: !!rl.egress, name: rl.name };
    });
    C.hintKey = ''; C.logKey = '';
    paintAll();
  }

  function paintConsole() {
    var i = S.room, r = S.rooms[i], secs = Math.ceil(r.ms / 1000);
    setText(C.clock, fmt(secs));
    toggleCls(C.clock, 'amber', secs <= 600 && secs > 300);
    toggleCls(C.clock, 'red', secs <= 300);
    var st = r.finished === 'escaped' ? ['Escaped', 'escaped'] : r.finished ? ['Time up', 'failed'] :
      !r.started ? ['Idle', ''] : r.running ? ['Running', 'running'] : ['Paused', 'paused'];
    setText(C.status, st[0]);
    C.status.className = 'pill ' + st[1];
    C.start.disabled = r.started || !!r.finished;
    C.pause.disabled = !r.started || !!r.finished;
    setText(C.pause, r.running ? 'Pause' : 'Resume');
    C.sub1.disabled = C.add1.disabled = C.add5.disabled = !!r.finished;
    C.stop.disabled = !r.started || !!r.finished;
    paintGD(C.gd, i);
    var key = i + ':' + r.hints.length;
    if (key !== C.hintKey) {
      C.hintKey = key;
      C.hintLog.innerHTML = r.hints.length ? '' : '<li class="empty">No hints sent yet.</li>';
      r.hints.slice().reverse().forEach(function (hn) {
        var li = h('li');
        li.appendChild(h('time', '', fmt(hn.at)));
        li.appendChild(h('span', 'kind', hn.kind));
        li.appendChild(h('span', '', hn.label));
        C.hintLog.appendChild(li);
      });
    }
    {
      C.relayRows.forEach(function (row, ch) {
        var s = r.relays[ch], on = s === 'released' || s === 'open';
        toggleCls(row.li, 'on', on);
        var label = s === 'locked' ? 'Locked' : s === 'released' ? 'Released' : s === 'open' ? 'Open' : 'Closed';
        setText(row.badge, label);
        var meta = 'CH ' + (ch + 1) + ' / Board A / ' + row.kind + (row.egress ? ' / egress' : '');
        if (s === 'released') meta += ' / re-locks in ' + Math.max(0, Math.ceil((r.relockAt[ch] - Date.now()) / 1000)) + ' s';
        setText(row.meta, meta);
        if (row.kind === 'lock') { setText(row.btn, 'Release'); row.btn.disabled = s === 'released'; row.btn.setAttribute('aria-label', 'Release ' + row.name); }
        else { setText(row.btn, s === 'open' ? 'Close' : 'Open'); row.btn.disabled = false; row.btn.setAttribute('aria-label', (s === 'open' ? 'Close ' : 'Open ') + row.name); }
      });
      var lk = i + ':' + r.log.join('|');
      if (lk !== C.logKey) {
        C.logKey = lk;
        C.relayLog.innerHTML = r.log.length ? r.log.map(function (l) { return '<li>' + esc(l) + '</li>'; }).join('') : '<li>No relay activity yet.</li>';
      }
    }
  }

  function setSub(sub) {
    S.sub = sub;
    C.subGame.hidden = sub !== 'game';
    C.subCams.hidden = sub !== 'cameras';
    $$('.subtabs button').forEach(function (b) { b.setAttribute('aria-pressed', b.getAttribute('data-sub') === sub ? 'true' : 'false'); });
    if (sub === 'cameras') { emit('tab-cameras'); drawAllCams(); }
  }

  /* ---------- Command centre ---------- */
  var CC = [];
  function buildCommand() {
    var grid = $('#cc-grid');
    grid.innerHTML = '';
    ROOMS.forEach(function (def, i) {
      var card = h('button', 'cc-card');
      card.type = 'button';
      card.setAttribute('data-tour', 'cc-card-' + i);
      card.setAttribute('aria-label', 'Open the console for ' + def.name);
      var head = h('div', 'cc-card-head');
      head.appendChild(h('strong', '', def.name));
      var clock = h('span', 'cc-clock');
      head.appendChild(clock);
      card.appendChild(head);
      card.appendChild(makeCam(i, 0));
      var sub = h('div', 'cc-sub');
      var st = h('span'), hs = h('span');
      sub.appendChild(st); sub.appendChild(hs);
      card.appendChild(sub);
      var gd = makeGD();
      card.appendChild(gd);
      card.appendChild(h('span', 'cc-open', 'Open console'));
      card.addEventListener('click', function () { enterRoom(i); });
      grid.appendChild(card);
      CC.push({ clock: clock, st: st, hs: hs, gd: gd });
    });
  }
  function paintCommand() {
    var running = 0;
    CC.forEach(function (c, i) {
      var r = S.rooms[i], secs = Math.ceil(r.ms / 1000);
      if (r.running) running++;
      setText(c.clock, fmt(secs));
      toggleCls(c.clock, 'amber', secs <= 600 && secs > 300);
      toggleCls(c.clock, 'red', secs <= 300);
      setText(c.st, r.finished === 'escaped' ? 'Escaped' : r.finished ? 'Time up' : !r.started ? 'Idle' : r.running ? 'Running' : 'Paused');
      setText(c.hs, r.hints.length + (r.hints.length === 1 ? ' hint' : ' hints') + ' sent');
      paintGD(c.gd, i);
    });
    setText($('#cc-summary'), running + ' of ' + ROOMS.length + ' rooms running');
  }
  function enterRoom(i) {
    S.room = i;
    showPage('console');
    buildConsoleRoom();
    setSub('game');
    emit('enter-room');
  }
  function goCommand() { showPage('command'); emit('leave-room'); }

  /* ---------- Leaderboard ---------- */
  function allGames() { return GAMES.concat(S.records); }
  function ranked(filter) {
    var list = allGames().filter(function (g) { return filter < 0 || g.room === filter; });
    var esc2 = list.filter(function (g) { return g.res === 'escaped'; }).sort(function (a, b) { return a.t - b.t; });
    var fail = list.filter(function (g) { return g.res !== 'escaped'; });
    esc2.forEach(function (g, i) { g.rank = i + 1; });
    fail.forEach(function (g) { g.rank = 0; });
    return esc2.concat(fail);
  }
  function stats(list) {
    var e = list.filter(function (g) { return g.res === 'escaped'; });
    var avg = e.length ? e.reduce(function (a, g) { return a + g.t; }, 0) / e.length : 0;
    var hints = list.length ? list.reduce(function (a, g) { return a + g.hints; }, 0) / list.length : 0;
    return { games: list.length, escaped: e.length, rate: list.length ? Math.round(100 * e.length / list.length) : 0, avg: avg, fastest: e.length ? e[0] : null, hints: hints };
  }
  function buildChips() {
    var box = $('#lb-chips');
    box.innerHTML = '';
    var opts = [{ v: -1, l: 'All rooms' }].concat(ROOMS.map(function (d, i) { return { v: i, l: d.name }; }));
    opts.forEach(function (o) {
      var b = h('button', 'chip', o.l);
      b.type = 'button';
      b.setAttribute('aria-pressed', S.lbFilter === o.v ? 'true' : 'false');
      b.addEventListener('click', function () { S.lbFilter = o.v; buildChips(); paintLeaderboard(); });
      box.appendChild(b);
    });
  }
  function paintLeaderboard() {
    var list = ranked(S.lbFilter), st = stats(list);
    setText($('#lb-scope'), S.lbFilter < 0 ? 'All rooms' : ROOMS[S.lbFilter].name);
    $('#lb-stats').innerHTML =
      '<div class="stat"><b>' + st.games + '</b><span>Games</span></div>' +
      '<div class="stat"><b>' + st.rate + '%</b><span>Escape rate</span></div>' +
      '<div class="stat"><b>' + (st.avg ? fmt(st.avg) : '--') + '</b><span>Average time</span></div>' +
      '<div class="stat"><b>' + (st.fastest ? fmt(st.fastest.t) : '--') + '</b><span>Fastest escape</span></div>';
    $('#lb-body').innerHTML = list.map(function (g) {
      return '<tr' + (g.mine ? ' class="mine"' : '') + '><td>' + (g.rank ? '<span class="rank r' + g.rank + '">' + g.rank + '</span>' : '') + '</td>' +
        '<td>' + esc(g.team) + (g.mine ? '<span class="tag-new">Your game</span>' : '') + '</td>' +
        '<td>' + esc(ROOMS[g.room].name) + '</td>' +
        '<td><span class="res ' + g.res + '">' + (g.res === 'escaped' ? 'Escaped' : 'Time up') + '</span></td>' +
        '<td class="num">' + fmt(g.t) + '</td><td class="num">' + g.hints + '</td><td class="num">' + g.players + '</td><td>' + esc(g.date) + '</td></tr>';
    }).join('');
  }

  /* ---------- Modals ---------- */
  function placeModal() {
    var m = $('#modal'), r = $('#stage').getBoundingClientRect();
    m.style.left = r.left + 'px'; m.style.top = r.top + 'px'; m.style.width = r.width + 'px'; m.style.height = r.height + 'px';
  }
  function openModal(kind, html, wide) {
    closeModal(true);
    var m = $('#modal');
    S.opener = document.activeElement;
    m.innerHTML = '<div class="dialog' + (wide ? ' wide' : '') + '" role="dialog" aria-modal="true" aria-labelledby="dlg-title">' + html + '</div>';
    m.hidden = false; S.modal = kind;
    placeModal();
    var first = $('button:not([disabled])', m);
    if (first) first.focus();
  }
  function closeModal(quiet) {
    var m = $('#modal');
    if (m.hidden) return;
    m.hidden = true; m.innerHTML = ''; S.modal = null;
    if (!quiet && S.opener && document.body.contains(S.opener)) S.opener.focus();
  }
  function openStop() {
    openModal('stop',
      '<h2 id="dlg-title">End the game</h2><p>How did the team do? The result goes on the guest display and into the leaderboard.</p>' +
      '<div class="row"><button type="button" class="btn" data-act="cancel">Cancel</button>' +
      '<button type="button" class="btn stop" data-act="failed">Not escaped</button>' +
      '<button type="button" class="btn go" data-act="escaped" data-tour="escaped">Escaped</button></div>');
    emit('stop-open');
  }

  function sheetHtml(name) {
    var games = ranked(-1), st = stats(games), cols = '<tr><th class="row"></th>', n;
    var letters = ['A', 'B', 'C', 'D', 'E', 'F'];
    letters.forEach(function (l) { cols += '<th class="col">' + l + '</th>'; });
    cols += '</tr>';
    var rows = '', rn = 0;
    function row(cells, cls) { rn++; rows += '<tr' + (cls ? ' class="' + cls + '"' : '') + '><th class="row">' + rn + '</th>' + cells + '</tr>'; }
    if (name === 'summary') {
      row('<td colspan="6" class="title">ScreenGOD Leaderboard: Summary</td>');
      row('<td colspan="6">Demo data. Made-up teams, rooms and times.</td>');
      row('<td class="hd" colspan="2">Measure</td><td class="hd" colspan="4">Value</td>');
      [['Games played', st.games], ['Escaped', st.escaped], ['Escape rate', st.rate + '%'],
        ['Average escape time', fmt(st.avg)], ['Fastest escape', st.fastest ? fmt(st.fastest.t) + ' (' + st.fastest.team + ')' : '--'],
        ['Hints per game', st.hints.toFixed(1)]].forEach(function (p, i) {
        row('<td colspan="2">' + esc(p[0]) + '</td><td colspan="4" class="n" style="text-align:left">' + esc(p[1]) + '</td>', i % 2 ? 'band' : '');
      });
      row('<td colspan="6"></td>');
      row('<td class="hd">Room</td><td class="hd n">Games</td><td class="hd n">Escaped</td><td class="hd n">Escape rate</td><td class="hd n">Fastest</td><td class="hd n">Hints per game</td>');
      ROOMS.forEach(function (d, i) {
        var s = stats(ranked(i));
        row('<td>' + esc(d.name) + '</td><td class="n">' + s.games + '</td><td class="n">' + s.escaped + '</td><td class="n">' + s.rate + '%</td><td class="n">' + (s.fastest ? fmt(s.fastest.t) : '--') + '</td><td class="n">' + s.hints.toFixed(1) + '</td>', i % 2 ? 'band' : '');
      });
    } else {
      var all = [];
      ROOMS.forEach(function (d, i) { d.clues.forEach(function (c, k) { all.push({ room: d.name, clue: c.kind === 'image' ? c.title + ' (image)' : c.title, n: CLUE_COUNTS[i][k] }); }); });
      all.sort(function (a, b) { return b.n - a.n; });
      var max = all[0].n, total = all.reduce(function (a, c) { return a + c.n; }, 0);
      row('<td colspan="6" class="title">Most Used Clues</td>');
      row('<td colspan="6">Hints that actually reached the players, most sent first.</td>');
      row('<td class="hd">Room</td><td class="hd" colspan="2">Clue</td><td class="hd n">Times sent</td><td class="hd" colspan="2">Share of all hints</td>');
      all.forEach(function (c, i) {
        n = Math.round(100 * c.n / total);
        row('<td>' + esc(c.room) + '</td><td colspan="2">' + esc(c.clue) + '</td><td class="n">' + c.n + '</td><td colspan="2"><span class="bar" style="width:' + Math.round(110 * c.n / max) + 'px"></span>' + n + '%</td>', i % 2 ? 'band' : '');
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
    S.sheet = 'summary';
    openModal('export',
      '<h2 id="dlg-title">Export preview</h2>' +
      '<p>In the app, Export saves a styled workbook. Here you can look inside it; nothing is downloaded.</p>' +
      '<div class="xl"><div class="xl-bar"><span>ScreenGOD-Leaderboard.xlsx</span><span>Preview only</span></div>' +
      '<div class="xl-grid" id="xl-grid" tabindex="0" aria-label="Workbook preview"></div>' +
      '<div class="xl-tabs" role="tablist" aria-label="Sheets">' +
      '<button type="button" role="tab" data-sheet="summary" data-tour="sheet-tab-summary">Summary</button>' +
      '<button type="button" role="tab" data-sheet="clues" data-tour="sheet-tab-clues">Most Used Clues</button></div></div>' +
      '<div class="row"><button type="button" class="btn" disabled>Download is off in this demo</button>' +
      '<button type="button" class="btn primary" data-act="cancel">Close</button></div>', true);
    paintSheet();
    emit('export-open');
  }

  /* ---------- Pages ---------- */
  function showPage(p) {
    S.page = p;
    closeModal(true);
    ['console', 'command', 'leaderboard'].forEach(function (v) { $('#view-' + v).hidden = v !== p; });
    $$('.nav [data-page]').forEach(function (b) {
      if (b.getAttribute('data-page') === p) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    if (p === 'leaderboard') { buildChips(); paintLeaderboard(); }
    paintAll();
    drawAllCams();
  }

  function paintAll() {
    if (!C.clock) return;
    if (S.page === 'console') paintConsole();
    else if (S.page === 'command') paintCommand();
  }

  /* ---------- Guided tour ---------- */
  var CHAPTERS = [
    { name: 'Run a game', line: 'Run a game: one console, one clock, one guest screen.' },
    { name: 'Cameras and relays', line: 'Cameras and relays: see the room, release the locks, open the doors.' },
    { name: 'Command centre', line: 'Command centre: every room at once, one click from its console.' },
    { name: 'Leaderboard and export', line: 'Leaderboard and export: every game on the record.' }
  ];
  function ensureRunning() {
    var r = S.rooms[0];
    if (r.finished) resetRoom(0);
    if (!S.rooms[0].started) startGame(0, true);
  }
  var STEPS = [
    { ch: 0, view: 'console', sub: 'game', room: 0, target: '[data-tour="start"]', done: 'start',
      title: 'Start the clock', text: 'Press Start. The clock begins on the console, and the guest display beside it starts counting down for the players.',
      hint: 'click the highlighted Start button',
      onEnter: function () { if (S.rooms[0].finished) resetRoom(0); },
      check: function () { return S.rooms[0].started; }, auto: function () { startGame(0); } },
    { ch: 0, view: 'console', sub: 'game', room: 0, target: '[data-tour="playpause"]', done: 'pause',
      title: 'Pause and resume', text: 'Pause stops the clock on both screens. Press it now, then press Resume to carry on. Next resumes the clock for you.',
      hint: 'click Pause', onEnter: ensureRunning,
      onLeave: function () { var r = S.rooms[0]; if (r.started && !r.running && !r.finished) togglePause(0); },
      auto: function () { togglePause(0); } },
    { ch: 0, view: 'console', sub: 'game', room: 0, target: '[data-tour="add5"]', done: 'addtime',
      title: 'Add time', text: 'Add minutes as a goodwill gesture, or take them off with the minus button. Watch the clock jump on both screens.',
      hint: 'click +5 min', onEnter: ensureRunning, auto: function () { addTime(0, 300); } },
    { ch: 0, view: 'console', sub: 'game', room: 0, target: '[data-tour="send-text"]', done: 'hint-text',
      title: 'Send a text hint', text: 'Each clue on the board has a Send button. The text appears on the players’ screen with a soft glow, and the hint is logged.',
      hint: 'click Send on the first clue', onEnter: ensureRunning, auto: function () { sendClue(0, 0); } },
    { ch: 0, view: 'console', sub: 'game', room: 0, target: '[data-tour="send-image"]', done: 'hint-image',
      title: 'Send an image hint', text: 'Image hints fill the guest display. You can also type your own hint in the box under the clue board.',
      hint: 'click Send on the gear diagram', onEnter: ensureRunning, auto: function () { sendClue(0, 2); } },
    { ch: 0, view: 'console', sub: 'game', room: 0, target: '[data-tour="stop"]', done: 'stop-open',
      title: 'End the game', text: 'When the team is out, press Stop to close the game.',
      hint: 'click Stop', onEnter: ensureRunning, auto: function () { openStop(); } },
    { ch: 0, view: 'console', sub: 'game', room: 0, target: '[data-tour="escaped"]', done: 'finished',
      title: 'Finish as escaped', text: 'Choose Escaped. The guest display shows the result, the clock stops, and the game is saved to the leaderboard (you will see it in chapter 4).',
      hint: 'click Escaped',
      onEnter: function () { ensureRunning(); if (!S.rooms[0].finished) openStop(); },
      check: function () { return !!S.rooms[0].finished; }, auto: function () { finish(0, 'escaped'); closeModal(); } },

    { ch: 1, view: 'console', sub: 'game', room: 0, target: '[data-tour="tab-cameras"]', done: 'tab-cameras',
      title: 'Open the cameras', text: 'The Cameras tab holds the room’s camera wall and its relay board.',
      hint: 'click Cameras', check: function () { return S.sub === 'cameras'; }, auto: function () { setSub('cameras'); } },
    { ch: 1, view: 'console', sub: 'cameras', room: 0, target: '[data-tour="camwall"]',
      title: 'Watch the wall', text: 'Up to four cameras per room. These feeds are simulated and labelled as such; in the app each tile is live video.',
      hint: '' },
    { ch: 1, view: 'console', sub: 'cameras', room: 0, target: '[data-tour="relay-release"]', done: 'release',
      title: 'Release a maglock', text: 'Release the study maglock. The channel changes to Released and re-locks by itself after a short pulse.',
      hint: 'click Release on the Study maglock', check: function () { return S.rooms[0].relays[0] !== 'locked'; },
      auto: function () { releaseLock(0, 0); } },
    { ch: 1, view: 'console', sub: 'cameras', room: 0, target: '[data-tour="relay-open"]', done: 'open',
      title: 'Open a door', text: 'Open the exit door. Its channel switches to Open and the Entrance camera lights up as the door swings wide.',
      hint: 'click Open on the Exit door', check: function () { return S.rooms[0].relays[3] === 'open'; },
      auto: function () { if (S.rooms[0].relays[3] !== 'open') toggleDoor(0, 3); } },

    { ch: 2, view: 'command', target: '[data-tour="ccgrid"]',
      title: 'Three rooms at once', text: 'Every room gets a camera tile and a live copy of its guest display. Each clock runs on its own. The first room is the game you just played.',
      hint: '' },
    { ch: 2, view: 'command', target: '[data-tour="cc-card-1"]', done: 'enter-room',
      title: 'Drop into a room', text: 'Click a room to open its console.',
      hint: 'click The Lighthouse Keeper', auto: function () { enterRoom(1); } },
    { ch: 2, view: 'console', sub: 'game', room: 1, target: '[data-tour="back-cc"]', done: 'leave-room',
      title: 'Back to the command centre', text: 'This is that room’s own console, with its own clock, clue board and guest display mirror. Head back to the grid when you are done.',
      hint: 'click Command centre', auto: function () { goCommand(); } },

    { ch: 3, view: 'leaderboard', target: '[data-tour="lb-table"]',
      title: 'Every game on the record', text: 'Teams ranked by escape time, filterable by room. Your own game from chapter 1 is in the table if you finished it.',
      hint: '' },
    { ch: 3, view: 'leaderboard', target: '[data-tour="export"]', done: 'export-open',
      title: 'Export the results', text: 'Export normally saves a styled workbook. In this demo it opens a preview instead of downloading.',
      hint: 'click Export', auto: function () { openExport(); } },
    { ch: 3, view: 'leaderboard', target: '[data-tour="sheet-tab-clues"]', done: 'sheet-clues',
      title: 'Switch sheets', text: 'The workbook opens on the Summary sheet. The Most Used Clues sheet shows which hints game masters send most.',
      hint: 'click Most Used Clues', onEnter: function () { openExport(); },
      check: function () { return false; }, auto: function () { S.sheet = 'clues'; paintSheet(); } },
    { ch: 3, view: 'leaderboard', target: null,
      title: 'That is the tour', text: 'You have run a game, steered the cameras and locks, watched three rooms and exported the results. Everything is still live: explore freely or restart.',
      hint: '' }
  ];

  function paintTour() {
    var step = STEPS[S.tourIdx], done = !!S.stepDone[S.tourIdx];
    $('#tour-guided').hidden = S.explore;
    $('#tour-free').hidden = !S.explore;
    $$('#chapters button').forEach(function (b, i) {
      if (!S.explore && i === step.ch) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current');
    });
    if (S.explore) { $('#spot').hidden = true; return; }
    setText($('#chapter-line'), CHAPTERS[step.ch].line);
    setText($('#step-count'), 'Step ' + (S.tourIdx + 1) + ' of ' + STEPS.length);
    $('#progress-bar').style.width = Math.round(100 * (S.tourIdx + 1) / STEPS.length) + '%';
    setText($('#step-title'), step.title);
    setText($('#step-text'), step.text);
    var status = $('#step-status');
    if (step.done) {
      status.className = 'step-status' + (done ? ' done' : '');
      setText(status, done ? 'Done. Press Next to continue.' : 'Your turn: ' + step.hint + '. Or press Next and we will do it for you.');
    } else { status.className = 'step-status'; setText(status, ''); }
    var last = S.tourIdx === STEPS.length - 1;
    setText($('#tour-next'), last ? 'Finish' : 'Next');
    $('#tour-back').disabled = S.tourIdx === 0;
  }

  function goStep(n) {
    var old = STEPS[S.tourIdx];
    S.explore = false;
    S.tourIdx = Math.max(0, Math.min(STEPS.length - 1, n));
    var step = STEPS[S.tourIdx];
    closeModal(true);
    if (step.view === 'console') {
      S.room = step.room; showPage('console'); buildConsoleRoom(); setSub(step.sub);
    } else showPage(step.view);
    S.stepDone[S.tourIdx] = !!(step.check && step.check());
    if (step.onEnter) step.onEnter();
    paintTour(); paintAll();
    S.scrolled = false;
  }
  function next() {
    var step = STEPS[S.tourIdx];
    if (S.tourIdx === STEPS.length - 1) { setExplore(true); return; }
    if (step.done && !S.stepDone[S.tourIdx] && step.auto) step.auto();
    if (step.onLeave) step.onLeave();
    goStep(S.tourIdx + 1);
  }
  function setExplore(on) {
    S.explore = on;
    if (!on) { goStep(S.tourIdx); return; }
    closeModal(true);
    paintTour();
  }
  function restartTour() {
    resetAll(); S.stepDone = {}; S.lbFilter = -1;
    goStep(0);
  }

  function findTarget(sel) {
    var list = $$(sel);
    for (var i = 0; i < list.length; i++) if (list[i].getClientRects().length) return list[i];
    return null;
  }
  function placeSpot() {
    var spot = $('#spot'), step = STEPS[S.tourIdx], show = $('#tour-show');
    if (S.explore || !step.target) { spot.hidden = true; show.hidden = true; return; }
    var t = findTarget(step.target);
    if (!t) { spot.hidden = true; show.hidden = !(step.view); return; }
    show.hidden = true;
    if (!S.scrolled) { S.scrolled = true; t.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'auto' }); }
    var r = t.getBoundingClientRect(), pad2 = 5;
    spot.hidden = false;
    spot.style.left = (r.left - pad2) + 'px'; spot.style.top = (r.top - pad2) + 'px';
    spot.style.width = (r.width + pad2 * 2) + 'px'; spot.style.height = (r.height + pad2 * 2) + 'px';
  }
  function spotLoop() { placeSpot(); window.requestAnimationFrame(spotLoop); }

  /* ---------- Wiring ---------- */
  function init() {
    C.sel = $('#room-select'); C.team = $('#team-name'); C.teamMeta = $('#team-meta'); C.clock = $('#clock');
    C.status = $('#status'); C.start = $('#btn-start'); C.pause = $('#btn-pause'); C.sub1 = $('#btn-sub1');
    C.add1 = $('#btn-add1'); C.add5 = $('#btn-add5'); C.stop = $('#btn-stop');
    C.clueRoom = $('#clue-room'); C.clueList = $('#clue-list'); C.hintLog = $('#hint-log');
    C.camwall = $('#camwall'); C.relayList = $('#relay-list'); C.relayLog = $('#relay-log');
    C.subGame = $('#sub-game'); C.subCams = $('#sub-cameras');
    C.gd = makeGD(); $('#gd-main').appendChild(C.gd);
    C.relayRows = [];

    resetAll();
    ROOMS.forEach(function (d, i) { var o = h('option', '', d.name); o.value = String(i); C.sel.appendChild(o); });
    buildCommand();

    C.sel.addEventListener('change', function () { S.room = +C.sel.value; buildConsoleRoom(); });
    $$('.subtabs button').forEach(function (b) { b.addEventListener('click', function () { setSub(b.getAttribute('data-sub')); }); });
    C.start.addEventListener('click', function () { startGame(S.room); });
    C.pause.addEventListener('click', function () { togglePause(S.room); });
    C.sub1.addEventListener('click', function () { addTime(S.room, -60); });
    C.add1.addEventListener('click', function () { addTime(S.room, 60); });
    C.add5.addEventListener('click', function () { addTime(S.room, 300); });
    $('#btn-reset').addEventListener('click', function () { resetRoom(S.room); });
    C.stop.addEventListener('click', function () { openStop(); });
    $('#compose').addEventListener('submit', function (e) {
      e.preventDefault();
      var inp = $('#custom-hint'), v = inp.value.trim();
      if (!v) return;
      sendHint(S.room, 'Custom hint', 'Text', v, '');
      inp.value = '';
    });
    $('#clear-hint').addEventListener('click', function () { clearHint(S.room); });
    $('#back-cc').addEventListener('click', goCommand);
    $('#btn-export').addEventListener('click', openExport);
    $('#reset-demo').addEventListener('click', function () {
      resetAll(); S.stepDone = {};
      if (S.explore) { closeModal(true); buildConsoleRoom(); if (S.page === 'leaderboard') paintLeaderboard(); paintAll(); }
      else goStep(S.tourIdx);
    });
    $$('.nav [data-page]').forEach(function (b) {
      b.addEventListener('click', function () {
        var p = b.getAttribute('data-page');
        showPage(p);
        if (p === 'console') { buildConsoleRoom(); setSub(S.sub); }
      });
    });

    $('#modal').addEventListener('click', function (e) {
      if (e.target === this) { closeModal(); return; }
      var t = e.target.closest('[data-act]'), sh = e.target.closest('[data-sheet]');
      if (sh) { S.sheet = sh.getAttribute('data-sheet'); paintSheet(); if (S.sheet === 'clues') emit('sheet-clues'); return; }
      if (!t) return;
      var act = t.getAttribute('data-act');
      if (act === 'cancel') closeModal();
      else if (act === 'escaped' || act === 'failed') { finish(S.room, act); closeModal(true); }
    });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && S.modal) closeModal(); });
    window.addEventListener('resize', function () { if (S.modal) placeModal(); });

    CHAPTERS.forEach(function (c, i) {
      var b = h('button', '', (i + 1) + '. ' + c.name);
      b.type = 'button';
      b.addEventListener('click', function () {
        var idx = 0;
        STEPS.some(function (s, k) { if (s.ch === i) { idx = k; return true; } return false; });
        goStep(idx);
      });
      $('#chapters').appendChild(b);
    });
    $('#tour-back').addEventListener('click', function () { goStep(S.tourIdx - 1); });
    $('#tour-next').addEventListener('click', next);
    $('#tour-explore').addEventListener('click', function () { setExplore(true); });
    $('#tour-resume').addEventListener('click', function () { setExplore(false); });
    $('#tour-restart').addEventListener('click', restartTour);
    $('#tour-restart2').addEventListener('click', restartTour);
    $('#tour-show').addEventListener('click', function () { goStep(S.tourIdx); });

    goStep(0);
    setInterval(tick, 250);
    setInterval(drawAllCams, REDUCED ? 1000 : 70);
    window.requestAnimationFrame(spotLoop);
  }

  init();
}());
