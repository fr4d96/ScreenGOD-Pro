const fs = require("fs");

// Serves one file with HTTP Range support. A <video> element cannot seek
// without it (it asks for byte ranges), and a file still being recorded grows
// between requests, so the size is read fresh on every request.

// "bytes=START-END", "bytes=START-" or "bytes=-SUFFIX" against a file of `size`
// bytes. Returns { start, end } (inclusive), null for no usable header (serve
// the whole file), or "unsatisfiable" (416).
function parseRange(header, size) {
  if (typeof header !== "string" || !header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (rawStart === "" && rawEnd === "") return null;

  let start;
  let end;
  if (rawStart === "") {
    const suffix = Number(rawEnd);
    if (suffix === 0) return "unsatisfiable";
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === "" ? size - 1 : Math.min(Number(rawEnd), size - 1);
  }
  if (!(start <= end) || start >= size) return "unsatisfiable";
  return { start, end };
}

function serveRangeFile(req, res, absolutePath, contentType) {
  fs.stat(absolutePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }

    const size = stats.size;
    const range = parseRange(req.headers.range, size);
    const headers = {
      "Content-Type": contentType,
      "Accept-Ranges": "bytes",
      // Recordings are private room video and may still be growing.
      "Cache-Control": "no-store",
    };

    if (range === "unsatisfiable") {
      res.writeHead(416, { ...headers, "Content-Range": `bytes */${size}` });
      res.end();
      return;
    }

    const partial = range !== null;
    const start = partial ? range.start : 0;
    const end = partial ? range.end : size - 1;

    if (size === 0) {
      res.writeHead(200, { ...headers, "Content-Length": 0 });
      res.end();
      return;
    }

    res.writeHead(partial ? 206 : 200, {
      ...headers,
      "Content-Length": end - start + 1,
      ...(partial ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}),
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    const stream = fs.createReadStream(absolutePath, { start, end });
    stream.on("error", () => res.destroy());
    res.on("close", () => stream.destroy());
    stream.pipe(res);
  });
}

module.exports = { parseRange, serveRangeFile };
