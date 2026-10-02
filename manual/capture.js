// Screenshots ScreenGOD's own pages for the manual. Read-only: it only clicks
// buttons that OPEN panels - never Start, Stop, a relay, a save, or a delete.
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const BASE = 'http://127.0.0.1:4173';
const ROOM = 'jp-jackpot-in-the-miner-s-cottage';
const OUT = process.env.SHOT_DIR;

const SHOTS = [
  { name: 'rooms', url: '/rooms.html' },
  { name: 'console', url: `/index.html?room=${ROOM}` },
  { name: 'console-media', url: `/index.html?room=${ROOM}`, click: ['.media-toggle, #media-toggle, [data-media-toggle]'] },
  { name: 'relays', url: `/index.html?room=${ROOM}`, click: ['#relay-open'] },
  { name: 'lights', url: `/index.html?room=${ROOM}`, click: ['#lights-open'] },
  { name: 'ai-assist', url: `/index.html?room=${ROOM}`, click: ['#ai-assist-open'] },
  { name: 'documents', url: `/index.html?room=${ROOM}`, click: ['#open-documents'] },
  { name: 'room-inventory', url: `/index.html?room=${ROOM}`, click: ['#room-inventory-open'] },
  { name: 'camera-settings', url: `/index.html?room=${ROOM}`, click: ['#camera-settings-open'] },
  { name: 'leaderboard-modal', url: `/index.html?room=${ROOM}`, click: ['#leaderboard-open'] },
  { name: 'history-modal', url: `/index.html?room=${ROOM}`, click: ['#history-open'] },
  { name: 'command', url: '/command.html' },
  { name: 'leaderboard', url: '/leaderboard.html' },
  { name: 'inventory', url: '/inventory.html' },
  { name: 'ha-linker', url: '/haAutomiser.html' },
  { name: 'players-screen', url: `/secondWindow.html?room=${ROOM}` },
  { name: 'login', url: '/login.html' },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.on('window-all-closed', () => {});

app.whenReady().then(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  for (const shot of SHOTS) {
    const win = new BrowserWindow({ show: false, width: 1440, height: 900 });
    try {
      await win.loadURL(BASE + shot.url).catch((e) => console.log(`WARN ${shot.name}: ${e.message.split(' loading')[0]}`));
      await sleep(4000);
      for (const sel of shot.click || []) {
        const hit = await win.webContents.executeJavaScript(
          `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`
        );
        if (!hit) console.log(`MISS ${shot.name}: ${sel}`);
        await sleep(2500);
      }
      const finalUrl = win.webContents.getURL();
      const img = await win.webContents.capturePage();
      fs.writeFileSync(path.join(OUT, shot.name + '.png'), img.toPNG());
      console.log(`OK ${shot.name}${finalUrl.includes('login') && shot.name !== 'login' ? ' (REDIRECTED TO LOGIN)' : ''}`);
    } catch (e) {
      console.log(`FAIL ${shot.name}: ${e.message}`);
    }
    win.destroy();
  }
  app.quit();
});
