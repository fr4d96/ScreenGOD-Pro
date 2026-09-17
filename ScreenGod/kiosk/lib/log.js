// The kiosk's own log file.
//
// A kiosk runs on a PC nobody is watching, so when something goes wrong in the
// middle of a game - the players' screen stopping, say - the only witness is
// this file. It records what the kiosk itself did (windows opened, moved,
// closed; monitors appearing and disappearing) and what the players' screen
// reported (the video starting and pausing), each with a time.
//
// Small and self-limiting: at 1 MB the file is moved to kiosk.log.1 and a new
// one begins, so a year of mornings cannot fill a disk.

"use strict";

const fs = require("fs");
const path = require("path");

const MAX_BYTES = 1024 * 1024;

function createLog(file) {
  function write(line) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      try {
        if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, `${file}.1`);
      } catch {
        /* no file yet */
      }
      fs.appendFileSync(file, line);
    } catch {
      // A log that cannot be written must never take the kiosk down with it.
    }
  }

  return function log(message, details) {
    const time = new Date().toISOString();
    const extra = details === undefined ? "" : ` ${safeJson(details)}`;
    const line = `${time} ${message}${extra}\n`;
    process.stdout.write(line);
    write(line);
  };
}

function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

module.exports = { createLog };
