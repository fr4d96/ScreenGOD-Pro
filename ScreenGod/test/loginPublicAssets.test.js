// Everything the sign-in page loads must be reachable before sign-in. On
// 2026-10-29 login.html linked styles/theme.css, which sat behind the gate:
// the browser got a redirect to the sign-in page instead of CSS, and the
// page drew white with Times. This reads what login.html and theme.css
// actually ask for, so a new font or stylesheet cannot slip back behind it.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { isPublicAsset } = require("../server/localServer.js");

const ROOT = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

function loginPageAssets() {
  const html = read("login.html");
  return [...html.matchAll(/(?:href|src)="(\/[^"]+)"/g)].map((match) => match[1]);
}

function themeFonts() {
  const css = read("styles/theme.css");
  return [...css.matchAll(/url\("([^"]+)"\)/g)].map((match) => new URL(match[1], "http://x/styles/theme.css").pathname);
}

test("every file login.html links is reachable before sign-in", () => {
  const assets = loginPageAssets();
  assert.ok(assets.includes("/styles/theme.css"));
  for (const asset of assets) assert.ok(isPublicAsset(asset), `${asset} is behind the sign-in`);
});

test("every font theme.css loads is reachable before sign-in", () => {
  const fonts = themeFonts();
  assert.ok(fonts.length > 0);
  for (const font of fonts) {
    assert.ok(fs.existsSync(path.join(ROOT, font)), `${font} does not exist`);
    assert.ok(isPublicAsset(font), `${font} is behind the sign-in`);
  }
});

test("the rest of the app stays behind the sign-in", () => {
  for (const pathname of ["/rooms.html", "/index.html", "/styles/rooms.css", "/styles/fonts/other.ttf", "/data/config.json"]) {
    assert.equal(isPublicAsset(pathname), false, pathname);
  }
});
