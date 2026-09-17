// HTTPS for the local server.
//
// Plain HTTP works, but Chrome labels every http:// page that is not localhost
// "Not secure", refuses to install the console as an app, and - the part that
// actually matters - the access token and admin password cross the network in
// the clear. So the server can be handed a certificate.
//
// The expected source is mkcert: a small certificate authority created on the
// server PC, whose root (rootCA.pem, never rootCA-key.pem) is installed on each
// room PC. The certificate must name every address a browser will use -
// the server's LAN IP for room PCs, and localhost for this machine's own
// windows:
//
//   mkcert 192.168.178.66 localhost 127.0.0.1
//
// HTTPS_CERT and HTTPS_KEY are both set or both unset. One without the other is
// somebody half-way through setting it up, and quietly falling back to HTTP
// would leave every room shortcut pointing at an https:// address that nothing
// answers - so it is refused, with a message that says which one is missing.
//
// Deliberately Electron-free, like envBootstrap.js, so it is testable with
// plain `node --test`.

const fs = require("fs");
const path = require("path");
const tls = require("tls");
const crypto = require("crypto");

// Relative paths resolve against the folder the .env was loaded from, so
// `HTTPS_CERT=192.168.178.66+2.pem` means "the file next to .env" no matter
// where the app was launched from.
function resolvePath(value, baseDir) {
  return path.isAbsolute(value) ? value : path.resolve(baseDir || process.cwd(), value);
}

function readPem(filePath, label, envName) {
  try {
    return fs.readFileSync(filePath);
  } catch (error) {
    throw new Error(
      `Cannot read the HTTPS ${label} at ${filePath} (${error.code || error.message}).\n` +
        `  Check ${envName} in .env - a relative path is resolved from the folder .env is in.`
    );
  }
}

// Returns null when HTTPS is not configured. Otherwise returns what the server,
// MediaMTX and the Electron windows each need, or throws a message meant to be
// read by whoever is setting up the venue.
function loadTls({ certPath, keyPath, baseDir, now = new Date() } = {}) {
  const cert = typeof certPath === "string" ? certPath.trim() : "";
  const key = typeof keyPath === "string" ? keyPath.trim() : "";

  if (!cert && !key) return null;
  if (!cert || !key) {
    const missing = cert ? "HTTPS_KEY" : "HTTPS_CERT";
    throw new Error(
      `HTTPS is half configured: ${missing} is not set.\n` +
        "  Set both HTTPS_CERT and HTTPS_KEY in .env, or remove both to serve plain HTTP."
    );
  }

  const resolvedCert = resolvePath(cert, baseDir);
  const resolvedKey = resolvePath(key, baseDir);
  const certPem = readPem(resolvedCert, "certificate", "HTTPS_CERT");
  const keyPem = readPem(resolvedKey, "private key", "HTTPS_KEY");

  let x509;
  try {
    x509 = new crypto.X509Certificate(certPem);
  } catch {
    throw new Error(
      `${resolvedCert} is not a certificate.\n` +
        "  HTTPS_CERT should be mkcert's <name>.pem, and HTTPS_KEY its <name>-key.pem."
    );
  }

  // Catches the key and certificate being swapped or coming from two different
  // mkcert runs - otherwise Node's own wording ("key values mismatch") is all
  // anyone would see.
  try {
    tls.createSecureContext({ cert: certPem, key: keyPem });
  } catch (error) {
    throw new Error(
      `The HTTPS certificate and key do not belong together (${error.message}).\n` +
        `  HTTPS_CERT: ${resolvedCert}\n  HTTPS_KEY:  ${resolvedKey}\n` +
        "  Use the <name>.pem and <name>-key.pem files from the same mkcert command."
    );
  }

  const validTo = new Date(x509.validTo);

  return {
    cert: certPem,
    key: keyPem,
    certPath: resolvedCert,
    keyPath: resolvedKey,
    // The certificate's own identity, so the Electron windows can trust THIS
    // certificate on this machine without trusting anything else.
    fingerprint256: x509.fingerprint256,
    names: parseSubjectAltNames(x509.subjectAltName),
    validTo,
    expired: validTo.getTime() <= now.getTime(),
  };
}

// "DNS:localhost, IP Address:192.168.178.66" -> ["localhost", "192.168.178.66"]
function parseSubjectAltNames(subjectAltName) {
  if (!subjectAltName) return [];
  return subjectAltName
    .split(",")
    .map((entry) => entry.trim().replace(/^(DNS|IP Address):/, ""))
    .filter(Boolean);
}

// One line for the startup log. The address list is what someone debugging a
// room PC's certificate warning needs first: it is almost always an IP that
// changed, or one that was never in the certificate.
function describeTls(tlsInfo) {
  if (!tlsInfo) return "HTTPS off (plain HTTP)";
  const expiry = tlsInfo.validTo.toISOString().slice(0, 10);
  return (
    `HTTPS on - certificate covers ${tlsInfo.names.join(", ") || "(no names)"}; ` +
    `${tlsInfo.expired ? "EXPIRED" : "expires"} ${expiry}`
  );
}

// Does this certificate - as presented to Chromium - belong to us? Chromium
// hands certificates over as PEM, so compare fingerprints rather than text.
function matchesCertificate(tlsInfo, pem) {
  if (!tlsInfo || !pem) return false;
  try {
    return new crypto.X509Certificate(pem).fingerprint256 === tlsInfo.fingerprint256;
  } catch {
    return false;
  }
}

module.exports = { loadTls, describeTls, matchesCertificate, parseSubjectAltNames };
