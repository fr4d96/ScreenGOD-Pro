// Everything invented for the demo, in one place: three sample rooms, their
// puzzles and hints, their pretend cameras, relay boards and lights, the staff
// and the team names behind the sample leaderboard.
//
// NOTHING HERE COMES FROM data/. Names, clues, solutions, codes and addresses
// are made up. The ".invalid" hosts are a reserved top-level domain that can
// never resolve, and the demo's fakes never open a connection anyway.
//
// demo/buildSeed.js turns this into seed/demo/. demo/fakeHomeAssistant.js
// reads LIGHTS and PLUGS so the pretend Home Assistant has the same entities
// the sample rooms point at.

const ROOMS = [
  {
    id: "clockwork-conservatory",
    name: "The Clockwork Conservatory",
    description:
      "An eccentric inventor vanished from her glasshouse workshop, leaving a hundred ticking machines and one unfinished invention. Wind the clocks, tend the plants and find out what she built before the last bell rings.",
    officialDurationSeconds: 3600,
    accent: "#2e7d5b",
    cameras: [
      { id: "workshop", name: "Workshop" },
      { id: "greenhouse", name: "Greenhouse" },
      { id: "attic", name: "Attic" },
    ],
    board: { name: "Conservatory board", host: "demo-relay-1.invalid" },
    channels: [
      { id: "lock.brass-cabinet", label: "Brass cabinet", channel: 1, kind: "lock" },
      { id: "lock.seed-drawer", label: "Seed drawer", channel: 2, kind: "lock" },
      { id: "lock.pendulum-case", label: "Pendulum case", channel: 3, kind: "lock" },
      { id: "door.glasshouse", label: "Glasshouse door", channel: 4, kind: "door" },
      { id: "door.exit", label: "Exit door", channel: 5, kind: "door" },
    ],
    lights: [
      { entityId: "light.demo_conservatory_ceiling", label: "Ceiling" },
      { entityId: "light.demo_conservatory_lamp", label: "Brass lamp", effect: { name: "Candle", strikeSeconds: 2, pauseSeconds: 1 } },
      { entityId: "light.demo_conservatory_storm", label: "Storm light", effect: { kind: "thunder", name: "Thunder", sound: "Thunder.wav", leadMs: 400 } },
    ],
    plugs: [{ entityId: "switch.demo_conservatory_fog", label: "Mist machine" }],
    puzzles: [
      {
        name: "The stopped clock",
        hints: [
          "Look at the big clock above the workbench. One hand is missing.",
          "Three smaller clocks around the room each show a different time. They give the missing hand's position.",
          "Add the hours shown on the three small clocks together.",
        ],
        solution: "Brass cabinet. Code: 4172\nThe three small clocks show 4, 1 and 7; the sum of the hour hands on the fourth, 2, finishes the code.\nOpens the brass cabinet, which holds the watering can and a pressed flower.",
      },
      {
        name: "Thirsty plants",
        hints: [
          "The plants on the shelf look wilted. Something is missing from the watering can.",
          "Each plant has a numbered tag. The order of the tags matters.",
          "Water the plants in tag order, lowest to highest.",
        ],
        solution: "Watering order puzzle. Order: fern, orchid, cactus, ivy\nCorrect order drops the seed drawer key into the tray.",
      },
      {
        name: "Seed drawer",
        hints: [
          "The seed packets hide a pattern in their picture borders.",
          "Match each packet's border colour to a colour on the wall chart.",
          "The chart gives the digits, read left to right.",
        ],
        solution: "Seed drawer. Code: 3085 (4-digit lock)\nPacket borders match the wall chart: blue 3, red 0, green 8, yellow 5.",
      },
      {
        name: "Pendulum",
        hints: [
          "The pendulum case has no lock, only a glass front and a small dial.",
          "Set the dial to the number of times the pendulum swings in one chime.",
          "The chime sheet in the workbook says six chimes at the hour.",
        ],
        solution: "Pendulum dial. Set the dial to 6\nOpens the pendulum case and releases the glasshouse door.",
      },
      {
        name: "The last invention",
        hints: [
          "The unfinished machine needs all three of its parts.",
          "The parts are a cog, a spring and a lens, found in the earlier puzzles.",
          "Place the parts in the machine and turn the handle to escape.",
        ],
        solution: "Final machine. Cog, spring and lens go in the three slots; turn the handle.\nOpens the exit door.",
      },
    ],
  },
  {
    id: "lighthouse-keepers-secret",
    name: "The Lighthouse Keeper's Secret",
    description:
      "The old keeper never left his lamp room, and the lighthouse has been dark for thirty years. Tonight a storm is coming. Relight the lamp and learn what he was hiding before the tide closes the causeway.",
    officialDurationSeconds: 3600,
    accent: "#2f6f9f",
    cameras: [
      { id: "lamp-room", name: "Lamp room" },
      { id: "cellar", name: "Cellar" },
    ],
    board: { name: "Lighthouse board", host: "demo-relay-2.invalid" },
    channels: [
      { id: "lock.logbook-chest", label: "Logbook chest", channel: 1, kind: "lock" },
      { id: "lock.tide-clock", label: "Tide clock", channel: 2, kind: "lock" },
      { id: "door.cellar", label: "Cellar door", channel: 3, kind: "door" },
      { id: "door.exit", label: "Exit door", channel: 4, kind: "door" },
    ],
    lights: [
      { entityId: "light.demo_lighthouse_main", label: "Main light" },
      { entityId: "light.demo_lighthouse_beacon", label: "Beacon", effect: { name: "Pulse", strikeSeconds: 1.5, pauseSeconds: 1.5 } },
    ],
    plugs: [{ entityId: "switch.demo_lighthouse_wind", label: "Wind machine" }],
    puzzles: [
      {
        name: "The logbook",
        hints: [
          "The keeper's logbook is locked in the chest by the door.",
          "The chest lock takes a word, and the words on the wall are all ships.",
          "Only one ship on the wall appears in the logbook's last entry.",
        ],
        solution: "Logbook chest. Word: HERON\nThe last entry mentions the schooner Heron.",
      },
      {
        name: "Knots",
        hints: [
          "The ropes on the wall are tied in different knots.",
          "Count the loops in each knot.",
          "The loop counts, top to bottom, are the code for the tide clock.",
        ],
        solution: "Knot puzzle. Code: 2631\nLoops from top to bottom: 2, 6, 3, 1.",
      },
      {
        name: "Tide clock",
        hints: [
          "The tide clock only turns one way.",
          "Set it to high tide, shown on the chart in the keeper's coat pocket.",
          "High tide is at 11, which unlocks the cellar door.",
        ],
        solution: "Tide clock. Set the pointer to 11\nOpens the cellar door.",
      },
      {
        name: "Cellar charts",
        hints: [
          "Four charts are pinned in the cellar, each with a coloured pin.",
          "Lay the charts over each other against the lamp.",
          "The pins line up to spell a word. Say it aloud to the cellar speaker.",
        ],
        solution: "Charts overlay. Word: BEACON\nThe speaker accepts the word and releases the lamp room hatch.",
      },
      {
        name: "Relight the lamp",
        hints: [
          "The great lamp needs its lens and its oil.",
          "The lens is in the cellar; the oil is in the logbook chest.",
          "Place both in the lamp and pull the lever to escape.",
        ],
        solution: "Final lamp. Lens and oil go in the lamp; pull the lever.\nOpens the exit door.",
      },
    ],
  },
  {
    id: "orbit-station-nine",
    name: "Orbit Station Nine",
    description:
      "A research station drifting past its orbit, a crew that stopped answering, and ninety minutes of air. Restore power, reach the escape pod and find out what the last transmission was trying to say.",
    officialDurationSeconds: 5400,
    accent: "#6a4fb3",
    cameras: [
      { id: "airlock", name: "Airlock" },
      { id: "lab", name: "Lab" },
      { id: "bridge", name: "Bridge" },
      { id: "pod-bay", name: "Pod bay" },
    ],
    board: { name: "Station board", host: "demo-relay-3.invalid" },
    channels: [
      { id: "lock.power-panel", label: "Power panel", channel: 1, kind: "lock" },
      { id: "lock.lab-locker", label: "Lab locker", channel: 2, kind: "lock" },
      { id: "lock.nav-console", label: "Navigation console", channel: 3, kind: "lock" },
      { id: "door.airlock", label: "Airlock door", channel: 4, kind: "door" },
      { id: "door.pod", label: "Pod bay door", channel: 5, kind: "door" },
    ],
    lights: [
      { entityId: "light.demo_station_main", label: "Main lights" },
      { entityId: "light.demo_station_alarm", label: "Alarm strip", effect: { name: "Strobe", strikeSeconds: 0.5, pauseSeconds: 0.5 } },
      { entityId: "light.demo_station_pod", label: "Pod bay" },
    ],
    plugs: [{ entityId: "switch.demo_station_steam", label: "Steam vent" }],
    puzzles: [
      {
        name: "Power panel",
        hints: [
          "The station is on emergency power. The panel by the airlock has four switches.",
          "The wall poster shows the correct start-up order as pictures.",
          "Flip the switches in the poster's order: sun, moon, star, planet.",
        ],
        solution: "Power panel. Order: switch 3, 1, 4, 2\nRestores main power and unlocks the lab locker.",
      },
      {
        name: "Lab locker",
        hints: [
          "The locker wants a 5-digit code.",
          "The sample jars each have a label with a number and a chemical symbol.",
          "Order the jars by atomic number, lowest first, and read their labels.",
        ],
        solution: "Lab locker. Code: 71284 (5-digit lock)\nThe jar labels in atomic-number order give 7, 1, 2, 8, 4.",
      },
      {
        name: "Star map",
        hints: [
          "The bridge screen shows a star map with one star missing.",
          "The locker holds a transparent sheet with dots on it.",
          "Hold the sheet to the screen; the dots mark the missing star's coordinates.",
        ],
        solution: "Star map. Coordinates: B7, D3\nEnter on the navigation console to unlock it.",
      },
      {
        name: "Last transmission",
        hints: [
          "The radio replays a broken message.",
          "Some words are repeated. They are the important ones.",
          "The repeated words, in order, are the airlock password.",
        ],
        solution: "Radio message. Password: DRIFT HOME NOW\nUnlocks the airlock door.",
      },
      {
        name: "Escape pod",
        hints: [
          "The pod bay door needs the navigation console and a launch key.",
          "The launch key is in the lab locker's lower shelf.",
          "Insert the key, enter the star map coordinates, and launch.",
        ],
        solution: "Escape pod. Insert key, enter B7 D3, press launch.\nOpens the pod bay door.",
      },
    ],
  },
];

// Home Assistant entities the pretend HA reports. Every light/plug the sample
// rooms reference must be here. All lights speak colour and brightness; the
// ones with a named effect list it, so the Effects page has something to play.
const EFFECTS_BY_LIGHT = {
  "light.demo_conservatory_lamp": ["Off", "Candle", "Flicker"],
  "light.demo_lighthouse_beacon": ["Off", "Pulse", "Flicker"],
  "light.demo_station_alarm": ["Off", "Strobe", "Flicker"],
};

function entityFor(entityId, label) {
  return { entityId, label };
}

const LIGHTS = ROOMS.flatMap((room) =>
  room.lights.map((light) => ({
    ...entityFor(light.entityId, light.label),
    effects: EFFECTS_BY_LIGHT[light.entityId] || ["Off", "Flicker"],
    roomId: room.id,
  }))
);

const PLUGS = ROOMS.flatMap((room) =>
  room.plugs.map((plug) => ({ ...entityFor(plug.entityId, plug.label), roomId: room.id }))
);

const STAFF = [
  { staffId: "S001", staffName: "Alex Demo", active: true },
  { staffId: "S002", staffName: "Sam Sample", active: true },
  { staffId: "S003", staffName: "Jo Placeholder", active: true },
];

const TEAM_NAMES = [
  "The Cog Squad",
  "Midnight Marmots",
  "Puzzle Pirates",
  "Brass Monkeys",
  "The Lateral Thinkers",
  "Tea and Mystery",
  "Escape Velocity",
  "Quiet Owls",
  "Locksmith Union",
  "The Red Herrings",
  "Paper Planes",
  "Seven Dwarfs Short",
  "Clue Crew",
  "Four Aces",
  "Night Shift",
];

module.exports = { ROOMS, LIGHTS, PLUGS, STAFF, TEAM_NAMES };
