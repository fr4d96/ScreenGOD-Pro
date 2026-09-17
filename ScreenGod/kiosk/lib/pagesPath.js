// Is this URL one of the kiosk's own bundled pages (setup, offline, the screen
// question)?
//
// Those pages hold the kiosk bridge, so main.js refuses any request that does
// not come from them. The first version answered by comparing text: the page's
// file:// URL had to START WITH the pages folder's URL exactly as Node spelt it.
// That held on a Mac and on the first room PC, and refused EVERY setup button -
// "Not allowed." - on the next Windows PC, because Windows lets one folder be
// written several ways and Node and Chromium do not always pick the same one:
//
//   - drive letter case    Chromium's file URLs always say C:, while the path
//                          the app started from can say c:
//   - folder name case     Windows paths are not case-sensitive at all
//   - 8.3 short names      a %TEMP% of C:\Users\FLORIA~1\... names the same
//                          folder as C:\Users\Florian Kindt\...
//
// So this compares LOCATIONS, not spellings: the URL is turned back into a
// path, the on-disk part of both is resolved through the filesystem (which
// expands short names), and on Windows the comparison ignores case - as
// Windows itself does.
//
// Pure apart from the injected `realpath`, so the Windows cases can be tested
// on any machine.

"use strict";

const nodePath = require("path");
const { fileURLToPath } = require("url");

function createKioskPageCheck({ pagesDir, platform = process.platform, realpath = (p) => p }) {
  const P = platform === "win32" ? nodePath.win32 : nodePath.posix;
  const windows = platform === "win32";

  // The packaged pages live INSIDE app.asar, which is a file, not a folder, so
  // the filesystem can only resolve the part of the path before it.
  function resolveOnDisk(p) {
    const marker = `${P.sep}app.asar`;
    const at = p.toLowerCase().indexOf(marker.toLowerCase());
    const onDisk = at === -1 ? p : p.slice(0, at);
    const inside = at === -1 ? "" : p.slice(at);
    try {
      return realpath(onDisk) + inside;
    } catch {
      return p;
    }
  }

  function comparable(p) {
    const resolved = resolveOnDisk(P.resolve(p));
    return windows ? resolved.toLowerCase() : resolved;
  }

  const root = comparable(pagesDir);

  return function isKioskPage(url) {
    if (typeof url !== "string") return false;

    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return false;
    }
    if (parsed.protocol !== "file:") return false;
    parsed.search = "";
    parsed.hash = "";

    let file;
    try {
      file = fileURLToPath(parsed, { windows });
    } catch {
      return false;
    }

    const relative = P.relative(root, comparable(file));
    return relative !== "" && !relative.startsWith("..") && !P.isAbsolute(relative);
  };
}

module.exports = { createKioskPageCheck };
