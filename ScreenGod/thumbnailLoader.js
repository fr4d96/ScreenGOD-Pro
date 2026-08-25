const fs = require("fs");
const path = require("path");
const sharp = require("sharp");
const { getDataFolderPath } = require("./path");

const THUMB_WIDTH = 90; // or whatever fits your UI
const THUMBNAIL_FOLDER = path.join(getDataFolderPath(), "thumbnails");

if (!fs.existsSync(THUMBNAIL_FOLDER)) {
  fs.mkdirSync(THUMBNAIL_FOLDER, { recursive: true });
}

/**
 * Returns path to a thumbnail (creates one if not present)
 * @param {string} originalImagePath - Absolute path to original image
 * @returns {Promise<string>} - Absolute path to thumbnail image
 */
async function getOrCreateThumbnail(originalImagePath) {
  // Strip file:// if present
  if (originalImagePath.startsWith("file://")) {
    originalImagePath = originalImagePath.replace("file://", "");
  }

  const fileName = path.basename(originalImagePath);
  const thumbPath = path.join(THUMBNAIL_FOLDER, fileName);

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
