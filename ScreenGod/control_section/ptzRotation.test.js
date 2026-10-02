const test = require("node:test");
const assert = require("node:assert");

const { cameraDirection } = require("./ptzRotation.js");

// The operator presses the arrow for the way they want the PICTURE to go.
// These pin which way the camera is told to move for that, per rotation.

test("an unrotated picture sends every arrow unchanged", () => {
  for (const arrow of ["up", "top-right", "right", "bottom-right", "down", "bottom-left", "left", "top-left"]) {
    assert.strictEqual(cameraDirection(arrow, 0), arrow);
  }
});

test("a picture turned 90 degrees: up on screen is the camera moving left", () => {
  assert.strictEqual(cameraDirection("up", 90), "left");
  assert.strictEqual(cameraDirection("right", 90), "up");
  assert.strictEqual(cameraDirection("down", 90), "right");
  assert.strictEqual(cameraDirection("left", 90), "down");
  assert.strictEqual(cameraDirection("top-right", 90), "top-left");
});

test("a picture turned 180 degrees runs every arrow the opposite way", () => {
  assert.strictEqual(cameraDirection("up", 180), "down");
  assert.strictEqual(cameraDirection("left", 180), "right");
  assert.strictEqual(cameraDirection("top-left", 180), "bottom-right");
  assert.strictEqual(cameraDirection("bottom-left", 180), "top-right");
});

test("a picture turned 270 degrees: up on screen is the camera moving right", () => {
  assert.strictEqual(cameraDirection("up", 270), "right");
  assert.strictEqual(cameraDirection("right", 270), "down");
  assert.strictEqual(cameraDirection("down", 270), "left");
  assert.strictEqual(cameraDirection("left", 270), "up");
  assert.strictEqual(cameraDirection("bottom-right", 270), "bottom-left");
});

test("rotations arrive as strings from the tile and still work", () => {
  // cameras.js keeps rotation as the string rotationOf() returns.
  assert.strictEqual(cameraDirection("up", "90"), "left");
});

test("recentre, and anything that is not an arrow, passes through", () => {
  assert.strictEqual(cameraDirection("reset", 90), "reset");
  assert.strictEqual(cameraDirection("zoom-in", 180), "zoom-in");
});

test("a rotation that is not a quarter turn leaves the arrow alone", () => {
  assert.strictEqual(cameraDirection("up", 45), "up");
  assert.strictEqual(cameraDirection("up", undefined), "up");
  assert.strictEqual(cameraDirection("up", null), "up");
});
