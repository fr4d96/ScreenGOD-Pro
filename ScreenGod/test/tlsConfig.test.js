// HTTPS for the local server (server/tlsConfig.js).
//
// What matters here is the failure wording as much as the success path: the
// person reading these errors is setting up a venue PC with mkcert, not
// debugging Node. And end to end, that an https:// page really gets both its
// HTTP responses and its wss:// socket - the socket is the part a page cannot
// live without, and the part plain-HTTP testing never exercised.
//
// test/fixtures/tls holds a throwaway self-signed certificate for localhost and
// 127.0.0.1, valid until 2126, plus an unrelated key. Nothing trusts it; the
// clients below are handed it as their only CA.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const https = require("node:https");
const WebSocket = require("ws");

const tlsConfig = require("../server/tlsConfig.js");

const FIXTURES = path.join(__dirname, "fixtures", "tls");
const CERT = path.join(FIXTURES, "localhost.pem");
const KEY = path.join(FIXTURES, "localhost-key.pem");
const OTHER_KEY = path.join(FIXTURES, "other-key.pem");

test("returns null when HTTPS is not configured", () => {
  assert.equal(tlsConfig.loadTls({}), null);
  assert.equal(tlsConfig.loadTls({ certPath: "", keyPath: "  " }), null);
  assert.equal(tlsConfig.describeTls(null), "HTTPS off (plain HTTP)");
});

test("refuses a half configuration and names what is missing", () => {
  assert.throws(() => tlsConfig.loadTls({ certPath: CERT }), /HTTPS_KEY is not set/);
  assert.throws(() => tlsConfig.loadTls({ keyPath: KEY }), /HTTPS_CERT is not set/);
});

test("loads a matching certificate and key, resolving relative paths from baseDir", () => {
  const loaded = tlsConfig.loadTls({
    certPath: "localhost.pem",
    keyPath: "localhost-key.pem",
    baseDir: FIXTURES,
  });

  assert.equal(loaded.certPath, CERT);
  assert.equal(loaded.keyPath, KEY);
  assert.deepEqual(loaded.names, ["localhost", "127.0.0.1"]);
  assert.equal(loaded.expired, false);
  assert.match(tlsConfig.describeTls(loaded), /covers localhost, 127\.0\.0\.1; expires 2126-/);
});

test("says which file it could not read", () => {
  const missing = path.join(FIXTURES, "does-not-exist.pem");
  assert.throws(
    () => tlsConfig.loadTls({ certPath: missing, keyPath: KEY }),
    (error) => error.message.includes(missing) && error.message.includes("HTTPS_CERT")
  );
});

test("rejects a key that does not belong to the certificate", () => {
  assert.throws(
    () => tlsConfig.loadTls({ certPath: CERT, keyPath: OTHER_KEY }),
    /do not belong together/
  );
});

test("rejects a key file given as the certificate", () => {
  assert.throws(() => tlsConfig.loadTls({ certPath: KEY, keyPath: KEY }), /is not a certificate/);
});

test("reports an expired certificate without refusing it", () => {
  const loaded = tlsConfig.loadTls({ certPath: CERT, keyPath: KEY, now: new Date("2200-01-01") });
  assert.equal(loaded.expired, true);
  assert.match(tlsConfig.describeTls(loaded), /EXPIRED/);
});

test("recognises its own certificate and nothing else", () => {
  const loaded = tlsConfig.loadTls({ certPath: CERT, keyPath: KEY });
  assert.equal(tlsConfig.matchesCertificate(loaded, fs.readFileSync(CERT, "utf8")), true);
  assert.equal(tlsConfig.matchesCertificate(loaded, fs.readFileSync(OTHER_KEY, "utf8")), false);
  assert.equal(tlsConfig.matchesCertificate(loaded, ""), false);
  assert.equal(tlsConfig.matchesCertificate(null, fs.readFileSync(CERT, "utf8")), false);
});

test("the session cookie is Secure only when asked", () => {
  const auth = require("../server/auth.js");
  assert.doesNotMatch(auth.sessionCookieHeader(), /Secure/);
  assert.match(auth.sessionCookieHeader({ secure: true }), /; Secure$/);
});

test("MediaMTX serves WHEP over TLS with the same certificate, and stops when cleared", () => {
  const mediamtxConfig = require("../camera/mediamtxConfig.js");
  // A Windows path with a space: the case a hand-written YAML value gets wrong.
  const certPath = "C:\\Screen GOD\\192.168.178.66+2.pem";
  const keyPath = "C:\\Screen GOD\\192.168.178.66+2-key.pem";

  try {
    mediamtxConfig.configureWebrtcTls({ certPath, keyPath });
    const yaml = mediamtxConfig.buildConfigYaml();
    assert.match(yaml, /^webrtcEncryption: true$/m);
    assert.ok(yaml.includes(`webrtcServerCert: "C:\\\\Screen GOD\\\\192.168.178.66+2.pem"`));
    assert.ok(yaml.includes(`webrtcServerKey: "C:\\\\Screen GOD\\\\192.168.178.66+2-key.pem"`));
  } finally {
    mediamtxConfig.configureWebrtcTls({});
  }

  const plain = mediamtxConfig.buildConfigYaml();
  assert.match(plain, /^webrtcEncryption: false$/m);
  assert.doesNotMatch(plain, /webrtcServerCert/);
});

test("the server answers https:// and upgrades wss:// with the certificate", async (t) => {
  const roomRegistry = require("../server/roomRegistry.js");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "screengod-tls-"));
  roomRegistry.configure({ getDataFolderPath: () => dataDir });

  const { startLocalServer } = require("../server/localServer.js");
  const loaded = tlsConfig.loadTls({ certPath: CERT, keyPath: KEY });
  const server = startLocalServer({
    port: 0,
    host: "127.0.0.1",
    appRootPath: path.join(__dirname, ".."),
    getHaClient: () => null,
    getCameraService: () => null,
    getRelayService: () => null,
    installUpdate: () => {},
    tls: loaded,
  });
  t.after(() => server.stop());
  await server.ready;

  assert.match(server.origin, /^https:\/\/localhost:/);
  const { port } = server.httpServer.address();
  const ca = fs.readFileSync(CERT);

  const status = await new Promise((resolve, reject) => {
    https
      .get({ host: "localhost", port, path: "/login.html", ca }, (res) => {
        res.resume();
        resolve(res.statusCode);
      })
      .on("error", reject);
  });
  assert.equal(status, 200);

  await new Promise((resolve, reject) => {
    const socket = new WebSocket(`wss://localhost:${port}/ws?role=control`, { ca });
    socket.once("open", () => {
      socket.close();
      resolve();
    });
    socket.once("error", reject);
  });
});
