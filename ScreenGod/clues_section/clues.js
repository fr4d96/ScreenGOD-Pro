// Select the "clue-section"
const clueSection = document.getElementById("clue-section-id");
// Select the "custom hint"
const customClueSection = document.getElementById("custom-hint-id");
// Select the start and finish
const startAndStop = document.getElementById("btns-start-stop-id");
// Remove clue button
const removeHint = document.getElementById("remove-hint-btn-id");
// Tooltip for showing clue content in div
const tooltip = document.getElementById("tooltip");
// In-memory collection to store clues
let cluesCollection = [];
// Current clue object to display
let currentClueObject = null;
// Current clicked clue box ID
let clickedClueID = null;
// Prebiously clicked clue boxes ID
let previouslyClickedIDs = [];
// For keeping track of 5 min
// For keeping track of one second tooltip
let tooltipTimer;
// For keeping track of start and finish time
let startTime;
let finishTime;

let popup;
let containerNamePopup;
let confirmPopup;
let contextMenu;

// Collection of translated clues objects to display if there is any
let translatedClues = null;

// Writes the clue board and the volume sliders to the room folder.
//
// PLAN.md Phase 5: this used to be inline in the menu handler below, which
// made the Electron File menu the ONLY way to persist a clue edit. That menu
// item routes through displayHub.toLocalControl(), which by design reaches
// only the client on the server PC - so an operator working over Tailscale
// could add and delete clues all session and never write a byte. The body is
// extracted here so the page can save itself, from a button or Ctrl/Cmd+S,
// with no native menu involved.
function saveEverything(source) {
  console.log(`Save request received from ${source}.`);
  // Get current volume values
  const volumes = {
    volume_music: parseInt(musicSlider.value, 10),
    volume_sound: parseInt(soundSlider.value, 10),
    volume_video: parseInt(videoSlider.value, 10),
  };
  saveClues(cluesCollection);
  window.mediaAPI.saveVolumes(volumes); // ✅ Pass cluesCollection to save function
}

window.clueAPI.onSaveClues(() => saveEverything("menu"));

// The in-page save. Works in every client - Electron window, LAN browser,
// remote operator over the tailnet - because it never leaves the renderer.
function wireSaveButton() {
  const saveBtn = document.getElementById("save-clues-btn");
  if (saveBtn) saveBtn.addEventListener("click", () => saveEverything("save button"));
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", wireSaveButton);
} else {
  wireSaveButton();
}

// Ctrl+S / Cmd+S. The Electron menu owns this accelerator in the desktop
// windows, so this is what a browser tab would otherwise give to "save page".
document.addEventListener("keydown", (event) => {
  if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "s") return;
  event.preventDefault();
  saveEverything("keyboard");
});

// A save that went to the approval queue, with a way out for whoever has the
// admin password.
//
// Without this an admin editing clues at a console proposes to themselves and
// then has to walk to the Rooms page to approve it. The button asks for the
// password and APPROVES THIS PROPOSAL - rather than re-saving, which would
// apply the same board twice and leave the original sitting in the queue.
function showPendingSaveBar(result) {
  const existing = document.getElementById("pending-save-bar");
  if (existing) existing.remove();

  const bar = document.createElement("div");
  bar.id = "pending-save-bar";
  bar.className = "clues-changed-bar";

  bar.appendChild(
    Object.assign(document.createElement("span"), {
      textContent: "Saved, and sent to an admin for approval. Players do not see it yet.",
    })
  );

  // Only offered when the server told us which proposal this was; without an
  // id there is nothing to approve and a button would be a dead end.
  if (result && result.pendingId && window.adminAPI) {
    const apply = document.createElement("button");
    apply.type = "button";
    apply.className = "clues-changed-reload";
    apply.textContent = "Apply now (admin)";
    apply.addEventListener("click", async () => {
      // Already unlocked? Then approving is the only act left - asking for the
      // password again would be theatre. Every content change still goes
      // through the queue (see the dispatcher), so this remains a deliberate,
      // recorded approval rather than a silent direct write.
      const status = await window.adminAPI.status();
      if (!status.elevated) {
        const password = await window.adminAPI.askForPassword();
        if (!password) return;

        const unlocked = await window.adminAPI.unlock(password);
        if (!unlocked.success) {
          window.showRoomToast("Wrong admin password - the change is still waiting.", "error");
          return;
        }
      }

      const approved = await window.adminAPI.approve(result.roomId, result.pendingId);
      if (approved && approved.success) {
        bar.remove();
        window.showRoomToast("Applied. This is the room's clue board now.");
      } else {
        window.showRoomToast(
          (approved && approved.error) || "Could not apply the change.",
          "error"
        );
      }
    });
    bar.appendChild(apply);
  }

  const dismiss = document.createElement("button");
  dismiss.type = "button";
  dismiss.className = "clues-changed-dismiss";
  dismiss.textContent = "OK";
  dismiss.addEventListener("click", () => bar.remove());
  bar.appendChild(dismiss);

  document.body.appendChild(bar);
}

// The green flash is the ONLY feedback a save gives, so it must mean the write
// happened. The server now says which; a failure gets a red flash and a toast
// rather than the same green as success.
window.clueAPI.onClueSaved((result) => {
  // Older servers replied with a plain string, which always meant success.
  const ok = typeof result === "object" && result !== null ? result.ok !== false : true;
  const message = (result && result.message) || (ok ? "Clues saved" : "Could not save clues");

  // A save that is WAITING for an admin must not look like one that landed.
  // Green means "this is the room's clue file now"; amber means "your work is
  // safe on the server and an admin has to approve it before players see it".
  const pending = Boolean(result && result.pending);
  const flash = !ok ? "flash-red" : pending ? "flash-amber" : "flash-green";
  document.body.classList.add(flash);
  setTimeout(() => document.body.classList.remove(flash), 500);

  console.log(message);
  if (!ok && typeof window.showRoomToast === "function") {
    window.showRoomToast(message, "error");
  }
  if (pending) showPendingSaveBar(result);
});

// Another console saved the clue file. The board on screen here is now stale,
// but this page may hold unsaved edits of its own - so it ASKS rather than
// reloading underneath the operator. Mid-game, an unexpected board redraw is
// worse than a slightly out-of-date one.
//
// An in-page bar, not confirm(): native dialogs are suppressed in embedded and
// kiosk contexts, which is exactly where these pages run, and a swallowed
// confirm() returns false silently - the operator would never see the prompt
// and we would never know.
window.clueAPI.onCluesChanged(() => {
  let bar = document.getElementById("clues-changed-bar");
  if (bar) return; // already asking - a second save does not stack a second bar

  bar = document.createElement("div");
  bar.id = "clues-changed-bar";
  bar.className = "clues-changed-bar";

  const text = document.createElement("span");
  text.textContent = "Clues were changed on another console.";
  bar.appendChild(text);

  const reload = document.createElement("button");
  reload.type = "button";
  reload.className = "clues-changed-reload";
  reload.textContent = "Reload clues";
  reload.addEventListener("click", async () => {
    bar.remove();
    await loadClues();
    renderClueSection();
  });
  bar.appendChild(reload);

  const dismiss = document.createElement("button");
  dismiss.type = "button";
  dismiss.className = "clues-changed-dismiss";
  dismiss.textContent = "Keep mine";
  dismiss.title = "Keep the board as it is here. Saving will overwrite the other console's changes.";
  dismiss.addEventListener("click", () => bar.remove());
  bar.appendChild(dismiss);

  document.body.appendChild(bar);
});

window.electronAPI.onLoadFileAfterReload(async () => {
  console.log("I can see this in the console");
  await loadClues(); //this is loading
  renderClueSection(); //why not happening ?
});

window.electronAPI.onTranslationLoaded((data) => {
  translatedClues = data;
  renderClueSection();
});

document.addEventListener("DOMContentLoaded", async () => {
  popup = new Popup();
  containerNamePopup = new ContainerNameChangePopup();
  confirmPopup = new ConfirmPopup();
  contextMenu = new ClueContextMenu();
  await loadClues();
  await loadMedia();
  renderClueSection();
});

// Add event listener to handle click events for all elements
clueSection.addEventListener("click", (event) => {
  // Target element that has been clicked
  const target = event.target;
  // Parent clue container if there is one
  const clueContainerBox = target.closest(".clue-container");
  if (clueContainerBox) {
    if (target.classList.contains("clue-name")) {
      containerNamePopup.open(clueContainerBox.dataset.containerId);
    }
    // Check if the clicked element is a clue box
    else if (target.classList.contains("btn-plus")) {
      // Handle the "+" button click
      popup.openPopup(null, clueContainerBox);
    } else if (target.classList.contains("clue-box")) {
      // Handle normal clue box click (could change color, etc.)
      clueBoxClicked(target);
    } else if (target.id == "btn-arrow-up") {
      moveContainer(clueContainerBox, "up");
    } else if (target.id == "btn-arrow-down") {
      moveContainer(clueContainerBox, "down");
    }
    // Check if the clicked element is the minimize button
    else if (target.classList.contains("btn-minimize")) {
      minimizeClueGrid(clueContainerBox);
    } // Check if the clicked element is the delete button
    else if (target.classList.contains("btn-del")) {
      confirmPopup.open("Are you sure?").then((confirmed) => {
        if (confirmed) {
          removeClueContainer(clueContainerBox);
        }
      });
    }
  } else if (target.classList.contains("btn-new-clue-container")) {
    const uniqueID = getNextUniqueContainerID();
    const index = cluesCollection.length;
    const newContainerObject = new ClueContainer(uniqueID, index);
    cluesCollection.push(newContainerObject);
    newContainerObject.createClueContainer();
  }
});

clueSection.addEventListener("contextmenu", (event) => {
  if (event.target.classList.contains("clue-box")) {
    event.preventDefault();
    // Target element that has been clicked
    const target = event.target;
    contextMenu.show(event.pageX, event.pageY, target);
  }
});

customClueSection.addEventListener("click", (event) => {
  const target = event.target;
  const input = customClueSection.querySelector("#custom-clue-input");

  if (target.classList.contains("send-hint")) {
    const clueText = input.value.trim();
    if (clueText) {
      currentClueObject = { type: "text", text: clueText };
      sendCurrentClue();
    }
  }

  if (target.classList.contains("clear-hint")) {
    input.value = "";
  }
});

startAndStop.addEventListener("click", (event) => {
  const target = event.target;

  if (target.classList.contains("btn-start")) {
    startGame();
  } else if (target.classList.contains("btn-stop")) {
    stopGame();
  }
});

removeHint.addEventListener("click", (event) => {
  if (clickedClueID) {
    const clickedBox = document.querySelector(
      `[data-clue-id="${clickedClueID}"]`
    );
    if (clickedBox) {
      // ✅ Call the same click handler instead of re-rendering
      clickedBox.click();
    }
  } else if (currentClueObject) {
    // If it's a custom hint, clear it directly
    currentClueObject = null;
    sendCurrentClue();
  }
});

clueSection.addEventListener("mouseover", (e) => {
  const clueBox = e.target.closest(".clue-box");
  if (!clueBox || !clueBox.dataset.tooltip) return;

  tooltipTimer = setTimeout(() => {
    const text = clueBox.dataset.tooltip;
    tooltip.textContent = text;
    tooltip.classList.remove("hidden");
    tooltip.classList.add("visible");

    const box = clueBox.getBoundingClientRect();
    const padding = 10;

    const placeRight = box.left < window.innerWidth / 2;
    const top = box.top + window.scrollY + box.height / 2 - 20;
    const left = placeRight
      ? box.right + padding
      : box.left - tooltip.offsetWidth - padding;

    tooltip.style.top = `${top}px`;
    tooltip.style.left = `${left}px`;
  }, 1000);
});

clueSection.addEventListener("mouseout", (e) => {
  if (e.target.closest(".clue-box")) {
    clearTimeout(tooltipTimer);
    tooltip.classList.add("hidden");
    tooltip.classList.remove("visible");
  }
});

// Main event handler for clue box clicks
// Send value to current clue
// Give light yellow colored to previously clicked clue
// Remove clueBoxClicked if clicked again
function clueBoxClicked(clickedBox) {
  const clueId = clickedBox.dataset.clueId;
  const containerId = clickedBox.dataset.containerId;

  const wasAlreadyClicked = clickedClueID === clueId;
  const previousClueId = clickedClueID;

  setCurrentClue(clueId, containerId);

  if (!wasAlreadyClicked && !previouslyClickedIDs.includes(clueId)) {
    previouslyClickedIDs.push(clueId);
  }

  changeClueBoxColor(previousClueId, wasAlreadyClicked ? null : clueId);

  sendCurrentClue();
}

function setCurrentClue(clueId, containerId) {
  if (clickedClueID === clueId) {
    clickedClueID = null;
    currentClueObject = null;
  } else {
    clickedClueID = clueId;
    const clueBox = document.querySelector(
      `[data-clue-id="${clueId}"][data-container-id="${containerId}"]`
    );
    currentClueObject = getClueFromTarget(clueBox);
  }
}

// Function to change color of clicked clueBox
function changeClueBoxColor(previousId, currentId) {
  // Remove "clicked", add "clicked-before" to the previously clicked clue
  if (previousId) {
    const previous = document.querySelector(`[data-clue-id="${previousId}"]`);
    if (previous) {
      previous.classList.remove("clicked");
      previous.classList.add("clicked-before");
    }
  }

  // If same clue was clicked again (i.e., unselect), do nothing
  if (!currentId) return;

  // Add "clicked" to the current clue
  const current = document.querySelector(`[data-clue-id="${currentId}"]`);
  if (current) {
    current.classList.remove("clicked-before");
    current.classList.add("clicked");
  }
}
//Funtion update clue colours after re rendering
function updateClueBoxesColor() {
  console.log("Previously clicked ids", previouslyClickedIDs);
  previouslyClickedIDs.forEach((clueID) => {
    const clueBox = document.querySelector(`[data-clue-id="${clueID}"]`);
    if (clueBox) {
      console.log("number of previously clicked");
      clueBox.classList.add("clicked-before");
      clueBox.classList.remove("clicked");
    }
  });

  if (clickedClueID) {
    const clickedBox = document.querySelector(
      `[data-clue-id="${clickedClueID}"]`
    );
    if (clickedBox) {
      clickedBox.classList.add("clicked");
      clickedBox.classList.remove("clicked-before");
    }
  }
}
// Main event handler for clue box double clicks
function clueBoxDoubleClicked(clickedBox) {
  popup.openPopup(clickedBox);
}

function minimizeClueGrid(clueContainerBox) {
  const clueGrid = clueContainerBox.querySelector(".clue-grid");
  const button = clueContainerBox.querySelector(".btn-minimize");
  // Toggle the 'hidden' class to show/hide the grid
  clueGrid.classList.toggle("hidden");
  // Change the button text between "-" and "+"
  button.textContent = clueGrid.classList.contains("hidden") ? "+" : "-";
  button.title = clueGrid.classList.contains("hidden")
    ? "Maximize"
    : "Minimize";
}

function moveContainer(clueContainerBox, direction) {
  const containerId = Number(clueContainerBox.dataset.containerId);

  const index = cluesCollection.findIndex(
    (container) => container.uniqueID === containerId
  );

  // Calculate new index based on direction
  const newIndex = direction === "up" ? index - 1 : index + 1;

  // Prevent invalid moves (e.g. up when at top, or down when at bottom)
  if (newIndex < 0 || newIndex >= cluesCollection.length) return;

  // Swap containers in the collection
  const temp = cluesCollection[newIndex];
  cluesCollection[newIndex] = cluesCollection[index];
  cluesCollection[index] = temp;

  renderClueSection();
}

// Function to load clues and organize them into ClueContainer objects
async function loadClues() {
  try {
    const cluesData = await window.clueAPI.readClues(); // Fetch data from the API
    const dataFolder = await window.clueAPI.getDataFolderPath();

    // Create a collection of ClueContainer objects
    cluesCollection = cluesData.map((clueData) => {
      // Create a new ClueContainer instance
      const container = new ClueContainer(clueData.uniqueID, clueData.name);

      // needs create TexTClue if type = "text" and ImageClue if type = "image"
      container.clues = clueData.clues.map((clue) => {
        if (clue.type === "text") {
          return new TextClue(
            clue.uniqueID,
            clue.container,
            clue.value,
            clue.text
          );
        } else if (clue.type === "image") {
          const fullPath = window.mediaUrl(dataFolder, clue.path);
          return new ImageClue(
            clue.uniqueID,
            clue.container,
            clue.value,
            clue.path,
            fullPath
          );
        } else {
          console.warn(`Unknown clue type: ${clue.type}`);
        }
      });

      return container;
    });

    console.log("Clues Loaded:", cluesCollection);
  } catch (error) {
    console.error("Error loading clues:", error);
  }
}

function renderClues() {
  cluesCollection.forEach((clueContainer) => {
    clueContainer.createClueContainer();
  });
  updateClueBoxesColor();
}

function renderClueSection() {
  document
    .querySelectorAll(".clue-container")
    .forEach((container) => container.remove());
  renderClues();
}

// Removes entire container from collection
function removeClueContainer(containerBox) {
  const containerId = Number(containerBox.dataset.containerId);
  // Remove the container from the collection
  cluesCollection = cluesCollection.filter(
    (container) => container.uniqueID !== containerId
  );
  renderClueSection();
}

// Removes a clue from collection
function removeClue(clue) {
  const containerId = Number(clue.dataset.containerId);
  const clueId = Number(clue.dataset.clueId);

  // Find the container
  const container = cluesCollection.find((c) => c.uniqueID === containerId);

  // Filter out the clue by uniqueID
  container.clues = container.clues.filter((clue) => clue.uniqueID !== clueId);

  renderClueSection();
}

function saveClues(clues) {
  try {
    const cleanedClues = cleanCluesForSave(clues);
    window.clueAPI.saveClues(cleanedClues); // Call an API to save the file
    console.log("All clues saved successfully.");
  } catch (err) {
    console.error("Error saving clues to file:", err);
  }
}

//function that gets a clue box as argument and returns the matching clue object
function getClueFromTarget(clueBox) {
  const clueId = Number(clueBox.dataset.clueId);
  const containerId = Number(clueBox.dataset.containerId);
  const containerData = cluesCollection.find((c) => c.uniqueID === containerId);
  const clue = containerData.clues.find((clue) => clue.uniqueID === clueId);

  return clue;
}

function getNextUniqueContainerID() {
  let maxID = 0;

  for (const container of cluesCollection) {
    if (container.uniqueID > maxID) {
      maxID = container.uniqueID;
    }
  }

  return maxID + 1;
}

function getNextUniqueClueID() {
  let maxID = 0;

  for (const container of cluesCollection) {
    for (const clue of container.clues) {
      if (clue.uniqueID > maxID) maxID = clue.uniqueID;
    }
  }

  return maxID + 1;
}

function sendCurrentClue() {
  let clueToSend = currentClueObject;

  if (
    currentClueObject &&
    currentClueObject.type === "text" &&
    translatedClues
  ) {
    // Loop through containers and their clues to find matching translation
    for (const container of translatedClues) {
      const translatedClue = container.clues?.find(
        (clue) => clue.uniqueID === currentClueObject.uniqueID
      );
      if (translatedClue) {
        clueToSend = translatedClue; // Replace with translated version
        break; // Stop searching once found
      }
    }
  }

  // The room owns this state, not this page. Send the whole selection so the
  // server can render it to the displays AND mirror it to any other control
  // page that is open on the same room.
  window.electronAPI.sendToMain("clue-state", {
    clue: clueToSend || null,
    controlClue: currentClueObject || null,
    clickedClueId: clickedClueID || null,
    shownClueIds: previouslyClickedIDs,
  });
}

// Adopt room state pushed by the server - either another control page acted,
// or this page just connected mid-game. Deliberately never sends: echoing
// back is what would make two control pages fight each other.
function applyClueState(state) {
  if (!state) return;

  currentClueObject = state.controlClue || null;
  clickedClueID = state.clickedClueId || null;
  previouslyClickedIDs = Array.isArray(state.shownClueIds)
    ? [...state.shownClueIds]
    : [];

  document
    .querySelectorAll(".clue-box.clicked, .clue-box.clicked-before")
    .forEach((box) => box.classList.remove("clicked", "clicked-before"));

  updateClueBoxesColor();
}

window.electronAPI.onFromMain("clue-state", applyClueState);

function cleanCluesForSave(clues) {
  return clues.map((container) => {
    return {
      ...container,
      clues: container.clues.map((clue) => {
        if (clue.type === "image") {
          // Destructure to remove fullPath
          const { fullPath, ...cleanedClue } = clue;
          return cleanedClue;
        }
        return clue;
      }),
    };
  });
}

function formatTimePlayed(timerText) {
  const timeStr = timerText.trim();
  const isNegative = timeStr.startsWith("-");

  const [minutes, seconds] = timeStr.replace("-", "").split(":").map(Number);
  const secondsLeft = minutes * 60 + seconds;

  let secondsPlayed = isNegative
    ? 60 * 60 + secondsLeft
    : 60 * 60 - secondsLeft;

  const playedMinutes = Math.floor(secondsPlayed / 60);
  const playedSeconds = secondsPlayed % 60;
  const formattedSeconds = playedSeconds.toString().padStart(2, "0");

  return `${playedMinutes}:${formattedSeconds}`;
}

function formatDate(d) {
  const pad = (n) => String(n).padStart(2, "0");

  const day = pad(d.getDate());
  const month = pad(d.getMonth() + 1);
  const year = d.getFullYear();

  const hours = pad(d.getHours());
  const minutes = pad(d.getMinutes());
  const seconds = pad(d.getSeconds());

  return `${day}/${month}/${year} ${hours}:${minutes}:${seconds}`;
}

function startGame() {
  startTime = new Date();
  // The server cancels its own pending end-screen reset when a game starts
  // (see roomTimer.command), so there is nothing to clear here any more.
  // Reset all clues
  currentClueObject = null;
  clickedClueID = null;
  previouslyClickedIDs = [];
  sendCurrentClue();
  renderClueSection();
  //Reset timer
  resetTimer();

  // Tell the SERVER the clock is waiting for the intro - after resetTimer(),
  // which clears that intent (see roomTimer.command). Holding it on the room
  // rather than in this page is what makes the clock start even if this
  // console is closed, reloaded, or was an iframe the command centre threw
  // away on the way back to the overview.
  window.electronAPI.sendToMain("game-started", {});

  // Play video, timer will start after or straight if no video
  window.electronAPI.sendToSecondWindow("video-control", { action: "reset" });
  window.electronAPI.sendToSecondWindow("video-control", {
    action: "toggle-play",
  });
  // Scroll back to top of clues section
  clueSection.scrollTo({ top: 0, behavior: "smooth" }); // or just: clueSection.scrollTop = 0;
}

function stopGame() {
  finishTime = new Date();
  // Stop video just in case
  window.electronAPI.sendToSecondWindow("video-control", { action: "reset" });
  // Lazy AF
  const playBtn = document.getElementById("play-btn-video");
  playBtn.textContent = "▶️";
  //Pause timer if running
  if (isRunning) {
    toggleTimer();
  }

  // Get current time from the timer element (formatted as "MM:SS")
  const timerText = document.getElementById("timer").textContent;
  const formattedTime = formatTimePlayed(timerText);

  currentClueObject = {
    type: "text",
    text: `ESCAPED!<br><br> Time : ${formattedTime} `,
  };

  sendCurrentClue();

  // Save the times to text file
  if (startTime) {
    const formattedStart = formatDate(startTime);
    const formattedEnd = formatDate(finishTime);
    window.electronAPI.saveTimes(formattedStart, formattedEnd, formattedTime);
    startTime = null;
  }

  // Hold the end screen, then clear it - but let the SERVER hold the clock on
  // that, not this page. As a setTimeout here it survived only as long as this
  // renderer: reload the console or close the tab and the room sat on
  // "ESCAPED!" until somebody noticed. See scheduleEndReset in
  // server/roomTimer.js.
  window.electronAPI.sendToMain("game-ended", {});
}
