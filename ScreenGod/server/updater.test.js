const test = require("node:test");
const assert = require("node:assert");

const updater = require("./updater.js");

// What these tests are for.
//
// This module answers two questions that are invisible when wrong. "Is there a
// newer build?" compared badly gives a venue the wrong version - or, worse,
// tells an admin nothing is waiting when something is. "Is it safe to apply?"
// answered too generously restarts a PC with a team in the room.
//
// The second is the one a manual check cannot hold still: it needs a paused
// game, a game stopped but not finalised, and an intro playing, all at once.

function fakeSessions({ active = {}, pending = {} } = {}) {
  return {
    getActiveSession: (roomId) => active[roomId] || null,
    getPendingFinish: (roomId) => pending[roomId] || null,
  };
}

function idleRoom(id, name) {
  return {
    id,
    name: name || id,
    timer: { isRunning: false, totalSeconds: 3600 },
    introPlaying: false,
    videoPlaying: false,
  };
}

function withSessions(sessions, currentVersion = "1.0.0") {
  updater.resetForTests();
  updater.configure({
    sessions,
    currentVersion,
    repo: "",
    fetchImpl: async () => {
      throw new Error("no network in tests");
    },
  });
}

// ---- version ordering -----------------------------------------------------

test("versions compare numerically, not as strings", () => {
  assert.strictEqual(updater.isNewer("1.10.0", "1.9.0"), true, "1.10.0 is newer than 1.9.0");
  assert.strictEqual(updater.isNewer("1.9.0", "1.10.0"), false);
  assert.strictEqual(updater.isNewer("2.0.0", "1.99.99"), true);
  assert.strictEqual(updater.isNewer("1.0.0", "1.0.0"), false, "the same version is not an update");
});

test("a leading v on the tag is not part of the version", () => {
  assert.strictEqual(updater.isNewer("v1.2.0", "1.1.0"), true);
  assert.strictEqual(updater.isNewer("v1.1.0", "1.1.0"), false);
});

test("a prerelease never looks newer than the release it precedes", () => {
  assert.strictEqual(updater.isNewer("1.3.0-rc1", "1.3.0"), false);
  assert.strictEqual(updater.isNewer("1.3.0", "1.3.0-rc1"), true);
  assert.strictEqual(updater.isNewer("1.3.0-rc2", "1.3.0-rc1"), true);
});

test("an unparseable version is never treated as newer", () => {
  assert.strictEqual(updater.isNewer("latest", "1.0.0"), false);
  assert.strictEqual(updater.isNewer("", "1.0.0"), false);
  assert.strictEqual(updater.parseVersion("not-a-version"), null);
});

// ---- reading a release ----------------------------------------------------

test("a release is read down to its Windows asset", () => {
  const release = updater.readRelease({
    tag_name: "v1.2.0",
    published_at: "2026-09-12T10:00:00Z",
    body: "Fixed the thing",
    assets: [
      { name: "SHA256SUMS", size: 120 },
      { name: "Screen Human-v1.2.0-portable.exe", size: 210000000 },
    ],
  });

  assert.strictEqual(release.version, "1.2.0");
  assert.strictEqual(release.assetName, "Screen Human-v1.2.0-portable.exe");
  assert.strictEqual(release.assetSize, 210000000);
  assert.strictEqual(release.hasChecksums, true);
});

test("a release with no installer is an error, not an available update", () => {
  assert.throws(
    () => updater.readRelease({ tag_name: "v1.2.0", assets: [{ name: "notes.txt", size: 10 }] }),
    /carries no \.exe asset/,
    "telling an admin a build is waiting when none is installable is worse than saying nothing"
  );
});

test("missing checksums are reported rather than assumed", () => {
  const release = updater.readRelease({
    tag_name: "v1.2.0",
    assets: [{ name: "Screen Human-v1.2.0-portable.exe", size: 1 }],
  });
  assert.strictEqual(release.hasChecksums, false);
});

// ---- the gate -------------------------------------------------------------

test("every room idle is safe to apply", () => {
  withSessions(fakeSessions());
  const safety = updater.updateSafety([idleRoom("pirate-ship"), idleRoom("gold-heist")]);

  assert.strictEqual(safety.safe, true);
  assert.deepStrictEqual(safety.blockers, []);
});

test("a PAUSED game blocks, though its clock is not running", () => {
  withSessions(fakeSessions({ active: { "pirate-ship": { paused: true } } }));
  const safety = updater.updateSafety([idleRoom("pirate-ship", "Pirate Ship")]);

  assert.strictEqual(safety.safe, false);
  assert.deepStrictEqual(safety.blockers, [
    { roomId: "pirate-ship", roomName: "Pirate Ship", reason: "a game is paused" },
  ]);
});

test("a game stopped but not finalised blocks", () => {
  withSessions(fakeSessions({ pending: { "gold-heist": { sessionId: "s1" } } }));
  const safety = updater.updateSafety([idleRoom("gold-heist", "Gold Heist")]);

  assert.strictEqual(safety.safe, false);
  assert.strictEqual(safety.blockers[0].reason, "a finished game is waiting for its result");
});

test("a running clock with no session still blocks", () => {
  withSessions(fakeSessions());
  const room = idleRoom("pirate-ship");
  room.timer.isRunning = true;

  assert.strictEqual(updater.updateSafety([room]).blockers[0].reason, "the clock is running");
});

test("an intro and a guest-screen video each block", () => {
  withSessions(fakeSessions());

  const intro = idleRoom("a");
  intro.introPlaying = true;
  assert.strictEqual(updater.updateSafety([intro]).blockers[0].reason, "an intro is playing");

  const video = idleRoom("b");
  video.videoPlaying = true;
  assert.strictEqual(
    updater.updateSafety([video]).blockers[0].reason,
    "a video is on the guest screen"
  );
});

test("a running game reports ONE reason, not every way it is busy", () => {
  withSessions(fakeSessions({ active: { "pirate-ship": { paused: false } } }));
  const room = idleRoom("pirate-ship");
  room.timer.isRunning = true;
  room.introPlaying = true;

  const safety = updater.updateSafety([room]);
  assert.strictEqual(safety.blockers.length, 1);
  assert.strictEqual(safety.blockers[0].reason, "a game is running");
});

test("one busy room among three blocks, and names itself", () => {
  withSessions(fakeSessions({ active: { "gold-heist": { paused: false } } }));
  const safety = updater.updateSafety([
    idleRoom("pirate-ship", "Pirate Ship"),
    idleRoom("gold-heist", "Gold Heist"),
    idleRoom("bunker", "Bunker"),
  ]);

  assert.strictEqual(safety.safe, false);
  assert.strictEqual(safety.blockers.length, 1);
  assert.strictEqual(safety.blockers[0].roomName, "Gold Heist");
});

test("a room whose state cannot be read counts as BUSY", () => {
  withSessions({
    getActiveSession: () => {
      throw new Error("session store unreadable");
    },
    getPendingFinish: () => null,
  });

  const safety = updater.updateSafety([idleRoom("pirate-ship")]);
  assert.strictEqual(safety.safe, false, "guessing 'idle' here restarts a PC mid-game");
  assert.match(safety.blockers[0].reason, /could not be read/);
});

// ---- status ---------------------------------------------------------------

test("no UPDATE_REPO is its own answer, not 'up to date'", () => {
  withSessions(fakeSessions());
  const status = updater.getStatus([]);

  assert.strictEqual(status.configured, false);
  assert.strictEqual(status.updateAvailable, false);
  assert.strictEqual(status.latest, null);
});

test("this build says plainly that it cannot apply anything", () => {
  withSessions(fakeSessions());
  const status = updater.getStatus([]);

  assert.strictEqual(status.canApply, false);
  assert.ok(status.applyUnavailableReason, "a false with no reason is a silent dead end");
  assert.strictEqual(status.staged, null);
});

test("a failed check keeps the last known release and records the failure", async () => {
  updater.resetForTests();

  let calls = 0;
  updater.configure({
    repo: "owner/name",
    currentVersion: "1.0.0",
    sessions: fakeSessions(),
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            tag_name: "v1.2.0",
            published_at: "2026-09-12T10:00:00Z",
            body: "notes",
            assets: [{ name: "app-v1.2.0-portable.exe", size: 5 }],
          }),
        };
      }
      throw new Error("getaddrinfo ENOTFOUND api.github.com");
    },
  });

  await updater.checkNow();
  assert.strictEqual(updater.getStatus([]).updateAvailable, true);

  await updater.checkNow();
  const status = updater.getStatus([]);

  assert.strictEqual(
    status.updateAvailable,
    true,
    "losing the uplink must not turn a known update into 'nothing waiting'"
  );
  assert.strictEqual(status.latest.version, "1.2.0");
  assert.match(status.lastError, /ENOTFOUND/);
});

test("a 404 explains that a private repo looks identical", async () => {
  updater.resetForTests();
  updater.configure({
    repo: "owner/name",
    currentVersion: "1.0.0",
    sessions: fakeSessions(),
    fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }),
  });

  await updater.checkNow();
  assert.match(updater.getStatus([]).lastError, /UPDATE_TOKEN/);
});

test("a release older than the running build is not an update", async () => {
  updater.resetForTests();
  updater.configure({
    repo: "owner/name",
    currentVersion: "2.0.0",
    sessions: fakeSessions(),
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        tag_name: "v1.2.0",
        assets: [{ name: "app-v1.2.0-portable.exe", size: 5 }],
      }),
    }),
  });

  await updater.checkNow();
  const status = updater.getStatus([]);
  assert.strictEqual(status.updateAvailable, false);
  assert.strictEqual(status.latest.version, "1.2.0", "still reported, just not as an update");
});
