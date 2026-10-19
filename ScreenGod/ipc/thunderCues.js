// Where each thunder clap starts in Thunder.mp3 (16:41, 1001.3 s), in seconds
// from the start of the file. Used by the Thunder light effect
// (ipc/lightHandlers.js): the strip flashes just before each of these, so the
// players see the lightning and then hear the thunder.
//
// How these were found (2026-10-19): the whole file was decoded and its
// loudness measured every 10 ms in three bands - all of it, below 250 Hz (the
// boom) and 2-8 kHz (the crack). The rain sits steady under the claps, so a
// clap is where the crack or the boom jumps 9 dB or more over the rolling
// 10 s median and the overall level jumps at least 6 dB with it. Each time is
// where that rise begins - the first moment the clap can be heard - not its
// peak. Claps closer than 2.5 s were merged into the louder one, since the
// strip needs about that long per flash. 86 claps, 6-15 dB over the rain.
//
// This replaced the 2026-10-14 list, which came from ThunderLight.py's hand-
// made gaps: it missed about 25 clear claps (the loudest, at 120.5 s, among
// them), had some faint ones, and a few landed over a second off (27.1 for 28.3).
//
// Only valid for that exact file. A different recording needs its own list.

const THUNDER_DURATION_SECONDS = 1001.3;

const THUNDER_CLAP_SECONDS = Object.freeze([
  4.14, 15.52, 28.27, 41.63, 49.95, 55.97, 66.33, 72.66, 76.94, 80.99,
  86.85, 92.88, 96.66, 106.96, 110.48, 120.51, 124.89, 128.56, 145.32, 147.92,
  163.58, 188.75, 201.44, 219.79, 244.23, 253.92, 264.00, 269.79, 281.97, 297.46,
  308.23, 317.85, 326.72, 335.54, 341.39, 348.67, 354.42, 357.53, 370.49, 374.51,
  379.66, 408.28, 424.08, 430.08, 435.91, 448.74, 469.58, 503.78, 514.84, 527.63,
  540.28, 549.27, 565.67, 571.99, 577.76, 586.18, 592.39, 603.06, 606.27, 609.77,
  619.83, 644.64, 647.30, 662.88, 688.07, 719.13, 743.55, 753.06, 763.34, 781.28,
  807.66, 819.41, 836.36, 840.73, 856.84, 869.82, 873.82, 907.58, 923.41, 929.66,
  935.22, 947.97, 954.26, 968.89, 977.35, 984.51,
]);

module.exports = { THUNDER_DURATION_SECONDS, THUNDER_CLAP_SECONDS };
