// Edit mode: hints.html (the Rooms page's "Edit hints") runs this board on a
// named clue file of the room that need not be the one it is playing. Set by
// that page before this script loads. In edit mode the board only edits and
// saves that file: nothing is sent to the players' screen, volumes are not
// touched, and the room's live clue-state, translation and reload events are
// ignored - they describe the clue file the room is playing, not this one.
const EDIT_FILE = window.hintEditFile || null;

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
// The `startTime` that stopGame() consumed, kept only so Resume Session can
// hand it back. stopGame() writes history.txt and then clears startTime so the
// same game can never be logged twice; a game that turns out to have been
// stopped by accident still has to log its REAL end when it is finally
// stopped for good, so the value is parked here rather than dropped.
let stoppedStartTime = null;
// Stage 5: the GM clock's reading at the moment Stop was pressed, frozen so
// that the player-screen message sent AFTER the Finish dialog still shows the
// time the game actually ended on rather than whatever the clock says by then.
let finishTimeText = "0:00";
// What the player screen was showing when Stop put "ESCAPED!" over it - the
// last hint, or null. Resume Session puts it back: the game is going on, and
// the players must not be left looking at a result for a game they are still
// playing.
let clueBeforeStop = null;

let popup;
let containerNamePopup;
let solutionPopup;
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
  if (EDIT_FILE) {
    saveClues(cluesCollection);
    return;
  }
  // Get current volume values
  const volumes = {
    volume_music: parseInt(musicSlider.value, 10),
    volume_sound: parseInt(soundSlider.value, 10),
    volume_video: parseInt(videoSlider.value, 10),
  };
  // Not every page that runs this script has the speaker-delay input, so its
  // absence must omit the key entirely rather than send 0 - save-volumes'
  // presence check on the server is what keeps that from resetting a room's
  // saved delay.
  const speakerDelayInput = document.getElementById("speaker-delay-video");
  if (speakerDelayInput) {
    // An emptied field means "no delay", not "do not save". Left as NaN it
    // would fail the server's presence check and the save would silently do
    // nothing - the operator would clear the box, press Save, and find the
    // old delay still there after a reload.
    const ms = parseInt(speakerDelayInput.value, 10);
    volumes.speaker_delay_ms = Number.isFinite(ms) ? ms : 0;
  }
  // Same for the Thunder light delay: absent input, absent key.
  const thunderDelayInput = document.getElementById("thunder-delay");
  if (thunderDelayInput) {
    const ms = parseInt(thunderDelayInput.value, 10);
    volumes.thunder_delay_ms = Number.isFinite(ms) ? ms : 0;
  }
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
window.clueAPI.onCluesChanged((payload) => {
  // An edit tab only cares about saves to the file it has open; a console only
  // about the file the room is playing (`live`, absent from older servers).
  if (EDIT_FILE && !(payload && payload.fileName === EDIT_FILE)) return;
  if (!EDIT_FILE && payload && payload.live === false) return;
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
  if (EDIT_FILE) return;
  console.log("I can see this in the console");
  await loadClues(); //this is loading
  renderClueSection(); //why not happening ?
});

window.electronAPI.onTranslationLoaded((data) => {
  if (EDIT_FILE) return;
  translatedClues = data;
  renderClueSection();
});

document.addEventListener("DOMContentLoaded", async () => {
  popup = new Popup();
  containerNamePopup = new ContainerNameChangePopup();
  solutionPopup = new SolutionPopup();
  confirmPopup = new ConfirmPopup();
  contextMenu = new ClueContextMenu();
  await loadClues();
  if (!EDIT_FILE) await loadMedia();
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
    } else if (target.classList.contains("clue-info")) {
      solutionPopup.open(clueContainerBox.dataset.containerId);
    }
    // Check if the clicked element is a clue box
    else if (target.classList.contains("btn-plus")) {
      // Handle the "+" button click
      popup.openPopup(null, clueContainerBox);
    } else if (target.classList.contains("clue-box")) {
      // Handle normal clue box click (could change color, etc.). Editing, a
      // click opens the hint instead - there is no game to send it to.
      if (EDIT_FILE) clueBoxDoubleClicked(target);
      else clueBoxClicked(target);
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

// The custom hint, Start/Stop and Remove Hint are console-only: hints.html has
// none of them.
customClueSection?.addEventListener("click", (event) => {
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

startAndStop?.addEventListener("click", (event) => {
  const target = event.target;

  if (target.classList.contains("btn-start")) {
    // START BEGINS THE GAME AT ONCE, and the dialog opens BESIDE it.
    //
    // Stage 3 put the Start Game dialog in FRONT of this call, so the GM had
    // to fill a form in before anything happened. That is exactly backwards
    // for the busiest thirty seconds of a shift: the group is in the room and
    // the intro video should already be playing. So the order is inverted -
    // the game starts carrying no details at all (the session takes the auto
    // team name main stamps on it, and staff "Unknown"), and the dialog opens
    // afterwards, non-blocking, to be filled in while the room runs. What the
    // GM types goes to `update-session-details`, which patches the session
    // that is already being recorded.
    //
    // startGame() is called FIRST and synchronously, so `game-started` is on
    // the wire before the dialog's own `get-active-session` - which is what
    // lets the dialog show the real session id and the real auto name instead
    // of computing a second opinion of either.
    //
    // Both wait for a guest display, opening one if the room has none - the
    // intro and the clock run there (control_section/displayWindow.js). With a
    // display already connected this is immediate, exactly as before.
    const begin = () => {
      startGame();
      if (window.startGameDialog) window.startGameDialog.open();
    };
    if (window.displayWindow) window.displayWindow.whenDisplayReady(begin);
    else begin();
  } else if (target.classList.contains("btn-stop")) {
    stopGame();
  }
});

// An admin ended this room's game from the Rooms page. Runs the SAME
// stopGame() the Stop button runs, rather than a lighter "just freeze the
// display" path: everything that hangs off Stop - the history line, the
// Finish dialog, the resume handle - has to happen for a forced end too, or a
// game ended this way would be the one game with no record and no way to
// correct it.
//
// The duplicate `game-stopped` this sends is expected and harmless; the
// server closed the live session before it pushed this event, so the second
// notification finds nothing live and is dropped (see the handler's own note
// in ipc/sessionHandlers.js).
//
// Guarded on `startTime` because the event reaches EVERY control client of
// the room, including one that was opened after the game ended or never had a
// game at all - stopGame() on such a page would write a history line for a
// game it never ran.
if (!EDIT_FILE && window.gameSession && window.gameSession.onForceEndGame) {
  window.gameSession.onForceEndGame(() => {
    if (!startTime) return;
    stopGame();
  });
}

removeHint?.addEventListener("click", (event) => {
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
    const cluesData = await window.clueAPI.readClues(EDIT_FILE); // Fetch data from the API
    const dataFolder = await window.clueAPI.getDataFolderPath();

    // Create a collection of ClueContainer objects
    cluesCollection = cluesData.map((clueData) => {
      // Create a new ClueContainer instance
      const container = new ClueContainer(
        clueData.uniqueID,
        clueData.name,
        clueData.solution
      );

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
    window.clueAPI.saveClues(cleanedClues, EDIT_FILE); // Call an API to save the file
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

/**
 * The single funnel through which anything reaches the player screen.
 *
 * Stage 4 (LEADERBOARD_PLAN.md) hooks it for exactly that reason:
 * clueBoxClicked(), the custom-hint send, Remove Hint, startGame() and
 * stopGame() ALL route through here, so one hook records every hint that
 * actually reached the players and nothing that did not. Instrumenting the call
 * sites individually would be five places to keep in step.
 *
 * The counting rules it implements (plan "Decisions taken"):
 *
 *   - a non-null clue is a hint, EVERY time it is sent. Re-showing a clue that
 *     was already used counts again - that is deliberate, not a bug.
 *   - `currentClueObject === null` is a CLEAR (a toggled-off clue box, or
 *     Remove Hint). It reaches the display, but it is not a hint: no row, no
 *     count.
 *   - a SYSTEM send is not a hint either. startGame()'s reset, stopGame()'s
 *     "ESCAPED! Time : …" message and the 2-minute post-stop reset all pass
 *     through here but are not something a GM gave the team, so they pass
 *     `{ system: true }`. The ESCAPED message is the only one of the three that
 *     is non-null, and is the reason this flag has to exist rather than relying
 *     on the null check alone.
 *
 * Recording is fire-and-forget and happens AFTER the display send, so a
 * recording problem can never delay or block a hint reaching the players.
 *
 * @param {{system?: boolean}} [options]
 */
function sendCurrentClue(options) {
  // Never from an edit tab: its hints may be a clue set the room is not playing.
  if (EDIT_FILE) return;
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

  if (!(options && options.system)) {
    recordHintSent(currentClueObject, clueToSend);
  }
}

/**
 * Report one hint to the main process, which stamps it with the session, the
 * sequence number and the AUTHORITATIVE elapsed time. Nothing about the clock
 * is computed here: a backgrounded control window is throttled (Stage 2 saw a
 * display reading 01:50 against a real elapsed of 21 seconds), and a second
 * control client would have a clock of its own.
 *
 * @param {object|null} clue the original clue object - the grouping identity.
 * @param {object|null} sentClue what actually went to the display (the
 *   translated substitute, when there is one).
 */
function recordHintSent(clue, sentClue) {
  if (!clue) return; // A clear is not a hint.
  if (!window.hintDetails || !window.gameSession) return;

  try {
    const payload = window.hintDetails.describeSend({
      clue,
      sentClue,
      containerName: findContainerName(clue.container),
    });
    if (payload) window.gameSession.notifyHintSent(payload);
  } catch (error) {
    console.error("[clues] Could not record the hint that was sent:", error);
  }
}

/**
 * The container's name, snapshotted at send time. Containers DO have names
 * (unlike clues, which have none), and this copy is what survives the container
 * being renamed or deleted later. Custom hints have no container at all.
 * @returns {string|null}
 */
function findContainerName(containerId) {
  if (containerId === null || containerId === undefined) return null;
  const container = cluesCollection.find(
    (c) => String(c.uniqueID) === String(containerId)
  );
  return container ? container.name : null;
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

if (!EDIT_FILE) window.electronAPI.onFromMain("clue-state", applyClueState);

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

  // The official duration, no longer hardcoded (LEADERBOARD_PLAN.md Stage 2).
  // NOTE: this function is knowingly buggy - a `+1` press makes it report a
  // negative time - and is deliberately NOT being fixed here. It feeds only
  // the legacy data/history.txt line, which §30 says to keep writing during
  // the transition. The leaderboard's completionSeconds is computed from real
  // timestamps in the main process and never goes anywhere near this.
  const officialDuration = window.gameSession.getOfficialDurationSeconds() ?? 60 * 60;

  let secondsPlayed = isNegative
    ? officialDuration + secondsLeft
    : officialDuration - secondsLeft;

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

/**
 * Everything a Start does, unchanged since Stage 2.
 *
 * Called by the Start BUTTON directly again, with no arguments. Stage 3 had
 * the Start Game dialog call it on confirm; the dialog now opens beside it
 * instead and sends what the GM types to `update-session-details` afterwards,
 * so this runs the moment the button is pressed and the session it creates
 * takes the auto team name and staff "Unknown" until then.
 *
 * @param {{teamName?: string, teamSize?: (number|null),
 *          staffId?: string|null, staffName?: string}} [details] normally
 *   absent now. Kept because a caller that already knows the details - a test,
 *   a future booking-sheet integration - should not have to make two calls.
 */
function startGame(details) {
  // Stage 2: tell the main process a game has been set up. This is
  // `sessionCreatedAt`, NOT the start of the official clock - the countdown
  // only begins when the intro video ends (timer.js:5-13). Sent first, before
  // resetTimer() below, so the pause resetTimer() performs lands on the new
  // session (where it is ignored, the countdown not having started) rather
  // than on the previous one. Duplicate presses are guarded in the main
  // process, not here: a second control client can press Start too.
  //
  // Stage 3 threaded the dialog's values through this SAME first statement.
  // It no longer carries any - Start does not wait for the dialog any more -
  // but it is still the first statement, for the reason above and nothing
  // else. That property is what Stage 2 depends on, and it is independent of
  // whether there is a payload; the details now arrive later, on
  // `update-session-details`, which is an invoke and therefore cannot get
  // ahead of the reset below.
  //
  // The stale-Start guard: `knownSessionId` rides along so the main process
  // can tell a Start that agrees with what is actually live from one typed
  // against a world that has since moved on (a Start that sat in a weak
  // connection's buffer while the room was restarted from elsewhere). It is
  // this client's own belief, from the same read that drives the Start
  // button's disabled state - see control_section/startButton.js - and is
  // null, not omitted, when this client believes no game is running.
  const knownSessionId =
    window.startButtonState && typeof window.startButtonState.getKnownSessionId === "function"
      ? window.startButtonState.getKnownSessionId()
      : null;
  window.gameSession.notifyGameStarted({ ...(details || {}), knownSessionId });

  // That call is also what tells the ROOM its clock is waiting for the intro -
  // the server hangs the latch on this same event (withIntroLatch in
  // server/localServer.js). It used to be a `startTimerAfterVideo` variable
  // here, which meant the clock could only start if this exact renderer still
  // existed when the intro finished: press Start from the command centre, go
  // back to the overview - which destroys the console iframe - and it never
  // did.

  startTime = new Date();
  // Reset all clues
  currentClueObject = null;
  clickedClueID = null;
  previouslyClickedIDs = [];
  // A resume bar left over from whatever game was running before would be
  // offering to undo the WRONG Stop - the one before this new game even
  // started. That is not a convenience, it is a trap for whoever presses it.
  if (window.resumeBar) window.resumeBar.hide();
  // Stage 4: a system send. It is already null (a clear records nothing), but
  // saying so explicitly means the guard does not silently depend on the reset
  // above staying in place.
  sendCurrentClue({ system: true });
  renderClueSection();
  //Reset timer
  resetTimer();
  // Play video, timer will start after or straight if no video
  window.electronAPI.sendToSecondWindow("video-control", { action: "reset" });
  window.electronAPI.sendToSecondWindow("video-control", {
    action: "toggle-play",
  });
  // Scroll back to top of clues section
  clueSection.scrollTo({ top: 0, behavior: "smooth" }); // or just: clueSection.scrollTop = 0;

  // Stage 3: the in-console history panel used to hang off the Start BUTTON's
  // click. Now that the click only opens a dialog, a cancelled Start would have
  // wiped the panel for a game that never began, so the panel listens for this
  // instead - fired once the game has actually started, which is the moment it
  // always meant.
  document.dispatchEvent(new CustomEvent("screengod:game-started"));

  // A game is running, so Start is no longer usable. The button re-reads the
  // real session state rather than trusting this event as a flag - a page
  // reloaded mid-game never sees it.
  notifySessionChanged();
}

function stopGame() {
  // Stage 2, unchanged and load-bearing: this is still the FIRST statement.
  // What it does changed in Stage 5 - it now freezes the clock and leaves the
  // record open for a result instead of finalizing it as ESCAPED - but the
  // ordering property is the same one and matters for the same reason. The
  // toggleTimer() below pauses the clock; that pause is the game ending, not
  // an official pause, and sending this first means the main process has
  // already closed the live session by the time the pause notification
  // arrives, so it is dropped.
  //
  // THE POINT OF THE SPLIT (LEADERBOARD_PLAN.md Stage 5). The Finish dialog
  // that opens at the bottom of this function may sit on screen for a minute
  // while the GM types. None of that time can be allowed into the record, so
  // the numbers are frozen HERE, now, at the moment Stop was pressed. The
  // dialog only ever adds the result to numbers that are already final.
  window.gameSession.notifyGameStopped();

  // Disarm the intro-video latch before the reset below.
  //
  // `startTimerAfterVideo` means "the next `video-ended` should start the
  // countdown". It is armed by startGame() and normally cleared by timer.js
  // when the intro finishes. If the intro never finished - a room with no
  // video configured leaves secondVideo.play() pending forever, so the catch
  // that reports `video-ended` never runs - the latch was still armed here,
  // and the `video-control: reset` below would abort that pending play(),
  // firing `video-ended` milliseconds later and RESTARTING the clock that
  // stopGame() had just paused, in front of the guests.
  //
  // The game is over either way, so no `video-ended` arriving from this point
  // on should ever start a countdown. Cheap and correct regardless of why one
  // shows up late.
  //
  // The latch lives on the room now, and notifyGameStopped() above is what
  // disarms it - the server hangs that on the same event rather than needing a
  // second message. Same reasoning as Fred's original, and it matters MORE
  // server-side: the room outlives this page, so a latch left armed would
  // survive the console closing and fire into the next game.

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

  // Get current time from the timer element (formatted as "MM:SS"), read once
  // and remembered. The clock is stopped now; by the time the GM has answered
  // the dialog the 2-minute auto-reset may even have put 60:00 back on it, so
  // reading it again later would put the wrong time on the player screen.
  const timerText = document.getElementById("timer").textContent;
  finishTimeText = formatTimePlayed(timerText);

  // Save the times to text file. Still written at Stop, exactly as before -
  // history.txt records when the game ran, which is known now and does not
  // depend on what the GM says the result was (LEADERBOARD_PLAN.md §30 keeps
  // this line during the transition).
  if (startTime) {
    const formattedStart = formatDate(startTime);
    const formattedEnd = formatDate(finishTime);
    window.electronAPI.saveTimes(formattedStart, formattedEnd, finishTimeText);
    // Parked, not discarded: Resume Session puts it back, so the Stop that
    // finally ends the game still writes a line with the real start time.
    stoppedStartTime = startTime;
    startTime = null;
  }

  // The players see "ESCAPED!" and their time straight away, rather than
  // waiting for the GM to get through the Finish dialog. Stage 5 held the
  // screen back until a result was chosen; the venue asked for escaped-by-
  // default instead, since that is how nearly every stopped game ends. Saving
  // Failed or Aborted replaces it (applyGameFinish), Decide Later leaves it,
  // and Resume Session takes it back. The five-minute clear-down is already
  // counting - the server armed it on `game-stopped` above.
  clueBeforeStop = currentClueObject;
  const stopMessage = window.gameResults
    ? window.gameResults.playerMessage(window.gameResults.DEFAULT_STOP_RESULT, {
        formattedTime: finishTimeText,
      })
    : null;
  if (stopMessage) {
    currentClueObject = { type: "text", text: stopMessage };
    // System, for the same reason as applyGameFinish: not a hint.
    sendCurrentClue({ system: true });
  }

  // The live session is closed, so Start is usable again. Ordered behind the
  // `game-stopped` event above on both transports, so the re-read it triggers
  // sees the session already gone.
  notifySessionChanged();

  // The Finish Game dialog no longer opens here. The venue asked Stop to just
  // save the game as Escaped and get out of the way - no popup, no question,
  // for the common case that is nearly every game.
  //
  // This is not a new decision made by this line: the player screen ABOVE
  // already put up the ESCAPED message (DEFAULT_STOP_RESULT) the moment Stop
  // was pressed, before any dialog would ever have had a chance to open. What
  // changed is who writes the matching record. It used to wait on this dialog
  // and a GM's click; now the server writes ESCAPED to the journal itself, off
  // the same `game-stopped` event notifyGameStopped() sent at the top of this
  // function, so the record and the screen agree without a round trip through
  // a modal. applyGameFinish() here is this page's own remaining bookkeeping
  // for that result - arming `end-result-shown` and re-reading the session
  // state - not a second attempt to announce anything, since the message it
  // computes for ESCAPED is the one already on screen.
  //
  // Do NOT call finalizeSession() / window.gameSession.finalizeSession from
  // here. That write belongs to the server now; calling it a second time from
  // the renderer would race the server's own write for the same session.
  //
  // A game that was not really an escape - the team failed, or the GM meant
  // to abort it - is corrected afterwards from the leaderboard, rather than
  // decided under pressure in the seconds after Stop with players still
  // standing in the room.
  applyGameFinish({ result: "ESCAPED" });

  // The undo. A Stop pressed by mistake still needs a way back - that used to
  // be the dialog's Resume Session button; now it is this inline bar (see
  // control_section/resumeBar.js for why a bar and not another popup).
  if (window.resumeBar) window.resumeBar.show();
}

/**
 * The player screen's half of finishing a game, run once the result is known.
 *
 * Called by the Finish dialog on Save, by its Decide Later path (with no
 * result, so the ESCAPED stopGame() already put up stays), and directly by
 * stopGame() as a fallback. Saving ESCAPED re-sends the same text, which the
 * players cannot see change.
 * Never called for an orphan being finalized from a previous launch - that game
 * ended hours ago and its display has long since been reset.
 *
 * @param {{result?: string}} [finish]
 */
function applyGameFinish(finish) {
  const message = window.gameResults
    ? window.gameResults.playerMessage(finish && finish.result, {
        formattedTime: finishTimeText,
      })
    : undefined;

  // `undefined` = no result chosen (Decide Later, or a result this app does
  // not announce): leave the display exactly as it is. `null` = clear it
  // (ABORTED). A string is the message itself.
  if (message !== undefined) {
    currentClueObject =
      message === null ? null : { type: "text", text: message };

    // Stage 4: THE system send that actually matters. This is a non-null clue
    // object reaching the player screen through the same funnel a hint uses,
    // so without this flag every finished game would end with a phantom
    // "ESCAPED! Time : 42:13" hint appended to its hint list.
    sendCurrentClue({ system: true });
  }

  // Tell the room the result is on screen.
  //
  // The five-minute clear-down is NOT armed here any more. It was, so the wait
  // would be time the players spent reading the result - but that also meant a
  // Finish dialog left open held the room on its end screen indefinitely. The
  // GM asked for it to run from Stop instead, so the server arms it on
  // `game-stopped`, at the five minutes Flo asked for.
  //
  // What this still does: if the dialog was saved after those five minutes
  // were up, the room has already been cleared and the result just landed on
  // an empty screen - the server clears it again. See endResultShown in
  // server/roomTimer.js.
  window.electronAPI.sendToMain("end-result-shown", {});

  notifySessionChanged();
}

/**
 * Resume Session: Stop was pressed by accident, and the game is going on.
 *
 * Called by control_section/gameFinish.js AFTER the main process has agreed to
 * resume - never before. That ordering is the whole reliability story of this
 * function: by the time it runs, the live session has been restored and the
 * stopped interval has already been recorded as pause time, so the
 * `timer-resumed` the toggle below fires finds no open pause and is correctly
 * ignored rather than resurrecting the pause Stage 2 deliberately drops.
 *
 * Stop put "ESCAPED!" on the player screen, so this puts back whatever was
 * there before it - the last hint, or an empty screen. The players do see the
 * result come and go; leaving it up for a game they are still playing would be
 * worse.
 */
function resumeGameAfterStop() {
  // The post-stop reset may already be armed - Decide Later, then Stop again,
  // then Resume. A resumed game must not have its clock wiped and its display
  // cleared minutes later. The toggle below puts the clock back into running,
  // and roomTimer cancels a pending reset whenever a room's clock starts
  // running again, so this is handled at the point the state actually changes
  // rather than by remembering to cancel here.

  // history.txt got its line at Stop, and startTime was cleared with it. Put
  // it back so the Stop that finally ends this game still writes a truthful
  // one. (The accidental Stop's line stays - it is a true record of a stop
  // that happened, and history.txt is append-only legacy.)
  if (!startTime && stoppedStartTime) startTime = stoppedStartTime;
  stoppedStartTime = null;

  currentClueObject = clueBeforeStop;
  clueBeforeStop = null;
  sendCurrentClue({ system: true });

  // The game is running again, so there is nothing left to undo - the bar
  // that offered Resume Session is no longer a true offer.
  if (window.resumeBar) window.resumeBar.hide();

  // Resume the countdown. `isRunning` is false because stopGame() paused it;
  // the guard is for the case where it was already paused before Stop, where
  // toggling would pause a clock that is not running.
  if (!isRunning) toggleTimer();

  notifySessionChanged();
}

/**
 * A game started, ended or resumed. control_section/startButton.js listens and
 * re-reads `get-active-session`, which is the only thing that decides whether
 * Start is usable. A DOM event rather than a direct call so the button's owner
 * stays the only file that knows about the button.
 */
function notifySessionChanged() {
  document.dispatchEvent(new CustomEvent("screengod:session-changed"));
}
