// The guided tour: the injection helper in demoMode.js and the pure logic in
// demo/tour.js (steps, saved state, card placement). The browser half of
// tour.js is not run here.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const demoMode = require("./demoMode.js");
const tour = require("./tour.js");

const PAGE = "<html><body><p>hi</p></body></html>";

test("injectTour adds exactly one tour tag to each tour page", () => {
  for (const file of ["rooms.html", "index.html", "command.html", "leaderboard.html"]) {
    const out = demoMode.injectTour(PAGE, file, "?room=x");
    assert.equal(out.split(demoMode.TOUR_TAG_ID).length - 1, 1, file);
    assert.ok(out.indexOf(demoMode.tourTag()) < out.toLowerCase().lastIndexOf("</body>"));
    // Twice is still once.
    assert.equal(demoMode.injectTour(out, file, "").split(demoMode.TOUR_TAG_ID).length - 1, 1);
  }
});

test("injectTour leaves the guest display, previews and other pages alone", () => {
  assert.equal(demoMode.injectTour(PAGE, "secondWindow.html", ""), PAGE);
  assert.equal(demoMode.injectTour(PAGE, "secondWindow.html", "?room=x"), PAGE);
  assert.equal(demoMode.injectTour(PAGE, "index.html", "?preview=1"), PAGE);
  assert.equal(demoMode.injectTour(PAGE, "command.html", "?a=1&preview=1"), PAGE);
  assert.equal(demoMode.injectTour(PAGE, "login.html", ""), PAGE);
  assert.equal(demoMode.injectTour(PAGE, "", ""), PAGE);
});

test("the tag points at the demo-only script, which exists", () => {
  assert.match(demoMode.tourTag(), /src="\/demo-tour\.js"/);
  assert.ok(fs.existsSync(path.join(__dirname, "tour.js")));
});

test("non-demo serving is unchanged: the hook is only reached from the demo branch", () => {
  const server = fs.readFileSync(path.join(__dirname, "..", "server", "localServer.js"), "utf8");
  const demoBranch = server.indexOf('ext === ".html" && demoMode.isDemo()');
  const inject = server.indexOf("demoMode.injectTour(");
  assert.ok(demoBranch > 0 && inject > demoBranch);
  assert.ok(server.includes("demoMode.isDemo() && url.pathname === demoMode.TOUR_SCRIPT_URL"));
});

test("steps: chapters are contiguous and counted", () => {
  assert.deepEqual(tour.chapterCounts(), [2, 10, 4, 2, 2]);
  assert.equal(tour.STEPS.length, 20);
  let last = 0;
  for (const s of tour.STEPS) {
    assert.ok(s.ch >= last && s.ch - last <= 1);
    last = s.ch;
    assert.ok(tour.PAGES[s.page], s.page);
    assert.ok(s.find && s.find.sel);
    assert.ok(["next", "click", "start"].includes(s.kind));
    if (s.kind !== "next") assert.ok(s.hint, `${s.title} needs a hint line`);
  }
  assert.equal(tour.STEPS.filter((s) => s.last).length, 1);
  assert.ok(tour.STEPS[tour.STEPS.length - 1].last);
});

test("steps: the pop-up note comes before Start, and the export is never auto-clicked", () => {
  const titles = tour.STEPS.map((s) => s.title);
  const note = tour.STEPS.findIndex((s) => s.guestLink);
  const start = tour.STEPS.findIndex((s) => s.kind === "start");
  assert.ok(note >= 0 && note < start);
  assert.match(tour.STEPS[note].text, /pop-up/);
  const exp = tour.STEPS.find((s) => s.find.sel === "#leaderboard-export");
  assert.equal(exp.kind, "next");
  assert.ok(titles.length);
});

test("steps: no ellipsis and no venue name in any visible text", () => {
  const source = fs.readFileSync(path.join(__dirname, "tour.js"), "utf8");
  const strings = JSON.stringify(tour.STEPS) + source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.ok(!strings.includes("…"));
  assert.ok(!/\.\.\./.test(JSON.stringify(tour.STEPS)));
  assert.doesNotMatch(strings, /escape.?quest/i);
});

test("query switches: tour=1 restarts, tour=0 turns off, otherwise saved state wins", () => {
  const n = tour.STEPS.length;
  const saved = { status: "active", step: 5 };
  assert.deepEqual(tour.initialState(null, "", n), { status: "active", step: 0 });
  assert.deepEqual(tour.initialState(saved, "", n), { status: "active", step: 5 });
  assert.deepEqual(tour.initialState(saved, "?tour=1", n), { status: "active", step: 0 });
  assert.deepEqual(tour.initialState(saved, "?room=a&tour=0", n), { status: "skipped", step: 5 });
  assert.deepEqual(tour.initialState(null, "?tour=0", n), { status: "skipped", step: 0 });
  assert.deepEqual(tour.initialState({ status: "skipped", step: 3 }, "", n), { status: "skipped", step: 3 });
  assert.deepEqual(tour.initialState({ status: "done", step: 18 }, "?tour=1", n), { status: "active", step: 0 });
});

test("saved state: bad data is ignored, steps are clamped, the button resumes or restarts", () => {
  const n = tour.STEPS.length;
  assert.equal(tour.parseStored("not json", n), null);
  assert.equal(tour.parseStored(JSON.stringify({ status: "weird", step: 1 }), n), null);
  assert.equal(tour.parseStored(null, n), null);
  assert.deepEqual(tour.parseStored(JSON.stringify({ status: "active", step: 999 }), n), { status: "active", step: n - 1 });
  assert.deepEqual(tour.parseStored(JSON.stringify({ status: "skipped", step: -4 }), n), { status: "skipped", step: 0 });
  assert.deepEqual(tour.resumeState({ status: "skipped", step: 7 }, n), { status: "active", step: 7 });
  assert.deepEqual(tour.resumeState({ status: "done", step: n - 1 }, n), { status: "active", step: 0 });
});

test("pages: path to key, and the console must be the demo room", () => {
  assert.equal(tour.pageKeyFor("/rooms.html"), "rooms");
  assert.equal(tour.pageKeyFor("/command.html"), "command");
  assert.equal(tour.pageKeyFor("/leaderboard.html"), "leaderboard");
  assert.equal(tour.pageKeyFor("/index.html"), "console");
  assert.equal(tour.pageKeyFor("/"), "console");
  assert.equal(tour.pageKeyFor("/secondWindow.html"), null);
  const startStep = tour.STEPS.find((s) => s.kind === "start");
  assert.equal(tour.pageMatches(startStep, "console", "?room=clockwork-conservatory"), true);
  assert.equal(tour.pageMatches(startStep, "console", "?room=lighthouse-keepers-secret"), false);
  assert.equal(tour.pageMatches(startStep, "rooms", ""), false);
  assert.equal(tour.pageMatches(tour.STEPS[0], "rooms", ""), true);
});

const VIEW = { width: 1280, height: 800 };
const CARD = { width: 400, height: 380 };
const BADGE = [{ left: 0, top: 360, right: 30, bottom: 470 }];
const hits = (a, b) => Math.min(a.right, b.right) > Math.max(a.left, b.left) && Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top);
const box = (pos) => ({ left: pos.left, top: pos.top, right: pos.left + CARD.width, bottom: pos.top + CARD.height });

test("placeCard puts the card beside the target, clear of it and the badge", () => {
  const targets = [
    { left: 100, top: 100, right: 300, bottom: 160 },
    { left: 900, top: 300, right: 1100, bottom: 360 },
    { left: 40, top: 380, right: 200, bottom: 440 },
    { left: 500, top: 700, right: 760, bottom: 780 },
    { left: 20, top: 20, right: 120, bottom: 60 },
  ];
  for (const t of targets) {
    const pos = tourPlace(t);
    assert.ok(!hits(box(pos), t), `card covers target ${JSON.stringify(t)} at ${JSON.stringify(pos)}`);
    assert.ok(!hits(box(pos), BADGE[0]), `card covers the badge for ${JSON.stringify(t)}`);
    assert.ok(pos.left >= 0 && pos.top >= 0 && pos.left + CARD.width <= VIEW.width && pos.top + CARD.height <= VIEW.height);
  }
});

function tourPlace(t) {
  return tour.placeCard(t, CARD, VIEW, BADGE);
}

test("placeCard prefers the right, then left, below, above", () => {
  assert.equal(tourPlace({ left: 100, top: 100, right: 300, bottom: 160 }).side, "right");
  assert.equal(tourPlace({ left: 1000, top: 100, right: 1200, bottom: 160 }).side, "left");
  assert.equal(tourPlace({ left: 60, top: 100, right: 1240, bottom: 160 }).side, "below");
  assert.equal(tourPlace({ left: 60, top: 600, right: 1240, bottom: 660 }).side, "above");
});

test("placeCard falls back to the least-overlapping spot for a target that fills the screen", () => {
  const pos = tourPlace({ left: 0, top: 0, right: 1280, bottom: 800 });
  assert.ok(pos.left + CARD.width <= VIEW.width && pos.top + CARD.height <= VIEW.height);
  assert.ok(pos.left >= 0 && pos.top >= 0);
});
