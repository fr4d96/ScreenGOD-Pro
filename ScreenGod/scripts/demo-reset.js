// npm run demo:reset
//
// Throws away demo-data/ and rebuilds it from seed/demo/, so a demo that a
// visitor has played with starts clean again. Plain node: it never starts the
// app, and it refuses any folder not named demo-data, so it cannot reach data/.
//
// Stop the demo first - a running server would keep writing into the old
// folder's files.

const path = require("path");
const { resetDemoData, dataDir } = require("../demo/demoData.js");

const dir = dataDir(path.join(__dirname, ".."));
const result = resetDemoData({ dir });
console.log(`Demo data restored from the seed: ${result.dir}`);
