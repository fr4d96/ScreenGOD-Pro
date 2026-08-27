const fs = require("fs");
const path = require("path");
const sharp = require("sharp");
const roomRegistry = require("./server/roomRegistry.js");

const THUMB_WIDTH = 90; // or whatever fits your UI

// PLAN.md Phase 2: thumbnails are per-room, since rooms are fully isolated -
// two rooms may hold different images that happen to share a file name. The
// folder is resolved (and created) lazily per call rather than once at module
// load, because the room a thumbnail belongs to is only known at call time.
function thumbnailFolderFor(room) {
  const target = room || roomRegistry.getActiveRoom();
  const folder = target.thumbnailFolder;

  if (!fs.existsSync(folder)) {
    fs.mkdirSync(folder, { recursive: true });
  }

  return folder;
}

/**
 * Returns path to a thumbnail (creates one if not present)
 * @param {string} originalImagePath - Absolute path to original image
 * @param {import("./server/room.js").Room} [room] - Room the image belongs to;
 *   defaults to the active room.
 * @returns {Promise<string>} - Absolute path to thumbnail image
 */
async function getOrCreateThumbnail(originalImagePath, room) {
  // Strip file:// if present
  if (originalImagePath.startsWith("file://")) {
    originalImagePath = originalImagePath.replace("file://", "");
  }

  const fileName = path.basename(originalImagePath);
  const thumbPath = path.join(thumbnailFolderFor(room), fileName);

  if (fs.existsSync(thumbPath)) {
    return thumbPath;
  }

  try {
    await sharp(originalImagePath)
      .resize({ width: THUMB_WIDTH })
      .toFile(thumbPath);

    return thumbPath;
  } catch (err) {
    console.error("Failed to create thumbnail:", err);
    return originalImagePath; // fallback to original if thumbnail fails
  }
}

module.exports = { getOrCreateThumbnail };
