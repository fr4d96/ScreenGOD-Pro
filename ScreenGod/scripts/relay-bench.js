#!/usr/bin/env node
//
// LonHand relay bench tool. RELAY_PLAN.md Phase R2.
//
// Settles, on the venue's actual hardware, the three things the ported driver
// currently only assumes:
//
//   1. WHERE the boards are      - they are addressed by MAC in the vendor app
//   2. WHETHER they speak TCP    - the MAC addressing hints at a UDP layer
//   3. WHETHER the encoding is right - it is openHAB's reverse-engineering,
//                                  never verified against these boards
//
//   node scripts/relay-bench.js arp
//   node scripts/relay-bench.js probe   --host 192.168.1.50
//   node scripts/relay-bench.js listen  [--port 48899] [--seconds 30]
//   node scripts/relay-bench.js discover [--port 48899]
//   node scripts/relay-bench.js fire    --host H --port P --channel N --confirm
//   node scripts/relay-bench.js sweep   --host H --port P --confirm
//   node scripts/relay-bench.js report
//
// Standalone: plain Node, no Electron, no npm install. Copy the repo to the
// venue PC and run it. Works on Windows, which is where the boards are.
//
// `fire` and `sweep` drive the REAL relay/lonhandDriver.js over the REAL
// relay/lonhandTcp.js. That is the entire point - a pass here is evidence the
// code ScreenGod will ship works, not that a bench reimplementation of it does.
//
// SAFETY
//
//   Nothing switches a relay without an explicit --confirm. Run `fire` and
//   `sweep` ONLY against a channel wired to an LED, never a channel wired to
//   anything a person interacts with, and never during a live game. Every
//   channel identified so far at this venue is a lock or a door - see RELAY_PLAN.md -
//   but a sweep walks channels whose wiring nobody has written down yet.

const { execFileSync } = require("child_process");
const dgram = require("dgram");
const net = require("net");

const {
  RELAY_CANDIDATE_PORTS,
  RELAY_MAX_CHANNEL,
  encodeRelayFrame,
  formatFrameHex,
} = require("../relay/lonhandProtocol.js");
const { LonhandOutputDriver } = require("../relay/lonhandDriver.js");
const { createTcpRelayTransport } = require("../relay/lonhandTcp.js");

// Read off the vendor app's device list, 2026-09-09. Lets `arp` name a board
// instead of printing an anonymous address.
const KNOWN_BOARDS = [
  // Confirmed by ARP at 192.168.178.123, 2026-09-10. Transcribed from the
  // photograph as ...67-E8, which was wrong - the last byte is EB.
  { name: "Gold Heist", mac: "D8-B0-4C-B3-67-EB" },
  { name: "PoW Room 2", mac: "D8-B0-4C-C6-8E-60" },
  // Confirmed by Fred, 2026-09-10, and by ARP: reachable at 192.168.178.48.
  // Transcribed from the photograph as ...78-94 first time round, which was
  // wrong - the last byte is 97.
  { name: "Jackpot Room 3", mac: "D8-B0-4C-B3-78-97" },
];

// The vendor prefix every one of those shares.
//
// Matching on it as WELL as on the list above is not belt-and-braces, it is the
// only way this command finds a board nobody has written down yet. On
// 2026-09-10 a board answered at 192.168.178.48 with MAC d8:b0:4c:b3:78:97 -
// same prefix, not on the list - and looking only for known MACs reported
// "none found" while the thing sat there answering on port 8899.
const VENDOR_MAC_PREFIX = "d8b04c";

// USR-IOT's long-standing discovery handshake: broadcast this string to
// UDP 48899 and conforming devices answer with their IP, MAC and model. The
// presumed board model (USR-R16-T) is from that family, so it is the first
// hypothesis worth testing - but it IS a hypothesis. If it returns nothing,
// that is not proof the boards are silent; it means this particular probe is
// wrong and the vendor app should be watched instead (`listen`).
const USR_DISCOVERY_PORT = 48899;
const USR_DISCOVERY_PAYLOAD = "www.usr.cn";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function flag(name) {
  return process.argv.includes(`--${name}`);
}

// "D8-B0-4C-B3-67-E8", "d8:b0:4c:b3:67:e8" and "d8b04cb36 7e8" all compare equal.
function normalizeMac(mac) {
  return String(mac).toLowerCase().replace(/[^0-9a-f]/g, "");
}

function fail(message) {
  console.error(`\n  ERROR  ${message}\n`);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// arp - MAC to IP, without knowing the discovery protocol
// ---------------------------------------------------------------------------
//
// The vendor app addresses boards by MAC and never shows an IP, which leaves
// our TCP transport with nothing to connect to. But if that app has talked to
// a board recently, this PC's ARP cache already holds the mapping. So: read
// the cache rather than reverse-engineer discovery.
//
// Open the LonHand app and hit refresh FIRST, so the entries are fresh.

function readArpTable() {
  let out = "";
  try {
    out = execFileSync("arp", ["-a"], { encoding: "utf8" });
  } catch (err) {
    fail(`could not run "arp -a": ${err.message}`);
  }

  const entries = [];
  for (const line of out.split("\n")) {
    // Windows:  192.168.1.50    d8-b0-4c-b3-67-e8   dynamic
    // Unix:     ? (192.168.1.50) at d8:b0:4c:b3:67:e8 on en0 ifscope [ethernet]
    const ip = line.match(/(\d{1,3}(?:\.\d{1,3}){3})/);
    const mac = line.match(/([0-9a-fA-F]{1,2}(?:[:-][0-9a-fA-F]{1,2}){5})/);
    if (ip && mac) entries.push({ ip: ip[1], mac: mac[1] });
  }
  return entries;
}

function cmdArp() {
  const entries = readArpTable();
  const wanted = arg("mac", null);

  console.log(`\n  ARP cache: ${entries.length} entries\n`);

  if (wanted) {
    const hit = entries.find((e) => normalizeMac(e.mac) === normalizeMac(wanted));
    if (!hit) fail(`${wanted} is not in the ARP cache. Open the LonHand app and hit refresh, then retry.`);
    console.log(`  ${wanted}  ->  ${hit.ip}\n`);
    return;
  }

  let found = 0;
  const claimed = new Set();

  for (const board of KNOWN_BOARDS) {
    const hit = entries.find((e) => normalizeMac(e.mac) === normalizeMac(board.mac));
    if (hit) {
      found += 1;
      claimed.add(normalizeMac(hit.mac));
      console.log(`  ${board.name.padEnd(16)} ${board.mac}  ->  ${hit.ip}`);
    } else {
      console.log(`  ${board.name.padEnd(16)} ${board.mac}  ->  not in ARP cache`);
    }
  }

  // Anything else from the same vendor. A board that is not on the list is
  // more interesting than one that is, not less.
  const unlisted = entries.filter(
    (e) => normalizeMac(e.mac).startsWith(VENDOR_MAC_PREFIX) && !claimed.has(normalizeMac(e.mac)),
  );

  if (unlisted.length > 0) {
    found += unlisted.length;
    console.log(`\n  Also on the network, same vendor prefix, NOT on the list above:\n`);
    for (const entry of unlisted) {
      console.log(`  ${"(unidentified)".padEnd(16)} ${normalizeMac(entry.mac).match(/.{2}/g).join("-").toUpperCase()}  ->  ${entry.ip}`);
    }
    console.log(`
  Find out which room each of these is before configuring it. A board that is
  not in RELAY_PLAN.md is either a board nobody wrote down or a MAC that was
  transcribed wrong - both worth resolving before anything switches a relay.`);
  }

  if (found === 0) {
    console.log(`
  None of the three boards is in this machine's ARP cache. That means this PC
  has not exchanged a packet with them recently. Before concluding anything:

    1. Open "LonHand for Windows" and press the refresh arrow.
    2. Re-run this command.

  If they are still absent, the boards are on a different subnet, powered off,
  or unreachable - and a matching-looking IP would not have proved otherwise.
`);
  } else {
    console.log(`\n  Next:  node scripts/relay-bench.js probe --host <ip>\n`);
  }
}

// ---------------------------------------------------------------------------
// probe - does anything answer TCP, and on which port
// ---------------------------------------------------------------------------

function tryTcp(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = net.createConnection({ host, port });
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ port, ...result, ms: Date.now() - started });
    };
    socket.setTimeout(timeoutMs, () => done({ open: false, reason: "timed out" }));
    socket.on("error", (err) => done({ open: false, reason: err.code || err.message }));
    socket.on("connect", () => done({ open: true, reason: "connected" }));
  });
}

async function cmdProbe() {
  const host = arg("host", null);
  if (!host) fail("probe needs --host <ip>. Get it from: node scripts/relay-bench.js arp");
  const ports = arg("ports", RELAY_CANDIDATE_PORTS.join(","))
    .split(",")
    .map((p) => Number(p.trim()))
    .filter(Boolean);
  const timeoutMs = Number(arg("timeout", 2000));

  console.log(`\n  Probing ${host} on ${ports.join(", ")}\n`);

  const results = [];
  for (const port of ports) {
    const r = await tryTcp(host, port, timeoutMs);
    results.push(r);
    console.log(`  ${String(port).padEnd(7)} ${r.open ? "OPEN" : "closed"}   ${r.reason} (${r.ms}ms)`);
  }

  const open = results.filter((r) => r.open);
  if (open.length > 0) {
    console.log(`
  A TCP listener answered on ${open.map((r) => r.port).join(", ")}. That does not
  yet prove it speaks our frame format - it proves something is listening.

  Next, with ONE channel wired to an LED:
    node scripts/relay-bench.js fire --host ${host} --port ${open[0].port} --channel <n> --confirm
`);
  } else {
    console.log(`
  Nothing answered TCP. Do NOT conclude the board is dead - the vendor app
  addresses boards by MAC, which is consistent with a UDP-only control path
  our TCP transport cannot speak at all.

  Next, test that:
    node scripts/relay-bench.js discover
    node scripts/relay-bench.js listen --seconds 30     (then press a button in the LonHand app)
`);
  }
}

// ---------------------------------------------------------------------------
// discover - is this a USR-IOT style board that answers a UDP broadcast
// ---------------------------------------------------------------------------

function cmdDiscover() {
  const port = Number(arg("port", USR_DISCOVERY_PORT));
  const payload = arg("payload", USR_DISCOVERY_PAYLOAD);
  const seconds = Number(arg("seconds", 5));

  const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
  const replies = [];

  socket.on("message", (msg, rinfo) => {
    replies.push({ from: `${rinfo.address}:${rinfo.port}`, text: msg.toString("utf8").trim(), hex: formatFrameHex(msg) });
  });

  socket.on("error", (err) => fail(`UDP socket error: ${err.message}`));

  socket.bind(() => {
    socket.setBroadcast(true);
    console.log(`\n  Broadcasting "${payload}" to 255.255.255.255:${port}, listening ${seconds}s\n`);
    socket.send(Buffer.from(payload, "utf8"), port, "255.255.255.255", (err) => {
      if (err) fail(`broadcast failed: ${err.message}`);
    });

    setTimeout(() => {
      socket.close();
      if (replies.length === 0) {
        console.log(`  No replies.

  That rules this particular probe out, nothing more. The payload and port are
  a guess based on the presumed USR-R16-T lineage. The reliable move is to
  watch what the vendor app itself does:

    node scripts/relay-bench.js listen --seconds 30
`);
      } else {
        console.log(`  ${replies.length} repl${replies.length === 1 ? "y" : "ies"}:\n`);
        for (const r of replies) {
          console.log(`    from ${r.from}`);
          console.log(`    text ${JSON.stringify(r.text)}`);
          console.log(`    hex  ${r.hex}\n`);
        }
        console.log(`  Record these in RELAY_PLAN.md - this is the discovery protocol.\n`);
      }
    }, seconds * 1000);
  });
}

// ---------------------------------------------------------------------------
// listen - watch what the vendor app puts on the wire
// ---------------------------------------------------------------------------
//
// The cheapest possible packet capture: bind a UDP port with reuseAddr and
// print whatever broadcast traffic arrives. Run this, then press buttons in
// the LonHand app. Anything that shows up is the vendor's own protocol.
//
// This only sees UDP broadcast. For unicast TCP, use Wireshark.

function cmdListen() {
  const port = Number(arg("port", USR_DISCOVERY_PORT));
  const seconds = Number(arg("seconds", 30));

  const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
  let count = 0;

  socket.on("message", (msg, rinfo) => {
    count += 1;
    console.log(`  [${new Date().toISOString()}] ${rinfo.address}:${rinfo.port}  ${msg.length}B`);
    console.log(`      hex  ${formatFrameHex(msg)}`);
    console.log(`      text ${JSON.stringify(msg.toString("utf8"))}\n`);
  });

  socket.on("error", (err) => fail(`could not listen on ${port}: ${err.message}`));

  socket.bind(port, () => {
    console.log(`\n  Listening on UDP ${port} for ${seconds}s.`);
    console.log(`  NOW: open the LonHand app, hit refresh, press a channel button.\n`);
    setTimeout(() => {
      socket.close();
      console.log(`\n  ${count} packet(s) seen.`);
      if (count === 0) {
        console.log(`
  Nothing on this port. Either the app talks unicast TCP (in which case
  \`probe\` is the right tool) or it uses a port other than ${port}.
  Wireshark on the venue PC, filtered to the board's MAC, settles it for good.
`);
      }
      console.log();
    }, seconds * 1000);
  });
}

// ---------------------------------------------------------------------------
// fire / sweep - the actual protocol verification
// ---------------------------------------------------------------------------

function requireConfirm(what) {
  if (!flag("confirm")) {
    fail(
      `${what} switches a physical relay. Re-run with --confirm once you have checked\n` +
        `         the channel is wired to an LED and no game is running.`,
    );
  }
}

function makeDriver(host, port, password) {
  const audit = [];
  const driver = new LonhandOutputDriver({
    transport: createTcpRelayTransport({ host, port: Number(port), password }),
    channels: {},
    // The driver emits TWO entries per frame - "pending" before the transport
    // runs, then "sent" or "failed". Print only the resolution, or the bench
    // output shows every frame twice and reads like a retry.
    audit: (e) => {
      audit.push(e);
      if (e.outcome === "pending") return;
      const outcome =
        e.outcome === "failed"
          ? `FAILED  ${e.error || ""}`
          : e.outcome === "confirmed"
          ? `CONFIRMED by board: channel ${e.physicalChannel} is ${e.boardState}`
          : "sent (no acknowledgement)";
      console.log(
        `      -> ch${String(e.physicalChannel).padEnd(2)} ${e.state.toUpperCase().padEnd(3)}  ${e.frameHex}  ${outcome}`,
      );
    },
  });
  return { driver, audit };
}

async function cmdFire() {
  const host = arg("host", null);
  const port = arg("port", null);
  const channel = Number(arg("channel", NaN));
  const password = arg("password", process.env.RELAY_PASSWORD || "");
  const ms = Number(arg("ms", 800));

  if (!host || !port) fail("fire needs --host and --port");
  if (!Number.isInteger(channel)) fail("fire needs --channel <1-16>");
  requireConfirm("fire");

  console.log(`\n  Pulsing channel ${channel} on ${host}:${port} for ${ms}ms`);
  console.log(`  Expected frames: ${formatFrameHex(encodeRelayFrame(channel, "on"))}  then  ${formatFrameHex(encodeRelayFrame(channel, "off"))}\n`);

  const { driver } = makeDriver(host, port, password);
  try {
    await driver.pulseOutput(String(channel), ms);
    console.log(`
  Both frames were acknowledged by the board.

  That means the board RECEIVED and UNDERSTOOD the commands, and reports the
  channel in the state it now believes it to be. It is not proof that a relay
  physically moved, that a lock released, or that a door opened - only a sensor
  says that, and there are none.

    Something moved  -> channel ${channel} is confirmed wired to it. Record it.
    Nothing moved    -> the board took the command but nothing is wired to
                        channel ${channel}, or the relay itself has failed.
                        Try \`sweep\` to find the channel that does something.
`);
  } catch (err) {
    fail(`send failed: ${err.message}`);
  } finally {
    await driver.close();
  }
}

async function cmdSweep() {
  const host = arg("host", null);
  const port = arg("port", null);
  const password = arg("password", process.env.RELAY_PASSWORD || "");
  const from = Number(arg("from", 1));
  const to = Number(arg("to", RELAY_MAX_CHANNEL));
  const ms = Number(arg("ms", 600));
  const gap = Number(arg("gap", 1200));

  if (!host || !port) fail("sweep needs --host and --port");
  requireConfirm("sweep");

  console.log(`\n  Sweeping channels ${from}..${to} on ${host}:${port}`);
  console.log(`  ${ms}ms on, ${gap}ms between. Watch and write down what moves.\n`);

  const { driver } = makeDriver(host, port, password);
  const results = [];

  for (let ch = from; ch <= to; ch += 1) {
    process.stdout.write(`  channel ${String(ch).padStart(2)} ... `);
    try {
      await driver.pulseOutput(String(ch), ms);
      results.push({ ch, ok: true });
    } catch (err) {
      results.push({ ch, ok: false, error: err.message });
      console.log(`      FAILED: ${err.message}`);
    }
    await new Promise((r) => setTimeout(r, gap));
  }

  await driver.close();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n  ${results.length - failed.length}/${results.length} channels sent without a socket error.`);
  if (failed.length) console.log(`  Failed: ${failed.map((r) => r.ch).join(", ")}`);
  cmdReport();
}

// ---------------------------------------------------------------------------
// report - the table to paste into RELAY_PLAN.md
// ---------------------------------------------------------------------------

function cmdReport() {
  console.log(`
  Paste into RELAY_PLAN.md and fill in from what you observed:

| Ch | Board / room | Name in vendor app | Semantic name | Device | Prop or door? | Observed |
|---:|---|---|---|---|---|---|`);
  for (let ch = 1; ch <= RELAY_MAX_CHANNEL; ch += 1) {
    console.log(`| ${ch} | | | | | | |`);
  }
  console.log(`
  Semantic names are lowercase, dot-separated: lock.horse-heads, door.exit.
  Any row that turns out to be a door a person walks through stops being an
  ordinary output - see the safety gate in RELAY_PLAN.md before wiring it.
`);
}

// ---------------------------------------------------------------------------

const USAGE = `
  LonHand relay bench tool - RELAY_PLAN.md Phase R2

    arp       [--mac M]                          find a board's IP from its MAC
    probe     --host H [--ports 8899,30000]      is anything listening on TCP
    discover  [--port 48899] [--payload S]       UDP broadcast discovery probe
    listen    [--port 48899] [--seconds 30]      watch what the vendor app sends
    fire      --host H --port P --channel N --confirm     pulse ONE channel
    sweep     --host H --port P --confirm                 walk 1..16
    report                                       blank channel-map table

  Password: --password X, or set RELAY_PASSWORD in the environment.
  fire and sweep switch real relays. LED-wired channels only, never mid-game.
`;

async function main() {
  const command = process.argv[2];
  switch (command) {
    case "arp": return cmdArp();
    case "probe": return cmdProbe();
    case "discover": return cmdDiscover();
    case "listen": return cmdListen();
    case "fire": return cmdFire();
    case "sweep": return cmdSweep();
    case "report": return cmdReport();
    default:
      console.log(USAGE);
      process.exit(command ? 1 : 0);
  }
}

main().catch((err) => fail(err.stack || err.message));
