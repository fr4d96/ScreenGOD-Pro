const fs = require("fs");
const path = require("path");
const { getDataFolderPath } = require("./path.js"); // Now uses shared module

//Path pointing to data folder next to exe file
const dataFolderPath = getDataFolderPath();
// Path pointing to config file
const configFilePath = path.join(dataFolderPath, "config.json");

function loadConfig() {
  try {
    if (fs.existsSync(configFilePath)) {
      return JSON.parse(fs.readFileSync(configFilePath, "utf-8"));
    }
  } catch (err) {
    console.error("Error parsing config file:", err);
  }
  return {};
}

function saveConfig(config) {
  fs.writeFileSync(configFilePath, JSON.stringify(config, null, 2));
}

function updateConfig(type, relativePath) {
  const config = loadConfig();
  config[type] = relativePath;
  saveConfig(config);
}

// Convert stored relative path to absolute path for fs operations
function getAbsolutePath(relativeOrAbsolutePath) {
  if (!relativeOrAbsolutePath) return null;
  // If it's already absolute, return as is
  if (path.isAbsolute(relativeOrAbsolutePath)) return relativeOrAbsolutePath;

  // Otherwise, resolve relative to process.cwd()
  return path.join(dataFolderPath, relativeOrAbsolutePath);
}

// Load last opened file path from config (returns relative path or null)
function loadLastOpenedFile() {
  try {
    if (!fs.existsSync(configFilePath)) return null;

    const config = loadConfig(); // Use the shared config loader
    const relativePath = config.lastOpenedFile;

    if (!relativePath) return null;

    const absolutePath = getAbsolutePath(relativePath); // resolves from dataFolderPath

    if (fs.existsSync(absolutePath)) {
      return relativePath; // Keep returning it as a relative path
    } else {
      console.warn("Saved clue file does not exist:", absolutePath);
    }

    return null;
  } catch (err) {
    console.error("Error loading last opened file:", err);
    return null;
  }
}

// Read clues from file, using absolute path internally
function readClues() {
  try {
    const config = loadConfig();
    const relativePath = config.lastOpenedFile;
    if (!relativePath) {
      console.warn("No clue file loaded.");
      return [];
    }

    const absolutePath = getAbsolutePath(relativePath);

    if (!fs.existsSync(absolutePath)) {
      console.warn("Clue file path does not exist:", absolutePath);
      return [];
    }

    const data = fs.readFileSync(absolutePath, "utf-8");
    return data.trim() === "" ? [] : JSON.parse(data);
  } catch (err) {
    console.error("Error reading or parsing clues file:", err);
    return [];
  }
}

// Save clues to file, using absolute path internally
function saveClues(clues) {
  try {
    const config = loadConfig();
    const relativePath = config.lastOpenedFile;

    if (!relativePath) {
      console.error("No clue file loaded. Cannot save clues.");
      return;
    }

    const absolutePath = getAbsolutePath(relativePath);
    fs.writeFileSync(absolutePath, JSON.stringify(clues, null, 2));
    console.log("All clues saved successfully.");
  } catch (err) {
    console.error("Error saving clues to file:", err);
  }
}

// Save times on a text file
function saveDateTimes(startTime, endTime, time) {
  // Check if there is a history.txt file in data foler
  // If not create one
  // Append the values as a new line at the top of the file in this format
  // Start: 2025-11-28 22:15:03 | End: 2025-11-28 22:23:48 | Time: 525s
  const filePath = path.join(dataFolderPath, "history.txt");
  // 1. Create file if missing
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, "", "utf8");
  }
  // 2. Format the line
  const line = `Start: ${startTime} | End: ${endTime} | Time: ${time}\n`;

  // 3. Read existing content
  const previousContent = fs.readFileSync(filePath, "utf8");

  // 4. Write new content at the TOP
  const newContent = line + previousContent;

  // 5. Save back to the file
  fs.writeFileSync(filePath, newContent, "utf8");
}

function loadTranslationFile(relativePath) {
  try {
    const fullPath = path.join(getDataFolderPath(), relativePath);
    const fileData = fs.readFileSync(fullPath, "utf-8");

    // Parse JSON → returns array of objects
    return JSON.parse(fileData);
  } catch (err) {
    console.error("Failed to load translation:", err);
    return null;
  }
}

module.exports = {
  saveClues,
  readClues,
  dataFolderPath,
  updateConfig,
  loadConfig,
  saveDateTimes,
  loadTranslationFile,
};
