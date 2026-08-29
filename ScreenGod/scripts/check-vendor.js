// Guards the local patch in vendor/mediamtx/reader.js.
//
// reader.js is upstream MediaMTX code. Phase C7 patched its close() to DELETE
// the WHEP session on the server - without it MediaMTX keeps every closed
// session in state "read" and goes on sending ~88 KiB/s to a peer that no
// longer exists, so each reconnect leaks one more reader. The fix cannot live
// in ScreenGod's own code: #sessionUrl is a class-private field, unreachable
// from a subclass, a wrapper, or control_section/cameras.js.
//
// So the patch has to sit in vendored code, and the next MediaMTX bump would
// silently revert it. This script makes that failure loud: npm's "prebuild"
// hook runs it before electron-builder, so a build cannot ship an unpatched
// reader. If it fails after a vendor upgrade, re-apply the patch (or drop it,
// if upstream has fixed the bug) - do not delete this check.

const fs = require("fs");
const path = require("path");

const READER = path.join(__dirname, "..", "vendor", "mediamtx", "reader.js");

// Both must be present. The marker proves the patch block survived; keepalive
// proves the DELETE still survives page teardown, which is the case that was
// leaving four sessions behind on a closed tab.
const REQUIRED = [
  {
    needle: "ScreenGod local patch",
    what: "the patch marker comment",
  },
  {
    needle: "keepalive",
    what: "the keepalive DELETE in close()",
  },
];

function fail(message) {
  console.error(`[check-vendor] ${message}`);
  console.error(
    "[check-vendor] See CAMERA_PLAN.md, Phase C7, for what the patch does and why."
  );
  process.exit(1);
}

let source;
try {
  source = fs.readFileSync(READER, "utf8");
} catch (error) {
  fail(`Could not read ${READER}: ${error.message}`);
}

const missing = REQUIRED.filter((check) => !source.includes(check.needle));

if (missing.length > 0) {
  for (const check of missing) {
    console.error(
      `[check-vendor] MISSING: ${check.what} ("${check.needle}") in vendor/mediamtx/reader.js`
    );
  }
  fail(
    "The local patch has been lost - most likely by a MediaMTX upgrade overwriting reader.js."
  );
}

console.log("[check-vendor] vendor/mediamtx/reader.js: local patch present.");
