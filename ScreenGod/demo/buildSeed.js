// Generates seed/demo/ from demo/demoCatalog.js. Run with
//
//     node demo/buildSeed.js
//
// The output is committed, so a demo start never needs this; it exists so the
// seed can be regenerated (or the invented content edited in demoCatalog.js)
// without hand-editing JSON and SVG. The JSON, SVG and WAV output is
// deterministic. The short intro videos need ffmpeg and sharp (already a
// dependency); a different ffmpeg build writes different bytes.
//
// Plain node, no Electron, no network, never touches data/.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { ROOMS, STAFF, TEAM_NAMES } = require("./demoCatalog.js");

const SEED_DIR = path.join(__dirname, "..", "seed", "demo");

// The date the sample sessions are "now" relative to. demoData.js shifts every
// session date forward by (today - REFERENCE_DATE) when it builds demo-data/,
// so the sample games always look recent instead of months old.
const REFERENCE_DATE = "2026-11-14";

// Small deterministic generator (mulberry32).
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function esc(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// A simple placeholder picture: coloured panel, a ring of cogs, three lines of
// text. Obviously a placeholder, generated, and free to copy.
function placeholderSvg({ room, puzzle, hue }) {
  const cogs = [0, 1, 2, 3, 4, 5]
    .map((i) => {
      const angle = (i / 6) * Math.PI * 2;
      const cx = 400 + Math.cos(angle) * 150;
      const cy = 210 + Math.sin(angle) * 95;
      return `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${28 + (i % 3) * 8}" fill="none" stroke="hsl(${hue},60%,78%)" stroke-width="6" stroke-dasharray="10 6"/>`;
    })
    .join("");
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="500" viewBox="0 0 800 500">` +
    `<rect width="800" height="500" fill="hsl(${hue},45%,22%)"/>` +
    `<rect x="16" y="16" width="768" height="468" fill="none" stroke="hsl(${hue},60%,70%)" stroke-width="3"/>` +
    `${cogs}<circle cx="400" cy="210" r="46" fill="hsl(${hue},60%,70%)"/>` +
    `<text x="400" y="352" text-anchor="middle" font-family="sans-serif" font-size="30" fill="#fff">${esc(puzzle)}</text>` +
    `<text x="400" y="392" text-anchor="middle" font-family="sans-serif" font-size="20" fill="hsl(${hue},60%,82%)">${esc(room)}</text>` +
    `<text x="400" y="452" text-anchor="middle" font-family="sans-serif" font-size="16" fill="hsl(${hue},30%,70%)">Placeholder hint image (demo)</text>` +
    `</svg>\n`
  );
}

// A short rumble: decaying noise, 8-bit mono. Stands in for the Thunder sound
// the sample room's storm light references.
function thunderWav() {
  const rate = 11025;
  const seconds = 1.6;
  const count = Math.floor(rate * seconds);
  const rand = rng(99);
  const data = Buffer.alloc(count);
  let low = 0;
  for (let i = 0; i < count; i += 1) {
    const t = i / count;
    const envelope = Math.exp(-3.2 * t) * (t < 0.03 ? t / 0.03 : 1);
    low += (rand() * 2 - 1 - low) * 0.12;
    data[i] = Math.max(0, Math.min(255, Math.round(128 + low * 127 * 4 * envelope)));
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + count, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write("data", 36);
  header.writeUInt32LE(count, 40);
  return Buffer.concat([header, data]);
}

function clueFileName(room) {
  return `${room.name.replace(/^The /, "").split(/[ ']/)[0]}.json`;
}

function buildClues(room, hue) {
  return room.puzzles.map((puzzle, index) => {
    const containerId = index + 1;
    const from = 60 - index * Math.floor(60 / room.puzzles.length);
    const to = Math.max(0, from - Math.floor(60 / room.puzzles.length));
    const clues = puzzle.hints.map((text, n) => ({
      uniqueID: containerId * 100 + n + 1,
      container: containerId,
      value: n + 1,
      type: "text",
      text,
    }));
    const imageName = `hint-${containerId}.png`;
    clues.push({
      uniqueID: containerId * 100 + puzzle.hints.length + 1,
      container: containerId,
      value: puzzle.hints.length + 1,
      type: "image",
      path: imageName,
    });
    return {
      uniqueID: containerId,
      name: `${from} - ${to} ${puzzle.name}`,
      clues,
      solution: puzzle.solution,
      _image: imageName,
      _hue: hue,
      _puzzle: puzzle.name,
    };
  });
}


// A five second title card as the room's intro video: the SVG is rendered to a
// PNG with sharp, then ffmpeg fades it in and out over a silent audio track.
// Placeholder content like everything else here.
async function buildIntro(room, dir, hue) {
  const sharp = require("sharp");
  const png = path.join(os.tmpdir(), `demo-intro-${room.id}.png`);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360">` +
    `<rect width="640" height="360" fill="hsl(${hue},45%,18%)"/>` +
    `<rect x="14" y="14" width="612" height="332" fill="none" stroke="hsl(${hue},60%,70%)" stroke-width="3"/>` +
    `<text x="320" y="170" text-anchor="middle" font-family="sans-serif" font-size="34" fill="#fff">${esc(room.name)}</text>` +
    `<text x="320" y="214" text-anchor="middle" font-family="sans-serif" font-size="18" fill="hsl(${hue},60%,82%)">Placeholder intro video (demo)</text>` +
    `</svg>`;
  await sharp(Buffer.from(svg)).png().toFile(png);

  const out = path.join(dir, "Intro.mp4");
  const run = spawnSync(
    "ffmpeg",
    [
      "-loglevel", "error", "-y",
      "-loop", "1", "-framerate", "15", "-t", "5", "-i", png,
      "-f", "lavfi", "-t", "5", "-i", "anullsrc=r=22050:cl=mono",
      "-vf", "fade=t=in:st=0:d=1,fade=t=out:st=4:d=1,format=yuv420p",
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "34",
      "-c:a", "aac", "-b:a", "16k", "-shortest", "-movflags", "+faststart",
      out,
    ],
    { encoding: "utf8" }
  );
  fs.rmSync(png, { force: true });
  if (run.status !== 0) throw new Error(`ffmpeg could not write ${out}: ${run.stderr || run.error}`);
}

async function buildRoom(room, roomIndex) {
  const dir = path.join(SEED_DIR, "rooms", room.id);
  const hue = [150, 205, 265][roomIndex % 3];
  const file = clueFileName(room);

  const containers = buildClues(room, hue);
  for (const container of containers) {
    fs.mkdirSync(dir, { recursive: true });
    // PNG, not SVG: the console's thumbnailer keeps the file name, so an SVG
    // hint gets a PNG thumbnail served as image/svg+xml and shows as broken.
    await require("sharp")(
      Buffer.from(placeholderSvg({ room: room.name, puzzle: container._puzzle, hue }))
    ).png().toFile(path.join(dir, container._image));
  }
  writeJson(
    path.join(dir, file),
    containers.map(({ _image, _hue, _puzzle, ...rest }) => rest)
  );

  writeJson(path.join(dir, "config.json"), {
    lastOpenedFile: file,
    video: "Intro.mp4",
    volume_music: 40,
    volume_sound: 70,
    volume_video: 60,
    music: "",
    wallpaper: "",
    sound: "",
    roomName: room.name,
    officialDurationSeconds: room.officialDurationSeconds,
    description: room.description,
    speaker_delay_ms: 0,
  });

  writeJson(path.join(dir, "cameras.json"), {
    schemaVersion: 1,
    enabled: true,
    cameras: room.cameras.map((camera, n) => ({
      id: camera.id,
      name: camera.name,
      enabled: true,
      source: "mediamtx",
      haEntityId: null,
      host: `demo-cam-${roomIndex + 1}-${n + 1}.invalid`,
      rtspPort: 554,
      httpPort: null,
      username: "demo",
      subStreamPath: "videoSub",
      mainStreamPath: "videoMain",
      transport: "tcp",
      rotation: 0,
    })),
  });

  writeJson(path.join(dir, "relay.json"), {
    schemaVersion: 1,
    enabled: true,
    board: { name: room.board.name, host: room.board.host, port: 8899, mac: null },
    channels: room.channels.map((channel) => ({
      id: channel.id,
      label: channel.label,
      channel: channel.channel,
      kind: channel.kind,
      restingState: "on",
      enabled: true,
      signedOff: channel.kind === "door",
    })),
  });

  writeJson(path.join(dir, "lights.json"), room.lights);
  writeJson(
    path.join(dir, "plugs.json"),
    room.plugs.map((plug) => ({ ...plug, onAtStop: false }))
  );

  // The storm light's Thunder sound.
  if (room.lights.some((light) => light.effect && light.effect.kind === "thunder")) {
    fs.writeFileSync(path.join(dir, "Thunder.wav"), thunderWav());
  }

  await buildIntro(room, dir, hue);

  return { containers, file };
}

function buildSessions(builtByRoom) {
  const rand = rng(2026);
  const reference = new Date(`${REFERENCE_DATE}T18:00:00.000Z`);
  const sessions = [];
  const hintEvents = [];

  for (let i = 0; i < TEAM_NAMES.length; i += 1) {
    const room = ROOMS[i % ROOMS.length];
    const built = builtByRoom.get(room.id);
    const staff = STAFF[i % STAFF.length];
    const daysAgo = Math.floor(((TEAM_NAMES.length - 1 - i) / (TEAM_NAMES.length - 1)) * 28);
    const start = new Date(reference.getTime() - daysAgo * 86400000 - Math.floor(rand() * 3) * 3600000);
    start.setUTCMinutes(Math.floor(rand() * 4) * 15, 0, 0);

    const official = room.officialDurationSeconds;
    const outcome = i === 4 ? "ABORTED" : i % 5 === 3 ? "FAILED" : "ESCAPED";
    const completion =
      outcome === "ESCAPED"
        ? Math.floor(official * (0.62 + rand() * 0.36))
        : outcome === "FAILED"
        ? official
        : Math.floor(official * 0.2);
    const hintCount = outcome === "ESCAPED" ? Math.floor(rand() * 5) : 2 + Math.floor(rand() * 3);
    const end = new Date(start.getTime() + (completion + 20) * 1000);
    const created = new Date(start.getTime() - 60000);

    const stamp = start.toISOString().slice(0, 10).replace(/-/g, "");
    const sameDay = sessions.filter((s) => s.sessionId.startsWith(`SG-${stamp}-`)).length;
    const sessionId = `SG-${stamp}-${String(sameDay + 1).padStart(4, "0")}`;

    sessions.push({
      sessionId,
      roomId: room.id,
      roomName: room.name,
      gameId: null,
      teamName: TEAM_NAMES[i],
      teamSize: 2 + Math.floor(rand() * 5),
      staffId: staff.staffId,
      staffName: staff.staffName,
      gameDate: start.toISOString().slice(0, 10),
      sessionCreatedAt: created.toISOString(),
      timerStartedAt: start.toISOString(),
      gameEndedAt: end.toISOString(),
      result: outcome,
      completionSeconds: completion,
      overtimeSeconds: 0,
      officialDurationSeconds: official,
      pauseSeconds: Math.floor(rand() * 40),
      displayAdjustmentSeconds: 0,
      hintCount,
      aborted: outcome === "ABORTED",
      abortReason: outcome === "ABORTED" ? "Team left early (sample data)" : null,
      leaderboardEligible: outcome !== "ABORTED",
      notes: "",
    });

    for (let n = 0; n < hintCount; n += 1) {
      const container = built.containers[Math.min(built.containers.length - 1, n + (i % 2))];
      const text = container.clues[0].path;
      hintEvents.push({
        sessionId,
        sequenceNumber: n + 1,
        roomId: room.id,
        clueId: container.clues[0].uniqueID,
        containerId: container.uniqueID,
        containerName: container.name,
        clueLabel: `Hint ${n + 1}`,
        clueText: text,
        hintType: "PRESET",
        sentAt: new Date(start.getTime() + Math.floor(((n + 1) / (hintCount + 1)) * completion) * 1000).toISOString(),
        elapsedSeconds: Math.floor(((n + 1) / (hintCount + 1)) * completion),
        staffId: staff.staffId,
        staffName: staff.staffName,
      });
    }
  }

  sessions.sort((a, b) => a.sessionCreatedAt.localeCompare(b.sessionCreatedAt));
  return { sessions, hintEvents };
}

async function main() {
  fs.rmSync(SEED_DIR, { recursive: true, force: true });
  fs.mkdirSync(SEED_DIR, { recursive: true });

  const builtByRoom = new Map();
  for (const [index, room] of ROOMS.entries()) {
    builtByRoom.set(room.id, await buildRoom(room, index));
  }

  const { sessions, hintEvents } = buildSessions(builtByRoom);
  writeJson(path.join(SEED_DIR, "sessions.json"), { schemaVersion: 1, sessions });
  writeJson(path.join(SEED_DIR, "hint-events.json"), { schemaVersion: 1, hintEvents });
  writeJson(path.join(SEED_DIR, "staff.json"), { schemaVersion: 1, staff: STAFF });
  writeJson(path.join(SEED_DIR, "manifest.json"), {
    note: "Generated by demo/buildSeed.js. All content is invented.",
    referenceDate: REFERENCE_DATE,
    rooms: ROOMS.map((room) => room.id),
  });

  console.log(`Wrote ${SEED_DIR}: ${ROOMS.length} rooms, ${sessions.length} sessions, ${hintEvents.length} hint events.`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}

module.exports = { main, REFERENCE_DATE, SEED_DIR, clueFileName };
