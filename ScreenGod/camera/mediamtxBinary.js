const path = require("path");
const fs = require("fs");

// THE single place that knows where the MediaMTX executable lives.
//
// Phase C1 (CAMERA_PLAN.md) explicitly requires one helper for this so that
// dev-vs-packaged path checks are not scattered through the camera code.
// Everything else (mediamtxProcess.js, cameraService.js) asks this module and
// never builds a MediaMTX path itself.
//
// Layout in development (repo checkout):
//   <ScreenGod>/vendor/mediamtx/<target-dir>/<binaryName>
//
// Layout in a packaged build (electron-builder "extraResources", see
// package.json -> build.extraResources):
//   <process.resourcesPath>/mediamtx/<binaryName>
//
// The packaged layout is deliberately flat: electron-builder copies only the
// binary for the platform actually being built, so there is no per-platform
// subfolder to pick from at runtime.

// process.platform + "-" + process.arch  ->  vendor folder + executable name.
const PLATFORM_TARGETS = {
  "darwin-arm64": { dir: "darwin-arm64", binaryName: "mediamtx" },
  "win32-x64": { dir: "win-x64", binaryName: "mediamtx.exe" },
};

function currentPlatformKey(platform = process.platform, arch = process.arch) {
  return `${platform}-${arch}`;
}

function getTarget(platform, arch) {
  return PLATFORM_TARGETS[currentPlatformKey(platform, arch)] || null;
}

// Reads the pinned version recorded next to the binary. Returns null rather
// than throwing - a missing VERSION file is a packaging annoyance, not a
// reason to refuse to start MediaMTX.
function readPinnedVersion(binaryPath) {
  try {
    const versionFile = path.join(path.dirname(binaryPath), "VERSION");
    return fs.readFileSync(versionFile, "utf8").trim() || null;
  } catch {
    return null;
  }
}

// Resolves the MediaMTX executable for the machine we're running on.
//
// Never throws: a missing/unsupported binary must not stop the rest of
// ScreenGod from starting (Phase C1 requirement). Returns a result object the
// caller can log and move on from.
//
//   { ok: true,  binaryPath, target, platformKey, packaged, version }
//   { ok: false, reason, platformKey, packaged, binaryPath? }
function resolveMediaMtxBinary({
  packaged,
  appRootPath,
  resourcesPath,
  platform = process.platform,
  arch = process.arch,
} = {}) {
  const platformKey = currentPlatformKey(platform, arch);
  const target = getTarget(platform, arch);

  if (!target) {
    return {
      ok: false,
      packaged: !!packaged,
      platformKey,
      reason:
        `No MediaMTX binary is vendored for "${platformKey}". ` +
        `Supported targets: ${Object.keys(PLATFORM_TARGETS).join(", ")}.`,
    };
  }

  const binaryPath = packaged
    ? path.join(resourcesPath, "mediamtx", target.binaryName)
    : path.join(appRootPath, "vendor", "mediamtx", target.dir, target.binaryName);

  if (!fs.existsSync(binaryPath)) {
    return {
      ok: false,
      packaged: !!packaged,
      platformKey,
      binaryPath,
      reason: `MediaMTX binary not found at ${binaryPath}`,
    };
  }

  return {
    ok: true,
    packaged: !!packaged,
    platformKey,
    target: target.dir,
    binaryPath,
    version: readPinnedVersion(binaryPath),
  };
}

module.exports = {
  PLATFORM_TARGETS,
  currentPlatformKey,
  resolveMediaMtxBinary,
  readPinnedVersion,
};
