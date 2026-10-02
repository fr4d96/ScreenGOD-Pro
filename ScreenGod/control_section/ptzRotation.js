// The arrow pad's directions, turned to match a rotated picture.
//
// A camera tile can show its picture rotated 90, 180 or 270 degrees clockwise
// (the Rotation field in Cameras settings, or the rotate button on the tile).
// The pad used to send its arrow straight to the camera, so on a picture turned
// 90 degrees "up" slid the view sideways, and at 180 every arrow ran backwards.
// The operator steers by what is on the screen, so the arrow they press is a
// SCREEN direction; this turns it back into the direction the camera itself
// has to move for the picture to go that way.
//
// Split out from control_section/cameras.js so it can be tested: the DOM half
// is untestable here (no browser test runner) and this is the part with a
// rule worth pinning. Loaded as a plain <script> in index.html AND required by
// its test, so it publishes to `window` in a browser and `module.exports` in
// Node - the same arrangement as relayFormat.js.

(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.ptzRotation = api;
})(typeof window !== "undefined" ? window : this, function () {
  "use strict";

  // The pad's eight arrows, clockwise from up, as index.html's data-ptz names
  // them. Adjacent entries are 45 degrees apart.
  const CLOCKWISE = [
    "up",
    "top-right",
    "right",
    "bottom-right",
    "down",
    "bottom-left",
    "left",
    "top-left",
  ];

  // The picture is the camera's view turned `rotation` degrees clockwise, so a
  // camera move shows up on screen turned the same way. To get a given screen
  // direction, send the one `rotation` degrees ANTI-clockwise of it: on a 90
  // degree picture, the camera moving left is what reads as "up" on screen.
  //
  // Anything that is not one of the eight arrows - "reset", the centre button -
  // has no direction to turn and passes through untouched, as does any
  // rotation that is not a quarter turn.
  function cameraDirection(screenDirection, rotation) {
    const index = CLOCKWISE.indexOf(screenDirection);
    const degrees = Number(rotation);
    if (index === -1 || ![90, 180, 270].includes(degrees)) return screenDirection;
    const steps = degrees / 45;
    return CLOCKWISE[(index - steps + CLOCKWISE.length) % CLOCKWISE.length];
  }

  return { cameraDirection };
});
