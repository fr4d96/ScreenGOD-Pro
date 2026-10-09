const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const zlib = require("zlib");

const { serveFile } = require("./localServer.js");

// serveFile on its own, behind a bare http server: the routing, auth and path
// checks around it are not what is under test here.
function withServer(fn) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "static-cache-"));
    const server = http.createServer((req, res) => {
      serveFile(req, res, path.join(dir, decodeURIComponent(req.url.slice(1))));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    // Raw http.get so nothing decompresses or adds headers behind our back.
    const get = (file, headers = {}) =>
      new Promise((resolve, reject) => {
        http
          .get({ host: "127.0.0.1", port, path: "/" + file, headers }, (res) => {
            const chunks = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () => resolve({ res, body: Buffer.concat(chunks) }));
          })
          .on("error", reject);
      });
    try {
      await fn({ dir, get });
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

const BIG_JS = "const x = 1;\n".repeat(400);

test("first GET carries an ETag, no-cache and gzip when asked for", withServer(async ({ dir, get }) => {
  fs.writeFileSync(path.join(dir, "app.js"), BIG_JS);
  const { res, body } = await get("app.js", { "Accept-Encoding": "gzip, deflate" });
  assert.strictEqual(res.statusCode, 200);
  assert.match(res.headers.etag, /^W\/"\d+-\d+"$/);
  assert.strictEqual(res.headers["cache-control"], "no-cache");
  assert.strictEqual(res.headers["content-encoding"], "gzip");
  assert.strictEqual(res.headers.vary, "Accept-Encoding");
  assert.strictEqual(res.headers["x-content-type-options"], "nosniff");
  assert.strictEqual(Number(res.headers["content-length"]), body.length);
  assert.strictEqual(zlib.gunzipSync(body).toString(), BIG_JS);
}));

test("a matching If-None-Match gets a bodyless 304", withServer(async ({ dir, get }) => {
  fs.writeFileSync(path.join(dir, "app.js"), BIG_JS);
  const first = await get("app.js", { "Accept-Encoding": "gzip" });
  const second = await get("app.js", {
    "Accept-Encoding": "gzip",
    "If-None-Match": first.res.headers.etag,
  });
  assert.strictEqual(second.res.statusCode, 304);
  assert.strictEqual(second.res.headers.etag, first.res.headers.etag);
  assert.strictEqual(second.res.headers["cache-control"], "no-cache");
  assert.strictEqual(second.body.length, 0);
}));

test("no gzip without Accept-Encoding", withServer(async ({ dir, get }) => {
  fs.writeFileSync(path.join(dir, "app.js"), BIG_JS);
  const { res, body } = await get("app.js");
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.headers["content-encoding"], undefined);
  assert.strictEqual(body.toString(), BIG_JS);
}));

test("small files and non-text types are never gzipped", withServer(async ({ dir, get }) => {
  fs.writeFileSync(path.join(dir, "tiny.js"), "x=1");
  fs.writeFileSync(path.join(dir, "pic.png"), Buffer.alloc(4096, 7));
  for (const file of ["tiny.js", "pic.png"]) {
    const { res } = await get(file, { "Accept-Encoding": "gzip" });
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.headers["content-encoding"], undefined);
    assert.ok(res.headers.etag);
  }
}));

test("an edited file gets a new ETag and fresh content", withServer(async ({ dir, get }) => {
  const file = path.join(dir, "app.js");
  fs.writeFileSync(file, BIG_JS);
  const first = await get("app.js", { "Accept-Encoding": "gzip" });
  fs.writeFileSync(file, BIG_JS + "// changed\n");
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(file, later, later);
  const second = await get("app.js", {
    "Accept-Encoding": "gzip",
    "If-None-Match": first.res.headers.etag,
  });
  assert.strictEqual(second.res.statusCode, 200);
  assert.notStrictEqual(second.res.headers.etag, first.res.headers.etag);
  assert.ok(zlib.gunzipSync(second.body).toString().endsWith("// changed\n"));
}));
