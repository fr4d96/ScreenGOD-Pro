// LonHand / USR-R16-T status query - the board's HTTP-to-UART bridge.
//
// (a) THIS IS A SECOND, INDEPENDENT CONTROL PATH.
// lonhandProtocol.js talks to the board over TCP 8899 (or 30000) using the
// binary `55 aa` frame format documented there. This module talks to the
// SAME board over HTTP, port 80, by asking its web UI's own AJAX endpoint:
//
//   GET /httpapi.json?&sndtime=<nonce>&CMD=UART_WRITE&UWHEXVAL=<value>
//
// The two paths are not aliases of each other and this file does not call
// into lonhandProtocol.js to reach the board - it only borrows that file's
// shared constants (RelayProtocolError, RELAY_MIN_CHANNEL, RELAY_MAX_CHANNEL,
// LOG_PREFIX) so the two control paths report errors the same way instead of
// each inventing its own error type.
//
// Measured live against http://192.168.178.123/indexen.html on 2026-09-17.
// The vendor page's own Init() issues UWHEXVAL=0 on load and re-issues it on
// a timer to poll status; AllUpdateColor() is what decodes the reply. That is
// the ground truth this module encodes - it is not a guess from a datasheet.
//
// (b) UWHEXVAL IS A WRITE CHANNEL. "0" IS THE ONLY VALUE THIS MODULE MAY SEND.
// UWHEXVAL is not a status-only parameter - it is the same field the vendor
// page uses to command the board:
//   "0"        -> read status (what this module builds)
//   "1".."8"   -> switch that one output channel
//   "17"       -> All Off
//   "18"       -> All On
// A caller who passes anything other than STATUS_QUERY_VALUE into that query
// is not reading the board, they are switching a relay or every relay on the
// door. This module only ever emits "0" - it has no function that builds any
// other UWHEXVAL, on purpose, so that "this module only reads" stays true by
// construction and not by convention.
//
// (c) A SET BIT IS NOT PROOF A DOOR OPENED.
// The mask this module decodes is the board's own belief about its relay
// coils - energised or not - read back over UART, the same way the `55 aa`
// path's acknowledgement is the board's own belief about a channel it just
// switched. See lonhandProtocol.js lines 33-37: an acknowledgement (there) or
// a set bit (here) proves the board's coil driver is in a given state and
// nothing about the door itself. A maglock can be de-energised and still be
// mechanically holding, or energised and already off its striker plate. Any
// claim that a DOOR opened must still come from a physical sensor, never from
// this bitmask.
//
// This module is PURE: no sockets, no HTTP, no timers. It only builds the
// query string and parses the text a transport layer hands it back. Writing
// and reading the wire is somebody else's file.

const { RelayProtocolError, RELAY_MIN_CHANNEL, RELAY_MAX_CHANNEL, LOG_PREFIX } = require("./lonhandProtocol.js");

// The one and only UWHEXVAL this module will ever build a query for - see (b)
// above. There is deliberately no exported helper that builds "1".."8", "17"
// or "18"; that belongs to the (separate) write path, not this status module.
const STATUS_QUERY_VALUE = "0";

// "INIT::" - the fixed prefix on every status reply, chars 0-5.
const RESPONSE_PREFIX = "INIT::";

// Chars 6-13 of the reply: eight digits, the working mode of inputs IN-1..IN-8.
// The vendor UI only ever shows "1".."4" for a mode, so anything outside that
// range means we mis-sliced the string or the firmware sent something this
// module has never seen.
const MODE_DIGIT_COUNT = 8;
const MIN_MODE_DIGIT = 1;
const MAX_MODE_DIGIT = 4;

// Number of output channels this board exposes. Reused from lonhandProtocol's
// RELAY_MIN_CHANNEL/RELAY_MAX_CHANNEL would be wrong here - that range is 1..16
// for the 16-channel board on the binary path, but AllUpdateColor() only ever
// walks bits 0..7 for outputs, so the HTTP status path is an 8-channel view
// even when the same physical board answers `55 aa` frames for 16 channels.
const STATUS_OUTPUT_CHANNEL_COUNT = 8;

// Build the status-read path for the board's HTTP-to-UART bridge.
//
// `nonce` exists purely as a cache-buster - the vendor page fills it with
// Math.random() so the browser (and any proxy in between) can't serve a
// stale response. Generating that randomness is NOT this function's job:
// keeping it pure and deterministic is what makes it testable without a
// board, so the caller (the transport layer) supplies the nonce.
function statusQueryPath(nonce) {
  const isFiniteNumber = typeof nonce === "number" && Number.isFinite(nonce);
  const isNonEmptyString = typeof nonce === "string" && nonce.length > 0;
  if (!isFiniteNumber && !isNonEmptyString) {
    throw new RelayProtocolError(
      `statusQueryPath nonce must be a finite number or a non-empty string, received ${String(nonce)}`,
    );
  }
  return `/httpapi.json?&sndtime=${nonce}&CMD=UART_WRITE&UWHEXVAL=${STATUS_QUERY_VALUE}`;
}

// Bitmask -> { 1: "on"|"off", ..., 8: "on"|"off" }.
//
// From the vendor page's own decode: `if((0x0001<<i)&(parseInt(numstr)))`,
// walked for i = 0..7, LSB first. A set bit means the coil for that channel
// is energised - see (c) at the top of this file for what that does and does
// not prove. Bits 8 and up carry input-pin readings, not output state, and
// are silently ignored: this function only ever looks at bits 0..7, so a mask
// with high bits set still reports exactly 8 outputs.
//
// Exported on its own (not just inlined into parseStatusResponse) so the
// bit arithmetic can be pinned by a test independent of the "INIT::" framing.
function outputsFromMask(mask) {
  if (!Number.isInteger(mask) || mask < 0) {
    throw new RelayProtocolError(`outputsFromMask expects a non-negative integer, received ${String(mask)}`);
  }
  const outputs = {};
  for (let i = 0; i < STATUS_OUTPUT_CHANNEL_COUNT; i += 1) {
    const channel = i + 1;
    outputs[channel] = (mask & (1 << i)) !== 0 ? "on" : "off";
  }
  return Object.freeze(outputs);
}

// Parse a raw status reply, e.g. "INIT::22222122223".
//
// Layout (see the header comment for where this comes from):
//   chars 0-5   "INIT::"
//   chars 6-13  eight mode digits, "1".."4", for IN-1..IN-8
//   chars 14+   a decimal integer string - the output+input bitmask, extracted
//               with the vendor's own `str.slice(14).replace(/[^0-9]/ig,"")`
//               so that stray non-digit noise the firmware appends is
//               tolerated exactly the way the vendor page tolerates it.
function parseStatusResponse(text) {
  if (typeof text !== "string") {
    throw new RelayProtocolError(`Status response must be a string, received ${typeof text}`);
  }
  if (!text.startsWith(RESPONSE_PREFIX)) {
    throw new RelayProtocolError(
      `Status response is missing the "${RESPONSE_PREFIX}" prefix: ${JSON.stringify(text)}`,
    );
  }

  const afterPrefix = text.slice(RESPONSE_PREFIX.length);
  if (afterPrefix.length < MODE_DIGIT_COUNT) {
    throw new RelayProtocolError(
      `Status response has fewer than ${MODE_DIGIT_COUNT} mode digits: ${JSON.stringify(text)}`,
    );
  }

  const modeDigits = afterPrefix.slice(0, MODE_DIGIT_COUNT);
  const modes = [];
  for (const digit of modeDigits) {
    const mode = Number(digit);
    if (!Number.isInteger(mode) || mode < MIN_MODE_DIGIT || mode > MAX_MODE_DIGIT) {
      throw new RelayProtocolError(
        `Status response mode digit "${digit}" is not in ${MIN_MODE_DIGIT}..${MAX_MODE_DIGIT}: ${JSON.stringify(text)}`,
      );
    }
    modes.push(mode);
  }

  // Everything after the 8 mode digits, i.e. text.slice(6 + 8) = text.slice(14).
  const maskSection = afterPrefix.slice(MODE_DIGIT_COUNT);
  if (maskSection.length === 0) {
    throw new RelayProtocolError(`Status response is missing the mask section: ${JSON.stringify(text)}`);
  }

  // Mirrors the vendor page's own extraction verbatim, non-digits and all.
  const digitsOnly = maskSection.replace(/[^0-9]/gi, "");
  if (digitsOnly.length === 0) {
    throw new RelayProtocolError(
      `Status response mask section has no digits to parse: ${JSON.stringify(text)}`,
    );
  }

  const mask = parseInt(digitsOnly, 10);
  if (!Number.isInteger(mask) || mask < 0) {
    throw new RelayProtocolError(
      `Status response mask did not parse to a non-negative integer: ${JSON.stringify(text)}`,
    );
  }

  return Object.freeze({
    modes: Object.freeze(modes),
    mask,
    outputs: outputsFromMask(mask),
  });
}

module.exports = {
  LOG_PREFIX,
  RELAY_MIN_CHANNEL,
  RELAY_MAX_CHANNEL,
  STATUS_QUERY_VALUE,
  STATUS_OUTPUT_CHANNEL_COUNT,
  RelayProtocolError,
  statusQueryPath,
  outputsFromMask,
  parseStatusResponse,
};
