// PLAN.md Phase 8a - does this venue have a newer build than the one it runs?
//
// WHAT THIS MODULE IS ALLOWED TO DO
//   Ask GitHub what the latest release is, compare it with the running
//   version, report the answer - and, when an admin asks, download that
//   release's exe into a staging folder and verify it. It still cannot swap a
//   byte or restart anything, because Phase 8 rests on keeping two operations
//   apart:
//
//     FETCH/STAGE  touches nothing the running app reads.
//     APPLY        never automatic. An admin, gated on every room being clear.
//
//   The swap belongs to server/applyUpdate.js, whose helper runs after this
//   process has exited - a running exe cannot be replaced.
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

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { Readable } = require("stream");
const { pipeline } = require("stream/promises");

const gameSessionService = require("../analytics/gameSessionService.js");

const DEFAULT_POLL_MINUTES = 10;
const MIN_POLL_MINUTES = 1;
const REQUEST_TIMEOUT_MS = 15000;
const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;

// Release notes are shown to an admin about to restart the venue, so they want
// to be readable, not complete. A release body can be arbitrarily long.
const MAX_NOTES_CHARS = 4000;

// The one asset that matters is this app's own build, under the file name
// electron-builder gives it. A release also carries the room client
// (ScreenGOD-room.exe), which is an .exe too and sorts first: picking "the
// first .exe" installed the kiosk over the server.
//
// Written out rather than read from package.json's build.artifactName, which
// is where it is actually configured. electron-builder REWRITES package.json
// on its way into app.asar and drops the whole `build` section, so that read
// returns undefined in the only place it matters - the packaged app - and
// took the whole server down on startup in 2.0.2. `.version` below survives
// that rewrite; `.build` does not.
//
// test/packaging.test.js asserts this string still equals build.artifactName,
// so the two cannot drift apart unnoticed.
const SERVER_ASSET_NAME = "ScreenGOD-server.exe";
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
    // Why this process cannot replace itself, or null when it can. Set by
    // main.js, which is the only place that knows whether it is running as
    // the portable exe; `npm start` has no exe to swap.
    applyUnavailableReason: "Updates can only be installed from the packaged portable build.",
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
    // { version, receivedBytes, totalBytes } while an exe is downloading.
    download: null,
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
  const installer = assets.find(
    (asset) => String(asset.name || "").toLowerCase() === SERVER_ASSET_NAME.toLowerCase()
  );
  if (!installer) throw new Error(`Release ${version} carries no ${SERVER_ASSET_NAME} asset`);

  const notes = String(payload.body || "").trim();

  return {
    version: version.replace(/^v/, ""),
    tag: version,
    releasedAt: payload.published_at || null,
    notes: notes.length > MAX_NOTES_CHARS ? `${notes.slice(0, MAX_NOTES_CHARS)}…` : notes,
    assetName: installer.name,
    assetSize: Number(installer.size) || 0,
    // The API URL, not browser_download_url: only the API URL honours
    // UPDATE_TOKEN, and the repo is private.
    assetUrl: installer.url || null,
    // Its ABSENCE is worth seeing early: without published checksums a
    // download can only be trusted as far as the transport.
    hasChecksums: assets.some((asset) => String(asset.name || "") === CHECKSUMS_NAME),
    checksumsUrl:
      (assets.find((asset) => String(asset.name || "") === CHECKSUMS_NAME) || {}).url || null,
  };
}

// GitHub's /releases/latest excludes drafts and prereleases already, so a
// half-finished release cannot reach the venue by being newest.
// `cfg` defaults to the running configuration; the Settings form's Test
// button passes a draft instead, so details can be checked before saving.
async function fetchLatestRelease(cfg = current()) {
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
      `No published release found for ${cfg.repo} (a private repo with no update token - UPDATE_TOKEN - looks the same)`
    );
  }
  if (response.status === 401 || response.status === 403) {
    throw new Error(`The update token (UPDATE_TOKEN) was rejected (HTTP ${response.status})`);
  }
  if (!response.ok) throw new Error(`GitHub answered HTTP ${response.status}`);

  return readRelease(await response.json());
}

// ---------------------------------------------------------------------------
// Download
// ---------------------------------------------------------------------------

// GitHub answers an asset request with a redirect to a signed storage URL.
// The redirect is followed BY HAND so the token is sent to GitHub only: the
// storage host rejects a request that carries a second credential, and it has
// no business receiving the token anyway.
async function fetchAsset(url, { accept = "application/octet-stream", signal } = {}) {
  const cfg = current();
  const headers = { Accept: accept, "User-Agent": "ScreenGod-Updater" };
  if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;

  let response = await cfg.fetchImpl(url, { headers, redirect: "manual", signal });
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("location");
    if (!location) throw new Error(`GitHub redirected without a location (HTTP ${response.status})`);
    response = await cfg.fetchImpl(location, {
      headers: { Accept: accept, "User-Agent": "ScreenGod-Updater" },
      signal,
    });
  }
  if (!response.ok) throw new Error(`Download failed (HTTP ${response.status})`);
  return response;
}

// "<sha256>  <file name>" per line - sha256sum's format, which is what
// .github/workflows/release.yml publishes.
function checksumFor(sumsText, fileName) {
  for (const line of String(sumsText).split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line.trim());
    if (match && match[2].trim() === fileName) return match[1].toLowerCase();
  }
  return null;
}

// Downloads the latest release's exe into `stagingDir` and returns its path.
// Written to a .part file and renamed only once the size and checksum agree,
// so a half-finished or corrupted download can never be mistaken for a build.
// Refuses a release with no SHA256SUMS: this file is about to replace the app.
async function downloadLatest(stagingDir) {
  const cfg = current();
  const release = state.latest;
  if (!release || !isNewer(release.version, cfg.currentVersion)) {
    throw new Error("There is no newer release to download");
  }
  if (!release.assetUrl) throw new Error(`Release ${release.version} has no download URL`);
  if (!release.checksumsUrl) {
    throw new Error(`Release ${release.version} publishes no ${CHECKSUMS_NAME} - refusing to install it unverified`);
  }

  // A download is minutes, not seconds; the 15s API timeout would cut it off.
  const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  const sums = await (await fetchAsset(release.checksumsUrl, { signal })).text();
  const expected = checksumFor(sums, release.assetName);
  if (!expected) throw new Error(`${CHECKSUMS_NAME} has no entry for ${release.assetName}`);

  fs.mkdirSync(stagingDir, { recursive: true });
  // basename(): the asset name comes from the network and must not be able
  // to steer the write outside the staging folder.
  const finalPath = path.join(stagingDir, path.basename(release.assetName));
  const partPath = `${finalPath}.part`;

  state.download = { version: release.version, receivedBytes: 0, totalBytes: release.assetSize };
  const response = await fetchAsset(release.assetUrl, { signal });
  const hash = crypto.createHash("sha256");
  const progress = state.download;

  try {
    await pipeline(
      Readable.fromWeb(response.body),
      async function* (source) {
        for await (const chunk of source) {
          hash.update(chunk);
          progress.receivedBytes += chunk.length;
          yield chunk;
        }
      },
      fs.createWriteStream(partPath)
    );

    if (release.assetSize && progress.receivedBytes !== release.assetSize) {
      throw new Error(`Download was cut short (${progress.receivedBytes} of ${release.assetSize} bytes)`);
    }
    const actual = hash.digest("hex");
    if (actual !== expected) {
      throw new Error(`Downloaded file does not match ${CHECKSUMS_NAME} - not installing it`);
    }

    fs.renameSync(partPath, finalPath);
    return finalPath;
  } catch (error) {
    fs.rmSync(partPath, { force: true });
    throw error;
  } finally {
    state.download = null;
  }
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

// New repo, token or poll interval from the Settings form, applied without a
// restart. A check already on its way is waited out first: start() would
// otherwise find it in flight, skip its own request, and leave the new repo
// unchecked until the next poll - showing the old repo's answer meanwhile.
async function reconfigure({ repo, token, pollMinutes }) {
  if (inFlight) await inFlight.catch(() => {});
  const before = current().repo;
  configure({
    repo: (repo || "").trim(),
    token: (token || "").trim(),
    pollMinutes:
      Number.isFinite(pollMinutes) && pollMinutes >= MIN_POLL_MINUTES ? pollMinutes : DEFAULT_POLL_MINUTES,
  });
  // Another repo's latest release says nothing about this one.
  if (current().repo !== before) {
    state.latest = null;
    state.lastError = null;
    state.lastCheckedAt = null;
  }
  start();
  return getStatus();
}

// The Test button: one request with the draft details, nothing stored.
async function testSettings({ repo, token }) {
  const draft = { ...current(), repo: (repo || "").trim(), token: (token || "").trim() };
  if (!draft.repo) return { success: false, error: "Enter the release repo as owner/name." };
  try {
    const latest = await fetchLatestRelease(draft);
    return { success: true, version: latest ? latest.version : null };
  } catch (error) {
    return { success: false, error: error.message };
  }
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

  // Stopped, and the result genuinely UNWRITTEN. listOrphanSessions() exists
  // because restarting here leaves somebody a session to reconcile in the
  // morning.
  //
  // `resultRecorded` is what makes this specific rather than "any stopped
  // game". Stop auto-finalizes every game as ESCAPED within milliseconds, but
  // deliberately keeps the pending handle afterwards so Resume still works as
  // an undo - so the mere presence of a handle stopped meaning "no result
  // yet" and started meaning "stopped recently". Reading it the old way
  // blocked updates after every finished game, telling an operator a game was
  // waiting for a result that had in fact already been written. Losing an
  // undo window to a restart is not a reason to refuse one; losing a result
  // is.
  const pendingFinish = sessions.getPendingFinish(room.id);
  if (pendingFinish && !pendingFinish.resultRecorded) {
    return "a finished game is waiting for its result";
  }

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

function isUpdateAvailable() {
  const cfg = current();
  return Boolean(state.latest && isNewer(state.latest.version, cfg.currentVersion));
}

// `canApply` is false for a REASON an admin can read rather than quietly
// absent. The order is the order an admin would fix things in.
function applyBlockedReason(safety) {
  const cfg = current();
  if (!isUpdateAvailable()) return "There is no newer release to install.";
  if (cfg.applyUnavailableReason) return cfg.applyUnavailableReason;
  if (!state.latest.hasChecksums) {
    return `Release ${state.latest.version} publishes no ${CHECKSUMS_NAME}, so it cannot be verified.`;
  }
  if (!safety.safe) {
    const rooms = safety.blockers.map((b) => `${b.roomName} (${b.reason})`).join(", ");
    return `Wait until every room is clear: ${rooms}.`;
  }
  return null;
}

function getStatus(rooms = []) {
  const cfg = current();
  const safety = updateSafety(rooms);
  const reason = applyBlockedReason(safety);

  return {
    success: true,
    configured: Boolean(cfg.repo),
    repo: cfg.repo || null,
    currentVersion: cfg.currentVersion,
    pollMinutes: cfg.pollMinutes,
    latest: state.latest,
    updateAvailable: isUpdateAvailable(),
    lastCheckedAt: state.lastCheckedAt,
    lastError: state.lastError,
    checking: state.checking,
    download: state.download,
    canApply: reason === null,
    applyUnavailableReason: reason,
    safety,
  };
}

// What ANY console may know: whether a newer build exists and whether one is
// downloading. No repo, no notes, no room state - update-status stays
// admin-only for those. This is what lets the update button stay hidden until
// there is something to press, without first asking for the password.
function getSummary() {
  current();
  return {
    success: true,
    updateAvailable: isUpdateAvailable(),
    version: isUpdateAvailable() ? state.latest.version : null,
    download: state.download,
  };
}

module.exports = {
  configure,
  // The published file name this updater will install, pinned here rather than
  // read from package.json at runtime - see the constant above.
  SERVER_ASSET_NAME,
  start,
  stop,
  reconfigure,
  testSettings,
  checkNow,
  getStatus,
  getSummary,
  downloadLatest,
  updateSafety,
  // Exported for the tests, which is also the honest reading of them: version
  // ordering and release parsing are the two places a wrong answer would be
  // invisible until a venue took the wrong build.
  parseVersion,
  compareVersions,
  isNewer,
  readRelease,
  checksumFor,
  resetForTests,
};
