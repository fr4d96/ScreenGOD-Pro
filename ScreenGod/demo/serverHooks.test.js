// The demo hooks in server/localServer.js, exercised without starting the app:
// serveFile behind a bare loopback http server (as server/staticCache.test.js
// does), and a check that every locked channel name is a real channel.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const path = require("path");

const demoMode = require("./demoMode.js");
const { serveFile } = require("../server/localServer.js");

const APP_ROOT = path.join(__dirname, "..");
const PAGES = [
  "index.html",
  "secondWindow.html",
  "command.html",
  "rooms.html",
  "leaderboard.html",
  "hints.html",
  "inventory.html",
  "login.html",
  "haAutomiser.html",
];

async function fetchPage(file, query = "") {
  const server = http.createServer((req, res) => serveFile(req, res, path.join(APP_ROOT, file)));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await new Promise((resolve, reject) => {
      http
        .get({ host: "127.0.0.1", port: server.address().port, path: "/" + query, headers: { "Accept-Encoding": "gzip" } }, (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve({ res, body: Buffer.concat(chunks).toString("utf8") }));
        })
        .on("error", reject);
    });
  } finally {
    server.close();
  }
}

test("outside demo mode no page carries the badge", async () => {
  delete process.env.DEMO_MODE;
  for (const page of PAGES) {
    const { body } = await fetchPage(page);
    assert.ok(!body.includes(demoMode.BADGE_ID), `${page} must be unchanged outside demo mode`);
  }
});

test("in demo mode every served page carries one fixed DEMO badge", async () => {
  process.env.DEMO_MODE = "1";
  try {
    for (const page of PAGES) {
      const { res, body } = await fetchPage(page);
      assert.equal(res.statusCode, 200, page);
      assert.equal(body.split(`id="${demoMode.BADGE_ID}"`).length - 1, 1, `${page} should have exactly one badge`);
      assert.match(body, />DEMO</);
      assert.match(body, /position:fixed/);
      assert.equal(res.headers["content-encoding"], undefined, "the injected page is sent uncompressed");
      assert.equal(res.headers["cache-control"], "no-store");
      // The page itself is otherwise intact.
      const original = fs.readFileSync(path.join(APP_ROOT, page), "utf8");
      // Beyond the badge, only the venue's name and logo are swapped out.
      const tourPage = demoMode.wantsTour(page, "");
      assert.equal(body.split(`id="${demoMode.TOUR_TAG_ID}"`).length - 1, tourPage ? 1 : 0, `${page} tour tag count`);
      assert.equal(
        body.replace(demoMode.badgeHtml(), "").replace(demoMode.tourTag(), ""),
        demoMode.debrand(original),
        `${page} body changed beyond the badge, the tour tag and branding`
      );
      assert.doesNotMatch(body.replace(/\/\*[\s\S]*?\*\//g, ""), /escape.?quest/i, `${page} still names the venue`);
    }
  } finally {
    delete process.env.DEMO_MODE;
  }
});

test("the tour tag never reaches the guest display or a preview page", async () => {
  process.env.DEMO_MODE = "1";
  try {
    for (const [page, query] of [["secondWindow.html", ""], ["secondWindow.html", "?preview=1&room=x"], ["index.html", "?preview=1"]]) {
      const { body } = await fetchPage(page, query);
      assert.ok(!body.includes(demoMode.TOUR_TAG_ID), `${page}${query} must not carry the tour`);
      assert.ok(body.includes(demoMode.BADGE_ID), `${page}${query} still carries the badge`);
    }
    const { body } = await fetchPage("index.html", "?room=clockwork-conservatory");
    assert.ok(body.includes(demoMode.TOUR_TAG_ID));
  } finally {
    delete process.env.DEMO_MODE;
  }
});

test("every locked channel name is a real channel somewhere in the server", () => {
  const files = [
    ...fs.readdirSync(path.join(APP_ROOT, "ipc")).filter((f) => f.endsWith(".js") && !f.endsWith(".test.js")).map((f) => path.join(APP_ROOT, "ipc", f)),
    path.join(APP_ROOT, "server", "localServer.js"),
  ];
  // analyticsService/sessionHandlers hold quoted names too; read as latin1 so
  // a stray NUL byte in a source file cannot hide a match.
  const source = files.map((file) => fs.readFileSync(file, "latin1")).join("\n");
  for (const channel of demoMode.LOCKED_CHANNELS.keys()) {
    assert.ok(source.includes(`"${channel}"`), `locked channel "${channel}" does not exist - typo?`);
  }
});

test("main.js swaps every hardware client for its fake behind isDemo", () => {
  // Line endings normalised: two needles span a line break, and the Windows
  // release runner checks main.js out with CRLF, so "\n" never matched there.
  const main = fs.readFileSync(path.join(APP_ROOT, "main.js"), "utf8").replace(/\r\n/g, "\n");
  for (const needle of [
    "isDemo\n  ? new (require(\"./demo/fakeRelay.js\").DemoRelayService)",
    "isDemo\n  ? new (require(\"./demo/fakeCameras.js\").FakeCameraService)",
    "new fakeHomeAssistant.FakeHomeAssistantClient()",
    "new fakeHomeAssistant.FakeHaWebrtcSessions()",
    "if (!isDemo) seedSolutions",
    "if (!isDemo) backupScheduler.start()",
    "Menu.setApplicationMenu(isDemo ? null : menu)",
  ]) {
    assert.ok(main.includes(needle), `main.js should contain: ${needle}`);
  }
  // The only constructions of the real clients sit in the non-demo branch.
  assert.equal((main.match(/new HomeAssistantClient\(/g) || []).length, 1);
  assert.equal((main.match(/new CameraService\(/g) || []).length, 1);
  assert.equal((main.match(/new RelayService\(/g) || []).length, 1);
});
