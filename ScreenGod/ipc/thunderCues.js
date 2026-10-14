// Where each thunder clap lands in Thunder.mp3 (16:41, 1001.3 s), in seconds
// from the start of the file. Used by the Thunder light effect
// (ipc/lightHandlers.js) to flash the strip on the bang.
//
// How these were found (2026-10-14): EscapeRoomSFX's ThunderLight.py carried a
// hand-made list of the gaps between claps ("flashbreaks", 67 gaps summing to
// the track length). Each of those was snapped to the steepest loudness rise
// within -1.5 s / +2 s of it in the decoded audio, and two that landed on the
// same clap were merged. Every clap here rises 7-20 dB over its background.
//
// Only valid for that exact file. A different recording needs its own list.

const THUNDER_DURATION_SECONDS = 1001.3;

const THUNDER_CLAP_SECONDS = Object.freeze([
  4.55, 15.57, 27.10, 50.00, 66.45, 69.62, 72.75, 81.17, 86.30, 94.08,
  96.78, 104.17, 108.58, 145.38, 148.10, 163.43, 182.10, 188.75, 201.47, 219.88,
  229.28, 244.40, 254.00, 282.12, 290.88, 308.38, 335.60, 341.52, 348.10, 370.55,
  374.60, 408.35, 412.45, 447.98, 455.05, 469.75, 514.90, 527.70, 549.30, 593.65,
  608.58, 644.70, 647.38, 663.05, 681.77, 690.17, 719.20, 743.58, 748.58, 781.30,
  807.70, 835.95, 840.65, 849.17, 869.85, 873.88, 907.70, 911.58, 918.90, 923.52,
  948.50, 953.23, 963.50, 969.08, 983.92,
]);

module.exports = { THUNDER_DURATION_SECONDS, THUNDER_CLAP_SECONDS };
