// A clue file's theme colour (its settings record's `accent`, "#rrggbb"),
// turned into the accent tokens theme.css defines and applied to an element:
// the console's <html>, a room's card on the Rooms page, the Edit hints page.
//
// One colour in, the whole family out. theme.css's accent is five related
// shades plus the bare channels for glows - a fill, its pressed state, a tint
// for text on dark, a dark surface, and the text colour that sits ON the fill
// - and asking an admin to pick six colours that work together would be
// asking for an unreadable console. They are derived here instead, by
// lightness, so any colour picked gives the same relationships the gold does.
//
// The backgrounds come with it: the page, the six panel surfaces, the hairline
// borders and the parchment hint cards all take the colour's hue (the gold
// console is warm brown for the same reason), kept dark and only lightly
// saturated so text keeps its contrast whatever colour is picked.
//
// Set as inline custom properties, which beat every stylesheet rule - so a
// theme colour wins over the theme's own (Halloween's orange) without
// seasonal.css having to know about it. Passing no colour removes them, and
// the stylesheet's colour comes back.
(function () {
  const TOKENS = [
    "--accent", "--accent-strong", "--accent-soft", "--accent-deep", "--on-accent", "--accent-rgb",
    "--bg", "--surface-1", "--surface-2", "--surface-3", "--surface-4", "--surface-5", "--surface-6",
    "--paper", "--paper-2", "--paper-3",
    "--line", "--line-strong", "--line-bright",
  ];
  const HEX = /^#[0-9a-f]{6}$/i;

  function toRgb(hex) {
    const n = parseInt(hex.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  function toHsl([r, g, b]) {
    r /= 255;
    g /= 255;
    b /= 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) / 2;
    if (max === min) return [0, 0, l];
    const d = max - min;
    const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    let h;
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    return [h / 6, s, l];
  }

  function fromHsl(h, s, l) {
    const clamp = (v) => Math.min(1, Math.max(0, v));
    s = clamp(s);
    l = clamp(l);
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    const channel = (t) => {
      if (t < 0) t += 1;
      if (t > 1) t -= 1;
      if (t < 1 / 6) return p + (q - p) * 6 * t;
      if (t < 1 / 2) return q;
      if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
      return p;
    };
    const hex = [channel(h + 1 / 3), channel(h), channel(h - 1 / 3)]
      .map((v) => Math.round(v * 255).toString(16).padStart(2, "0"))
      .join("");
    return `#${hex}`;
  }

  // WCAG relative luminance - decides whether text on the fill is dark ink or
  // white, so a pale yellow and a deep blue are both readable buttons.
  function luminance([r, g, b]) {
    const lin = (c) => {
      c /= 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  }

  // The dark stack, page to hover, at the same lightness steps theme.css's
  // own surfaces use. Saturation is capped: a fully saturated blue at 10%
  // lightness reads as navy ink, not a dark console. A grey or silver (s near
  // 0) stays a neutral grey.
  const SURFACES = [
    ["--bg", 0.045],
    ["--surface-1", 0.065],
    ["--surface-2", 0.085],
    ["--surface-3", 0.11],
    ["--surface-4", 0.145],
    ["--surface-5", 0.19],
    ["--surface-6", 0.25],
  ];
  const PAPERS = [
    ["--paper", 0.88],
    ["--paper-2", 0.81],
    ["--paper-3", 0.68],
  ];

  function accentPalette(hex) {
    const rgb = toRgb(hex);
    const [h, s, l] = toHsl(rgb);
    const surfaceSat = Math.min(s, 1) * 0.55;
    const paperSat = Math.min(s, 1) * 0.55;
    const tint = (sat) => (steps) => Object.fromEntries(steps.map(([name, light]) => [name, fromHsl(h, sat, light)]));
    const channels = rgb.join(", ");
    return {
      ...tint(surfaceSat)(SURFACES),
      ...tint(paperSat)(PAPERS),
      "--line": `rgba(${channels}, 0.16)`,
      "--line-strong": `rgba(${channels}, 0.32)`,
      "--line-bright": `rgba(${channels}, 0.55)`,
      "--accent": hex.toLowerCase(),
      "--accent-strong": fromHsl(h, s, l - 0.12),
      "--accent-soft": fromHsl(h, Math.min(s, 0.85), Math.max(l, 0.5) + 0.2),
      "--accent-deep": fromHsl(h, s * 0.5, 0.14),
      "--on-accent": luminance(rgb) > 0.3 ? "#1a1208" : "#ffffff",
      "--accent-rgb": channels,
    };
  }

  function applyAccent(element, hex) {
    if (!element) return;
    if (typeof hex === "string" && HEX.test(hex)) {
      for (const [name, value] of Object.entries(accentPalette(hex))) {
        element.style.setProperty(name, value);
      }
    } else {
      for (const name of TOKENS) element.style.removeProperty(name);
    }
  }

  window.accentPalette = accentPalette;
  window.applyAccent = applyAccent;
})();
