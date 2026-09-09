# Relay (LonHand) integration plan

Bringing the LonHand relay boards into ScreenGod, so the game master stops
alt-tabbing to "LonHand for Windows V1.2.4" mid-game.

Structured like CAMERA_PLAN.md: phases, each one landable on its own.

## What the venue actually has

Corrected 2026-09-09 from a photograph of the live LonHand Windows app on the
venue PC. This supersedes the assumptions in the older Escape Quest repo's
`docs/relay-map.md`, which were written before anyone had seen the app.

### THREE boards, one per room - not one shared board

| Device name in app | MAC | State when photographed |
|---|---|---|
| Gold Heist | D8-B0-4C-B3-67-E8 | Disconnected |
| PoW Room 2 | D8-B0-4C-C6-8E-60 | Disconnected |
| Jackpot Room 3 | D8-B0-4C-B3-78-94 | Disconnected |

The old relay-map.md said "16 channels are shared across every room - one board
is a single point of failure for the whole venue". That is WRONG, and wrong in
the reassuring direction: a board failure takes out one room, not three. It
also settles the capacity question that document left open, and it means board
identity belongs in the ROOM's folder, which is exactly where ScreenGod already
puts per-room device config (see camera/cameraConfigStore.js).

All three read "Disconnected" in the photo, and the app header reads
"Unlogged". Unknown whether that is because the boards were off, the venue
network was not reachable from that PC at that moment, or the app must be
logged in before it connects. Settle on site - do not assume the boards are
dead.

### Channel names, read off the app's Output column

For the selected device (PoW Room 2, highlighted). Photograph shows six before
the list scrolls:

  Horse Heads, Card Readers, Piano Door, BOMB, Pedastal [sic], DARE

These are LABELS ONLY. The photo does NOT show channel numbers, and list order
in the vendor app is display order, which may have been reordered or renamed by
whoever set it up. **Do not infer that Horse Heads is channel 1.** The number
for each name has to be read out of the app's edit view or confirmed by firing
a channel on the bench.

"Piano Door" is a PROP - confirmed by Fred, 2026-09-09. A piano lid, not a door
a player walks through. It carries no egress or Building Code weight and is
driven like any other output.

That means every channel seen so far is a prop. No door channel has been
identified on any of the three boards yet. If one turns up later, it stops
being an ordinary output and the safety gate at the bottom of this file applies
to it.

Each output row in the vendor app carries a clock icon and a padlock icon
alongside its power button, so the board (or at least the app) supports timed /
momentary firing per channel. That matches `pulseOutput` in the ported driver.

### The protocol assumption is shakier than the driver admits

The ported driver assumes: TCP to a known host:port, plaintext password, then
8-byte frames. That came from the openHAB community's USR-R16-T
reverse-engineering, not from vendor documentation, and nobody has yet watched
it work against these boards.

The photograph raises a specific doubt. The vendor app addresses boards by
**MAC address**, not by IP. That strongly implies a UDP discovery or control
layer that our TCP-only transport knows nothing about. Two possibilities:

  1. The app broadcasts to discover each board's IP, then talks TCP. Our
     transport works once it is told the IP.
  2. The app does everything over UDP. Our transport does not work at all.

This is cheap to settle and expensive to guess wrong about: run Wireshark on
the venue PC, press one button in the LonHand app, read the capture. Until that
happens the TCP transport is a hypothesis. The driver is built against a
swappable transport seam precisely so that finding out it is UDP costs one new
file and no changes to game logic.

MAC prefix D8-B0-4C is worth an IEEE OUI lookup on site; it may name the actual
board vendor and lead to real documentation.

### If the frames are sent but the LED does not blink

Verified 2026-09-09 against a fake board on loopback: the bench tool and the
TCP transport put exactly the right bytes on the wire -

    connection 1:  68 75 6e 74 65 72 32 0d 0a        "hunter2\r\n"
                   55 aa 00 03 00 02 03 08           ch3 ON
    connection 2:  68 75 6e 74 65 72 32 0d 0a 55 aa 00 03 00 01 03 07

Note connection 2: the handshake and the frame arrived COALESCED into a single
17-byte TCP segment, because the transport writes both back-to-back without
waiting for anything in between. Connection 1 happened to deliver them as two
segments. Which one you get is down to timing, not intent.

That is fine if the board reads a byte stream. It is NOT fine if the firmware
expects to read the password, process it, and then read a command - some
serial-to-ethernet firmware does exactly that. So if the bench test reaches the
board cleanly and the LED still does not blink, this is the first suspect, not
the checksum. The fix is a short delay or a drain between the two writes in
relay/lonhandTcp.js.

The second thing to notice is that a single pulse opens TWO connections, one
per frame. That is the intended "hit and run" pattern, but it does mean the
board sees a connect/disconnect for every single relay command.

## Phases

- **R1 - Port the driver.** Protocol, driver and TCP transport as CommonJS in
  `relay/`, with tests under `node --test`. Drives nothing; wired to nothing.
- **R2 - Bench + capture tool.** A standalone script that runs on the venue PC:
  probes the candidate ports, and verifies the frame encoding against one
  channel wired to an LED. Fills in the channel table above.
- **R3 - Config store.** Per-room `relay.json` (board identity + channel map)
  in the room folder; board password encrypted via safeStorage under userData.
  Mirrors camera/cameraConfigStore.js exactly, for the same reasons.
- **R4 - IPC + web parity.** `ipc/relayHandlers.js` exporting plain functions
  that take the service, so server/localServer.js reuses them, as the camera
  and clue handlers already do.
- **R5 - GM control UI.** Buttons in the control section.
- **R6 - Doors.** Only after R2 is signed off, and only for channels that a
  human does not pass through.

## Safety gate

Carried over from the Escape Quest repo, unchanged in force:

  * A sent frame is NEVER evidence a door moved. The protocol is write-only.
    The UI may say UNLOCK SENT and may not say OPEN until a sensor exists.
  * Maglocks fail open. Loss of power equals unlocked.
  * Software is never the only way out.

Prop channels - lights, magnets, a bomb prop, a pedestal - carry none of this
weight. They are the sensible place for this integration to start, and they are
most of the list above.
