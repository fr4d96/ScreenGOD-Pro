// PLAN.md Phase 8a - does this venue have a newer build than the one it runs?
//
// WHAT THIS MODULE IS ALLOWED TO DO
//   Ask GitHub what the latest release is, compare it with the running
//   version, and report the answer. That is all. It has no write path, no
//   download, and no way to restart anything - deliberately, because Phase 8
//   rests on keeping two operations apart:
//
//     FETCH/STAGE  safe at any time, because it touches nothing the running
//                  app reads. Unattended.
//     APPLY        never automatic. An admin, gated on every room being clear.
//
//   Anything that blurs that line has thrown away the property the whole
//   design depends on. When staging lands here it writes to update/staging/
//   and still cannot swap a byte; the swap belongs to the launcher, which
//   runs when the app does not.
//
// NO RESTART WITHOUT THE ADMIN CODE (Flo, 2026-09-12)
//   When the applying half is built, a restart must require a LIVE elevated
//   connection at the moment it happens - not a flag set by an admin earlier.
//   There is no "apply when the rooms clear" mode: the server may WATCH for
//   the all-clear and say it is ready, and a present admin applies it.
//
//   That is also the only reading consistent with server/auth.js, where
//   elevation is memory-only and dies after 15 minutes idle precisely because
//   it is a key and not a record. A flag that outlived it would be the
//   long-lived admin authorisation that design refuses to hold.
//
//   The exception is the launcher restarting a CRASHED app, or rolling back a
//   build that will not start. That is recovery, not an update: the venue is
//   already down and nobody is being interrupted.
//
// WHY THE "IS A ROOM BUSY" ROLL-UP LIVES HERE AND NOT IN THE PAGE
//   control_section/command.js has a roomActivity() that answers a similar
//   question for the command centre. It cannot be reused for this: it is
//   renderer code, and the gate on a restart must not be a client's opinion of
//   whether a room is busy. This module asks the session service directly.
//
// WHY THE TIMER IS NOT THE SIGNAL
//   `timer.isRunning` is false during a pause and false while a finished game
//   waits for its result in the Finish dialog - and a GM is mid-work in both.
//   analytics/gameSessionService.js answers authoritatively per room, so a
//   live session (running OR paused) and a pending finish are the first two
//   blockers. The clock, the intro and the guest-screen video are kept as
//   further blockers because a restart blacks the guest display whatever the
//   session layer thinks, and waiting costs nothing.
//
// CONFIGURATION (.env)
//   UPDATE_REPO           "owner/name", e.g. WebTZ-dev/ScreenGod. Unset means
//                         update checking is OFF, which is reported as its own
//                         answer rather than as "up to date" - the same
//                         distinction server/auth.js makes between "no admin
//                         password is set" and "locked".
//   UPDATE_TOKEN          Read-only, single-repo token. Only needed while the
//                         repo is private. Never leaves this process: it is
//                         used as a request header and is not part of status.
//   UPDATE_POLL_MINUTES   Default 10.

const gameSessionService = require("../analytics/gameSessionService.js");

const DEFAULT_POLL_MINUTES = 10;
const MIN_POLL_MINUTES = 1;
const REQUEST_TIMEOUT_MS = 15000;

// Release notes are shown to an admin about to restart the venue, so they want
// to be readable, not complete. A release body can be arbitrarily long.
const MAX_NOTES_CHARS = 4000;

// The one asset that matters: electron-builder's artifactName is
// "${productName}-v${version}-portable.exe".
const INSTALLER_SUFFIX = ".exe";
const CHECKSUMS_NAME = "SHA256SUMS";

let config = null;
let state = null;
let pollTimer = null;
let inFlight = null;

function defaultConfig() {
  const minutes = Number(process.env.UPDATE_POLL_MINUTES);

  return {
    repo: (process.env.UPDATE_REPO || "").trim(),
    token: (process.env.UPDATE_TOKEN || "").trim(),
    pollMinutes:
      Number.isFinite(minutes) && minutes >= MIN_POLL_MINUTES ? minutes : DEFAULT_POLL_MINUTES,
    currentVersion: require("../package.json").version,
    sessions: gameSessionService,
    // Injected so the tests can drive time and the network.
    fetchImpl: (...args) => fetch(...args),
    now: () => Date.now(),
  };
}

function defaultState() {
  return {
    // Kept SEPARATE from lastError on purpose. A venue that loses its uplink
    // should go on showing the last answer it got, with the failure noted
    // beside it - not silently revert to "no update available", which is the
    // one wrong answer that looks fine.
    latest: null,
    lastCheckedAt: null,
    lastError: null,
    checking: false,
  };
}

function configure(overrides = {}) {
  config = { ...(config || defaultConfig()), ...overrides };
  return config;
}

function current() {
  if (!config) config = defaultConfig();
  if (!state) state = defaultState();
  return config;
}

function resetForTests() {
  stop();
  config = null;
  state = null;
  inFlight = null;
}

// ---------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------
//
// Hand-rolled rather than pulling in `semver`, which is present in the tree
// only as a build-tool transitive. Ten lines with a test beside them beats a
// dependency the app does not otherwise have.

function parseVersion(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(value || "").trim());
  if (!match) return null;

  return {
    parts: [Number(match[1]), Number(match[2]), Number(match[3])],
    // A prerelease sorts BELOW the same numbers without one (semver rule), so
    // a "1.3.0-rc1" build can never look newer than the released 1.3.0.
    prerelease: match[4] || null,
  };
}

function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return 0;

  for (let i = 0; i < 3; i += 1) {
    if (left.parts[i] !== right.parts[i]) return left.parts[i] < right.parts[i] ? -1 : 1;
  }

  if (left.prerelease === right.prerelease) return 0;
  if (!left.prerelease) return 1;
  if (!right.prerelease) return -1;
  return left.prerelease < right.prerelease ? -1 : 1;
}

function isNewer(candidate, running) {
  return compareVersions(candidate, running) > 0;
}

// ---------------------------------------------------------------------------
// The release
// ---------------------------------------------------------------------------

// A release is only useful to this app if it carries a Windows build. One that
// does not is reported as an error rather than as an available update: an
// admin told "1.3.0 is available" who then finds nothing to install has been
// misled by the thing that was supposed to be reassuring them.
function readRelease(payload) {
  const version = parseVersion(payload && payload.tag_name) ? String(payload.tag_name) : null;
  if (!version) throw new Error(`Release has no usable version tag: ${payload && payload.tag_name}`);

  const assets = Array.isArray(payload.assets) ? payload.assets : [];
  const installer = assets.find((asset) =>
    String(asset.name || "").toLowerCase().endsWith(INSTALLER_SUFFIX)
  );
  if (!installer) throw new Error(`Release ${version} carries no ${INSTALLER_SUFFIX} asset`);

  const notes = String(payload.body || "").trim();

  return {
    version: version.replace(/^v/, ""),
    tag: version,
    releasedAt: payload.published_at || null,
    notes: notes.length > MAX_NOTES_CHARS ? `${notes.slice(0, MAX_NOTES_CHARS)}…` : notes,
    assetName: installer.name,
    assetSize: Number(installer.size) || 0,
    // Recorded now because staging will need it, and its ABSENCE is worth
    // seeing early: without published checksums a staged download can only be
    // trusted as far as the transport.
    hasChecksums: assets.some((asset) => String(asset.name || "") === CHECKSUMS_NAME),
  };
}

// GitHub's /releases/latest excludes drafts and prereleases already, so a
// half-finished release cannot reach the venue by being newest.
async function fetchLatestRelease() {
  const cfg = current();
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "ScreenGod-Updater",
  };
  if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;

  const response = await cfg.fetchImpl(
    `https://api.github.com/repos/${cfg.repo}/releases/latest`,
    { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }
  );

  if (response.status === 404) {
    // Also what a private repo returns for a token that cannot see it, which
    // is worth saying out loud - "not found" sends someone hunting for a
    // missing release when the answer is a missing permission.
    throw new Error(
      `No published release found for ${cfg.repo} (a private repo with no UPDATE_TOKEN looks the same)`
    );
  }
  if (response.status === 401 || response.status === 403) {
    throw new Error(`UPDATE_TOKEN was rejected (HTTP ${response.status})`);
  }
  if (!response.ok) throw new Error(`GitHub answered HTTP ${response.status}`);

  return readRelease(await response.json());
}

// Never throws, never rejects: it is called from a timer with nothing to catch
// it, and a failed check is a status, not an incident.
async function checkNow() {
  const cfg = current();
  if (!cfg.repo) return getStatus();

  // Two admins clicking "Check now" together, or a click landing on a poll,
  // must not produce two requests.
  if (inFlight) {
    await inFlight;
    return getStatus();
  }

  state.checking = true;
  inFlight = (async () => {
    try {
      state.latest = await fetchLatestRelease();
      state.lastError = null;
    } catch (error) {
      state.lastError = error.message;
      console.warn(`[updater] Could not check for updates: ${error.message}`);
    } finally {
      state.lastCheckedAt = cfg.now();
      state.checking = false;
      inFlight = null;
    }
  })();

  await inFlight;
  return getStatus();
}

function start() {
  const cfg = current();
  stop();

  if (!cfg.repo) {
    console.log("[updater] UPDATE_REPO is not set - update checking is off.");
    return;
  }

  console.log(
    `[updater] Watching ${cfg.repo} for releases newer than ${cfg.currentVersion}, every ${cfg.pollMinutes} min.`
  );
  checkNow();
  pollTimer = setInterval(checkNow, cfg.pollMinutes * 60 * 1000);
  // The venue PC runs for weeks; this must never be the reason it cannot quit.
  pollTimer.unref?.();
}

function stop() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}

// ---------------------------------------------------------------------------
// Would it be safe to apply, right now?
// ---------------------------------------------------------------------------

// ONE reason per room, most specific first. A running game also has a running
// clock, and listing both would pad the answer without sharpening it - the
// admin needs to know which room to wait for, not every way in which it is
// busy.
function roomBlocker(room, sessions) {
  const session = sessions.getActiveSession(room.id);
  if (session) return session.paused ? "a game is paused" : "a game is running";

  // Stopped, but the Finish dialog is still open and the result unwritten.
  // listOrphanSessions() exists because restarting here leaves somebody a
  // session to reconcile in the morning.
  if (sessions.getPendingFinish(room.id)) return "a finished game is waiting for its result";

  // No session, but the clock is going: the timer can be driven on its own.
  if (room.timer && room.timer.isRunning) return "the clock is running";

  if (room.introPlaying) return "an intro is playing";
  if (room.videoPlaying) return "a video is on the guest screen";
  return null;
}

function updateSafety(rooms = []) {
  const cfg = current();
  const blockers = [];

  for (const room of rooms) {
    let reason = null;
    try {
      reason = roomBlocker(room, cfg.sessions);
    } catch (error) {
      // A room whose state cannot be read is treated as BUSY. The failure mode
      // of guessing wrong in the other direction is a restart mid-game.
      reason = `its state could not be read (${error.message})`;
    }
    if (reason) blockers.push({ roomId: room.id, roomName: room.name, reason });
  }

  return { safe: blockers.length === 0, blockers };
}

function getStatus(rooms = []) {
  const cfg = current();

  return {
    success: true,
    configured: Boolean(cfg.repo),
    repo: cfg.repo || null,
    currentVersion: cfg.currentVersion,
    pollMinutes: cfg.pollMinutes,
    latest: state.latest,
    updateAvailable: Boolean(state.latest && isNewer(state.latest.version, cfg.currentVersion)),
    lastCheckedAt: state.lastCheckedAt,
    lastError: state.lastError,
    checking: state.checking,
    // Phase 8a, first slice: nothing is downloaded and nothing can be applied.
    // The fields exist so the card does not change shape when staging lands,
    // and `canApply` is false for a REASON an admin can read rather than being
    // quietly absent.
    staged: null,
    canApply: false,
    applyUnavailableReason:
      "This build can only report on updates - staging and applying are not built yet.",
    safety: updateSafety(rooms),
  };
}

module.exports = {
  configure,
  start,
  stop,
  checkNow,
  getStatus,
  updateSafety,
  // Exported for the tests, which is also the honest reading of them: version
  // ordering and release parsing are the two places a wrong answer would be
  // invisible until a venue took the wrong build.
  parseVersion,
  compareVersions,
  isNewer,
  readRelease,
  resetForTests,
};
