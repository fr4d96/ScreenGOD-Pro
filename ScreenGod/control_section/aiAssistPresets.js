// The canned questions shown as chips inside the AI Assist drawer.
//
// This is a plain object literal on purpose, not a config file loaded from
// disk: a Game Master or the person setting up a new room should be able to
// open this file, add a line, and see the change on next reload, without
// learning a build step or a schema. Room ids are the key, because the
// questions a Game Master reaches for genuinely differ per room (a Gold Heist
// GM cares about the vault combination sheet; a room with no physical clue
// sheet at all does not need that chip cluttering its drawer).
//
// To find a room's real id, open its console and look at the `?room=`
// parameter in the address bar - that is the exact string to use as a key
// here, not the room's display name. Room ids in this app look like
// "jp-jackpot-in-the-miner-s-cottage": a slugified form of the venue's own
// room name, not something short or hand-picked.
(function () {
  window.aiAssistPresets = {
    // Worked example: a Gold Heist room. Replace this key with that room's
    // real `?room=` id once one exists - this entry is here to show the
    // shape, not because "gh-gold-heist" is an id anything resolves to yet.
    "gh-gold-heist": ["Show clue sheet", "Camera feed not loading", "Audio not working"],

    // Shown for any room with no entry of its own above. Kept short and
    // generic on purpose: these have to make sense in every room in the
    // venue, from a one-room jackpot to a multi-team heist.
    default: ["What is the current game state?", "Camera feed not loading", "Audio not working", "How do I give a hint?"],
  };
})();
