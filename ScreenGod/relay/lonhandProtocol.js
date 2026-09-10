// LonHand / USR-R16-T wire protocol.
//
// Ported from the Escape Quest repo's packages/shared/src/hardware/
// lonhand-protocol.ts. TypeScript -> CommonJS; the encoding and every constant
// are unchanged.
//
//   TCP, port 8899 (some firmware/configs use 30000)
//   On connect:  send  password + "\r\n"        <- plaintext, no real auth
//   Command:     55 AA 00 03 00 [STATE] [CHANNEL] [CHECKSUM]
//                STATE   0x02 = ON, 0x01 = OFF
//                CHANNEL 1-16
//                CHECKSUM sum of bytes 2-6
//
// VERIFIED against Jackpot Room 3 (192.168.178.48) on 2026-09-10. The request
// encoding below is exactly right, and the board answers.
//
// THE BOARD IS NOT WRITE-ONLY. Earlier versions of this file said it was,
// inherited from openHAB's notes, and that was wrong. The real exchange is:
//
//   connect
//   -> "<password>\r\n"                     (CRLF specifically; LF alone is
//   <- "OK" or "NO"                           refused, as is no terminator)
//   -> 55 aa 00 03 00 [STATE] [CH] [SUM]
//   <- aa 55 00 04 00 [0x80|STATE] [CH] [RESULTING STATE] [SUM]
//
// Until authenticated the board answers "NO" to absolutely everything - a valid
// frame, a corrupt one, a bare header, the text "hello". So a refusal says
// nothing about whether the frame was well-formed.
//
// WHAT AN ACKNOWLEDGEMENT DOES AND DOES NOT PROVE
//
// It proves the board RECEIVED the command, understood it, and believes the
// channel is now in the reported state. That is far more than this code once
// assumed it could know, and it is still NOT proof that a relay physically
// moved, that a maglock released, or that a door opened. A board reporting
// channel 3 off cannot tell you the cabinet swung open. Anything a human reads
// as the state of a DOOR must still come from a sensor.

const LOG_PREFIX = "[Relay]";

// `55 AA 00 03 00` - fixed preamble on every command frame.
const RELAY_FRAME_HEADER = Object.freeze([0x55, 0xaa, 0x00, 0x03, 0x00]);

// Header (5) + state (1) + channel (1) + checksum (1).
const RELAY_FRAME_LENGTH = 8;

// Byte offsets, zero-indexed.
const RELAY_STATE_OFFSET = 5;
const RELAY_CHANNEL_OFFSET = 6;
const RELAY_CHECKSUM_OFFSET = 7;

// "CHECKSUM sum of bytes 2-6", read as zero-indexed offsets 2..6 inclusive -
// i.e. `0x00 + 0x03 + 0x00 + STATE + CHANNEL`, masked to one byte.
//
// The alternative reading (one-indexed) would sum `AA 00 03 00 STATE` and
// exclude the channel entirely, making every channel's frame checksum
// identical. A checksum that cannot tell channel 1 from channel 16 is not a
// checksum, so the zero-indexed reading is the only coherent one. This remains
// an inference from an ambiguous sentence - confirm it on the bench, and if the
// board disagrees, fix RELAY_CHECKSUM_RANGE and the tests together.
const RELAY_CHECKSUM_RANGE = Object.freeze({ start: 2, endInclusive: 6 });

const RELAY_STATE_BYTE = Object.freeze({
  on: 0x02,
  off: 0x01,
});

const RELAY_MIN_CHANNEL = 1;
const RELAY_MAX_CHANNEL = 16;

// Candidate ports, in the order the Phase R2 probe should try them.
const RELAY_CANDIDATE_PORTS = Object.freeze([8899, 30000]);

class RelayProtocolError extends RangeError {
  constructor(message) {
    super(message);
    this.name = "RelayProtocolError";
  }
}

// Throws unless `channel` is an integer in 1..16.
function assertRelayChannel(channel) {
  if (!Number.isInteger(channel) || channel < RELAY_MIN_CHANNEL || channel > RELAY_MAX_CHANNEL) {
    throw new RelayProtocolError(
      `Relay channel must be an integer in ${RELAY_MIN_CHANNEL}..${RELAY_MAX_CHANNEL}, received ${String(channel)}`,
    );
  }
}

// Sum of offsets 2..6 inclusive, masked to a single byte.
function relayChecksum(bytes) {
  let sum = 0;
  for (let i = RELAY_CHECKSUM_RANGE.start; i <= RELAY_CHECKSUM_RANGE.endInclusive; i += 1) {
    const byte = bytes[i];
    if (byte === undefined) {
      throw new RelayProtocolError(
        `Cannot checksum: frame is ${bytes.length} bytes, needs at least ${RELAY_CHECKSUM_RANGE.endInclusive + 1}`,
      );
    }
    sum += byte;
  }
  return sum & 0xff;
}

// Build one command frame. Pure - no I/O, no connection, safe in unit tests.
function encodeRelayFrame(channel, state) {
  assertRelayChannel(channel);
  const stateByte = RELAY_STATE_BYTE[state];
  if (stateByte === undefined) {
    throw new RelayProtocolError(`Relay state must be "on" or "off", received ${String(state)}`);
  }
  const frame = new Uint8Array(RELAY_FRAME_LENGTH);
  frame.set(RELAY_FRAME_HEADER, 0);
  frame[RELAY_STATE_OFFSET] = stateByte;
  frame[RELAY_CHANNEL_OFFSET] = channel;
  frame[RELAY_CHECKSUM_OFFSET] = relayChecksum(frame);
  return frame;
}

// Inverse of encodeRelayFrame. Used by the tests and by the bench tooling, so
// that a frame captured off the wire from the vendor's own app can be checked
// against what we would have sent.
function decodeRelayFrame(frame) {
  if (frame.length !== RELAY_FRAME_LENGTH) {
    throw new RelayProtocolError(
      `Expected a ${RELAY_FRAME_LENGTH}-byte frame, received ${frame.length}`,
    );
  }
  for (const [i, expected] of RELAY_FRAME_HEADER.entries()) {
    if (frame[i] !== expected) {
      throw new RelayProtocolError(
        `Bad header at offset ${i}: expected 0x${expected.toString(16)}, got 0x${(frame[i] ?? 0).toString(16)}`,
      );
    }
  }
  const stateByte = frame[RELAY_STATE_OFFSET];
  const state = Object.keys(RELAY_STATE_BYTE).find((key) => RELAY_STATE_BYTE[key] === stateByte);
  if (state === undefined) {
    throw new RelayProtocolError(`Unknown state byte 0x${(stateByte ?? 0).toString(16)}`);
  }
  const channel = frame[RELAY_CHANNEL_OFFSET] ?? -1;
  assertRelayChannel(channel);
  const checksum = relayChecksum(frame);
  if (frame[RELAY_CHECKSUM_OFFSET] !== checksum) {
    throw new RelayProtocolError(
      `Checksum mismatch: frame says 0x${(frame[RELAY_CHECKSUM_OFFSET] ?? 0).toString(16)}, computed 0x${checksum.toString(16)}`,
    );
  }
  return { channel, state };
}

// `55 aa 00 03 00 02 01 06` - for the relay audit log, which must be readable
// by a human reconstructing what happened during a game.
function formatFrameHex(frame) {
  return Array.from(frame, (b) => b.toString(16).padStart(2, "0")).join(" ");
}

// The plaintext handshake the board expects immediately after connect.
//
// The CRLF is not decoration: verified on a real board, "<password>\n" and a
// bare "<password>" are both answered "NO", and only "<password>\r\n" is
// answered "OK". The password itself is never written down here - it lives
// encrypted under userData, keyed by room.
function encodeRelayHandshake(password) {
  return new TextEncoder().encode(`${password}\r\n`);
}

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

/** What the board sends after a handshake it accepted / refused. */
const HANDSHAKE_ACCEPTED = "OK";
const HANDSHAKE_REFUSED = "NO";

/** `AA 55` - the request header, reversed. */
const RESPONSE_HEADER = Object.freeze([0xaa, 0x55]);
const RESPONSE_LENGTH = 9;

const RESPONSE_ECHO_OFFSET = 5;    // 0x80 | the state byte we asked for
const RESPONSE_CHANNEL_OFFSET = 6;
const RESPONSE_STATE_OFFSET = 7;   // 1 = closed/on, 0 = open/off
const RESPONSE_CHECKSUM_OFFSET = 8;

/** Sum of offsets 2..7 - one byte wider than the request's 2..6. */
const RESPONSE_CHECKSUM_RANGE = Object.freeze({ start: 2, endInclusive: 7 });

function responseChecksum(bytes) {
  let sum = 0;
  for (let i = RESPONSE_CHECKSUM_RANGE.start; i <= RESPONSE_CHECKSUM_RANGE.endInclusive; i += 1) {
    const byte = bytes[i];
    if (byte === undefined) {
      throw new RelayProtocolError(
        `Cannot checksum a response of ${bytes.length} bytes; needs at least ${RESPONSE_CHECKSUM_RANGE.endInclusive + 1}`,
      );
    }
    sum += byte;
  }
  return sum & 0xff;
}

/**
 * Decode the board's acknowledgement.
 *
 * Returns { channel, state, echoedState } where `state` is what the BOARD says
 * the channel is now - which is the useful part, and the thing a bare "we sent
 * some bytes" could never tell us.
 */
function decodeRelayResponse(frame) {
  if (frame.length !== RESPONSE_LENGTH) {
    throw new RelayProtocolError(
      `Expected a ${RESPONSE_LENGTH}-byte response, received ${frame.length}`,
    );
  }
  for (const [i, expected] of RESPONSE_HEADER.entries()) {
    if (frame[i] !== expected) {
      throw new RelayProtocolError(
        `Bad response header at offset ${i}: expected 0x${expected.toString(16)}, got 0x${(frame[i] ?? 0).toString(16)}`,
      );
    }
  }

  const checksum = responseChecksum(frame);
  if (frame[RESPONSE_CHECKSUM_OFFSET] !== checksum) {
    throw new RelayProtocolError(
      `Response checksum mismatch: frame says 0x${(frame[RESPONSE_CHECKSUM_OFFSET] ?? 0).toString(16)}, computed 0x${checksum.toString(16)}`,
    );
  }

  const channel = frame[RESPONSE_CHANNEL_OFFSET] ?? -1;
  assertRelayChannel(channel);

  // The board reports the resulting state as 1 (closed) or 0 (open), not with
  // the 0x02/0x01 bytes the request uses. Different alphabet, same idea.
  const raw = frame[RESPONSE_STATE_OFFSET];
  if (raw !== 0 && raw !== 1) {
    throw new RelayProtocolError(`Unknown resulting state byte 0x${(raw ?? 0).toString(16)}`);
  }

  // Byte 5 is 0x80 | the state byte we asked for, so it says which command is
  // being acknowledged rather than what the outcome was.
  const echoed = (frame[RESPONSE_ECHO_OFFSET] ?? 0) & 0x7f;
  const echoedState = Object.keys(RELAY_STATE_BYTE).find((key) => RELAY_STATE_BYTE[key] === echoed) || null;

  return { channel, state: raw === 1 ? "on" : "off", echoedState };
}

module.exports = {
  LOG_PREFIX,
  RELAY_FRAME_HEADER,
  RELAY_FRAME_LENGTH,
  RELAY_STATE_OFFSET,
  RELAY_CHANNEL_OFFSET,
  RELAY_CHECKSUM_OFFSET,
  RELAY_CHECKSUM_RANGE,
  RELAY_STATE_BYTE,
  RELAY_MIN_CHANNEL,
  RELAY_MAX_CHANNEL,
  RELAY_CANDIDATE_PORTS,
  RelayProtocolError,
  assertRelayChannel,
  relayChecksum,
  encodeRelayFrame,
  decodeRelayFrame,
  formatFrameHex,
  encodeRelayHandshake,
  HANDSHAKE_ACCEPTED,
  HANDSHAKE_REFUSED,
  RESPONSE_HEADER,
  RESPONSE_LENGTH,
  RESPONSE_CHECKSUM_RANGE,
  responseChecksum,
  decodeRelayResponse,
};
