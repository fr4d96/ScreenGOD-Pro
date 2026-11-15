// Stands in for Electron's safeStorage in demo mode.
//
// The real one is bound to the machine's keychain; the demo holds no secrets
// (no camera, relay or Home Assistant credentials exist), so this only has to
// satisfy the stores' "can I encrypt?" checks. It is NOT encryption.

module.exports = {
  isEncryptionAvailable: () => true,
  encryptString: (plain) => Buffer.from(`demo:${plain}`, "utf8"),
  decryptString: (buffer) => Buffer.from(buffer).toString("utf8").replace(/^demo:/, ""),
};
