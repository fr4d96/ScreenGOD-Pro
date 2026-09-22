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

test("a release is read down to the server's own asset, not the room client", () => {
  // GitHub lists assets by name, so ScreenGOD-room.exe comes first.
  const release = updater.readRelease({
    tag_name: "v1.2.0",
    published_at: "2026-09-12T10:00:00Z",
    body: "Fixed the thing",
    assets: [
      { name: "SHA256SUMS", size: 120 },
      { name: "ScreenGOD-room.exe", size: 90000000 },
      { name: "ScreenGOD-server.exe", size: 210000000 },
    ],
  });

  assert.strictEqual(release.version, "1.2.0");
  assert.strictEqual(release.assetName, "ScreenGOD-server.exe");
  assert.strictEqual(release.assetSize, 210000000);
  assert.strictEqual(release.hasChecksums, true);
});

test("a release with no installer is an error, not an available update", () => {
  assert.throws(
    () => updater.readRelease({
        tag_name: "v1.2.0",
        assets: [{ name: "ScreenGOD-room.exe", size: 10 }],
      }),
    /carries no ScreenGOD-server\.exe asset/,
    "telling an admin a build is waiting when none is installable is worse than saying nothing"
  );
});

test("missing checksums are reported rather than assumed", () => {
  const release = updater.readRelease({
    tag_name: "v1.2.0",
    assets: [{ name: "ScreenGOD-server.exe", size: 1 }],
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

// THE REGRESSION TEST. Stop auto-finalizes every game within milliseconds but
// deliberately keeps the pending handle afterwards so Resume still works - so
// a handle's mere presence stopped meaning "no result yet". Before the fix,
// roomBlocker() read only presence and refused every update after a finished
// game, telling an operator a result was missing when it had already been
// written. `resultRecorded: true` is what tells the gate the result landed.
test("a pending handle with resultRecorded:true does not block", () => {
  withSessions(fakeSessions({ pending: { "gold-heist": { sessionId: "s1", resultRecorded: true } } }));
  const safety = updater.updateSafety([idleRoom("gold-heist", "Gold Heist")]);

  assert.strictEqual(safety.safe, true);
  assert.deepStrictEqual(safety.blockers, []);
});

test("a pending handle with resultRecorded:false still blocks", () => {
  withSessions(fakeSessions({ pending: { "gold-heist": { sessionId: "s1", resultRecorded: false } } }));
  const safety = updater.updateSafety([idleRoom("gold-heist", "Gold Heist")]);

  assert.strictEqual(safety.safe, false);
  assert.strictEqual(safety.blockers[0].reason, "a finished game is waiting for its result");
});

test("a pending handle from before resultRecorded existed still blocks", () => {
  // The older shape: no `resultRecorded` key at all, not even `false`. A
  // stored handle from before this fix shipped must not be read as "safe".
  withSessions(fakeSessions({ pending: { "gold-heist": { sessionId: "s1" } } }));
  const safety = updater.updateSafety([idleRoom("gold-heist", "Gold Heist")]);

  assert.strictEqual(safety.safe, false);
  assert.strictEqual(safety.blockers[0].reason, "a finished game is waiting for its result");
});

test("a live session still outranks any pending-finish reason", () => {
  // Ordering must not change: roomBlocker() checks getActiveSession() first,
  // so a genuinely running or paused game reports itself, never the stale
  // pending-finish reason from whatever game preceded it.
  withSessions(
    fakeSessions({
      active: { "gold-heist": { paused: false } },
      pending: { "gold-heist": { sessionId: "s1", resultRecorded: false } },
    })
  );
  assert.strictEqual(
    updater.updateSafety([idleRoom("gold-heist", "Gold Heist")]).blockers[0].reason,
    "a game is running"
  );

  withSessions(
    fakeSessions({
      active: { "gold-heist": { paused: true } },
      pending: { "gold-heist": { sessionId: "s1", resultRecorded: false } },
    })
  );
  assert.strictEqual(
    updater.updateSafety([idleRoom("gold-heist", "Gold Heist")]).blockers[0].reason,
    "a game is paused"
  );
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

test("with nothing to install, canApply is false for a stated reason", () => {
  withSessions(fakeSessions());
  const status = updater.getStatus([]);

  assert.strictEqual(status.canApply, false);
  assert.ok(status.applyUnavailableReason, "a false with no reason is a silent dead end");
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
            assets: [{ name: "ScreenGOD-server.exe", size: 5 }],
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
        assets: [{ name: "ScreenGOD-server.exe", size: 5 }],
      }),
    }),
  });

  await updater.checkNow();
  const status = updater.getStatus([]);
  assert.strictEqual(status.updateAvailable, false);
  assert.strictEqual(status.latest.version, "1.2.0", "still reported, just not as an update");
});

// ---- installing -------------------------------------------------------------

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const EXE_BYTES = Buffer.from("pretend this is a portable exe");
const EXE_NAME = "ScreenGOD-server.exe";
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

// A GitHub that redirects asset downloads to a storage host, as the real one
// does. Records every request so the tests can see where the token went.
function fakeGitHub({ sums = `${sha256(EXE_BYTES)}  ${EXE_NAME}\n`, exe = EXE_BYTES, withSums = true } = {}) {
  const requests = [];
  const assets = [{ name: EXE_NAME, size: EXE_BYTES.length, url: "https://api.github.com/assets/1" }];
  if (withSums) assets.push({ name: "SHA256SUMS", size: 90, url: "https://api.github.com/assets/2" });

  const fetchImpl = async (url, options = {}) => {
    requests.push({ url, headers: options.headers || {} });
    if (url.endsWith("/releases/latest")) {
      return new Response(JSON.stringify({ tag_name: "v1.2.0", assets }), { status: 200 });
    }
    if (url === "https://api.github.com/assets/1") {
      return new Response(null, { status: 302, headers: { location: "https://storage.example/exe" } });
    }
    if (url === "https://api.github.com/assets/2") {
      return new Response(null, { status: 302, headers: { location: "https://storage.example/sums" } });
    }
    if (url === "https://storage.example/exe") return new Response(exe, { status: 200 });
    if (url === "https://storage.example/sums") return new Response(sums, { status: 200 });
    return new Response("", { status: 404 });
  };
  return { fetchImpl, requests };
}

async function withRelease(github, extra = {}) {
  updater.resetForTests();
  updater.configure({
    repo: "owner/name",
    token: "secret-token",
    currentVersion: "1.0.0",
    applyUnavailableReason: null,
    sessions: fakeSessions(),
    fetchImpl: github.fetchImpl,
    ...extra,
  });
  await updater.checkNow();
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sg-update-"));
}

test("a verified download lands in staging, and the token never leaves GitHub", async () => {
  const github = fakeGitHub();
  await withRelease(github);
  const dir = tempDir();

  const file = await updater.downloadLatest(dir);

  assert.strictEqual(file, path.join(dir, EXE_NAME));
  assert.deepStrictEqual(fs.readFileSync(file), EXE_BYTES);
  assert.deepStrictEqual(fs.readdirSync(dir), [EXE_NAME], "no .part file left behind");

  for (const request of github.requests) {
    const sentToken = Boolean(request.headers.Authorization);
    assert.strictEqual(sentToken, request.url.startsWith("https://api.github.com/"), request.url);
  }
});

test("a download that does not match SHA256SUMS is thrown away", async () => {
  await withRelease(fakeGitHub({ exe: Buffer.from("tampered exe, same length!!!!!") }));
  const dir = tempDir();

  await assert.rejects(updater.downloadLatest(dir), /does not match SHA256SUMS/);
  assert.deepStrictEqual(fs.readdirSync(dir), [], "neither the exe nor its .part may remain");
});

test("a release without SHA256SUMS cannot be installed", async () => {
  await withRelease(fakeGitHub({ withSums: false }));

  assert.strictEqual(updater.getStatus([]).canApply, false);
  assert.match(updater.getStatus([]).applyUnavailableReason, /SHA256SUMS/);
  await assert.rejects(updater.downloadLatest(tempDir()), /SHA256SUMS/);
});

test("a busy room blocks installing, and is named", async () => {
  await withRelease(fakeGitHub(), {
    sessions: fakeSessions({ active: { jackpot: { paused: false } } }),
  });

  const idle = updater.getStatus([idleRoom("pirate", "Pirate Ship")]);
  assert.strictEqual(idle.canApply, true);
  assert.strictEqual(idle.applyUnavailableReason, null);

  const busy = updater.getStatus([idleRoom("jackpot", "Jackpot")]);
  assert.strictEqual(busy.canApply, false);
  assert.match(busy.applyUnavailableReason, /Jackpot \(a game is running\)/);
});

test("outside the portable build, installing is refused with its reason", async () => {
  await withRelease(fakeGitHub(), { applyUnavailableReason: "Only in the portable build." });
  assert.strictEqual(updater.getStatus([]).applyUnavailableReason, "Only in the portable build.");
});

test("the summary any console can read names no repo and no notes", async () => {
  await withRelease(fakeGitHub());
  assert.deepStrictEqual(updater.getSummary(), {
    success: true,
    updateAvailable: true,
    version: "1.2.0",
    download: null,
  });
});

test("SHA256SUMS lines are matched by exact file name, CRLF or not", () => {
  const hash = "a".repeat(64);
  const sums = `${"b".repeat(64)}  other.exe\r\n${hash}  ${EXE_NAME}\r\n`;
  assert.strictEqual(updater.checksumFor(sums, EXE_NAME), hash);
  assert.strictEqual(updater.checksumFor(sums, "missing.exe"), null);
});
