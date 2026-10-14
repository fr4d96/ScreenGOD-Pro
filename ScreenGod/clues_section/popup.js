class Popup {
  constructor() {
    this.clueContainerID = null;
    // Select elements from the popup
    this.popup = document.querySelector(".popup-container");
    this.popupContent = this.popup.querySelector(".popup-content");
    this.clueTextInput = this.popup.querySelector(".clueText"); //Make slightly higher
    this.orText = this.popup.querySelector(".or-text");
    this.imageSelect = this.popup.querySelector(".image-select");
    this.imageSelectBtn = this.popup.querySelector(".imageSelectBtn");
    this.imagePathDisplay = this.popup.querySelector(".imagePathDisplay");
    this.clueLevelSelect = this.popup.querySelector(".clueLevel");
    this.PopupBtns = this.popup.querySelector(".popup-buttons");
    this.cancelBtn = this.popup.querySelector(".cancelBtn");
    this.confirmBtn = this.popup.querySelector(".confirmBtn");

    // Edit or new ?
    this.edit = false;
    this.clue = null;
    this.selectedImagePath = null;

    // Add event listeners when the instance is created
    this._addEventListeners();
  }

  // Add event listeners for confirm and cancel buttons
  _addEventListeners() {
    this.PopupBtns.addEventListener("click", (event) => {
      const target = event.target;

      if (target.classList.contains("cancelBtn")) {
        this.closePopUp(); // Close the popup
      } else if (target.classList.contains("confirmBtn")) {
        this.submitPopupData();
      }
    });
    this.imageSelectBtn.addEventListener("click", async () => {
      const path = await window.electronAPI.openImageDialog();
      if (path) {
        this.selectedImagePath = path;
        this.imagePathDisplay.textContent = path;
      }
    });
  }

  // Function to open the popup
  openPopup(target, containerBox) {
    this.popup.classList.remove("hidden");
    this.clueTextInput.focus();
    this.selectedImagePath = null;
    if (target) {
      const clue = getClueFromTarget(target);
      this.edit = true;
      this.clue = clue;
      this.clueLevelSelect.value = clue.value;
      this.clueTextInput.value = clue.text;
      this.imageSelect.classList.add("hidden");
      this.orText.classList.add("hidden");
      console.log("updating text clue");
    } else {
      this.clueContainerID = Number(containerBox.dataset.containerId);
      this.edit = false;
      this.clue = null;
      this.imageSelect.classList.remove("hidden");
      this.orText.classList.remove("hidden");
    }
  }

  //fix this for the first input
  checkTextInput() {
    if (this.clueTextInput.value === "" && this.selectedImagePath === null) {
      this.clueTextInput.classList.add("error"); // Add the error class to the input field
      console.log("not filled in");
      return false;
    } else {
      this.clueTextInput.classList.remove("error"); // Add the error class to the input field
      return true;
    }
  }

  // Function to clear input fields
  clearPopupFields() {
    this.popup.querySelector(".clueText").value = ""; // Clear text input
    this.clueTextInput.classList.remove("error");
    this.popup.querySelector("select").value = "1"; // Reset dropdown to default (1)
    this.imagePathDisplay.textContent = "";
    // clear image path
  }

  // Function to close the popup
  closePopUp() {
    this.clearPopupFields(); // Clear the popup fields when cancel is clicked
    this.popup.classList.add("hidden");
  }

  // Function to submit the data from the popup into collection
  async submitPopupData() {
    const clueTextFilled = this.checkTextInput();
    const clueLevel = Number(
      this.clueLevelSelect ? this.clueLevelSelect.value : 1
    );

    // If both fields are empty/missing, return
    if (!clueTextFilled) {
      console.log("empty");
      return;
    }

    if (this.selectedImagePath === null) {
      // Get user input
      const clueText = this.clueTextInput.value;
      //check if edit or new clue
      if (this.edit) {
        this.clue.text = clueText;
        this.clue.value = clueLevel;
        console.log("updated text clue", this.clue);
      } else {
        const containerID = this.clueContainerID;
        const container = cluesCollection.find(
          (c) => c.uniqueID === containerID
        );
        // Determine the next clue ID within this container
        console.log(this.clueContainerID);
        console.log(container);
        const uniqueID = getNextUniqueClueID();

        // Create a new TextClue
        const textClue = new TextClue(
          uniqueID,
          containerID,
          clueLevel,
          clueText
        );

        // Add the clue to the container's clues array
        container.clues.push(textClue);

        console.log(`Added Clue ${textClue} to Container ${containerID}`);
      }
    } else if (this.selectedImagePath !== null) {
      const containerID = this.clueContainerID;
      const container = cluesCollection.find((c) => c.uniqueID === containerID);
      // Determine the next clue ID within this container
      const uniqueID = getNextUniqueClueID();
      const dataFolder = await window.clueAPI.getDataFolderPath();
      const fullPath = window.mediaUrl(dataFolder, this.selectedImagePath);
      // Create a new ImageClue
      const imageClue = new ImageClue(
        uniqueID,
        containerID,
        clueLevel,
        this.selectedImagePath,
        fullPath
      );

      // Add the clue to the container's clues array
      container.clues.push(imageClue);

      console.log(`Added Clue ${imageClue} to Container ${containerID}`);
    }

    this.clue = null;
    this.selectedImagePath = null;
    this.closePopUp();
    renderClueSection();
  }
}

class ConfirmPopup {
  constructor() {
    this.popup = document.querySelector(".confirm-popup-container");
    this.message = this.popup.querySelector(".confirm-message");
    this.confirmBtn = this.popup.querySelector(".confirmBtn");
    this.cancelBtn = this.popup.querySelector(".cancelBtn");

    this.resolve = null;

    this._addEventListeners();
  }

  _addEventListeners() {
    this.confirmBtn.addEventListener("click", () => this._close(true));
    this.cancelBtn.addEventListener("click", () => this._close(false));
  }

  open() {
    this.popup.classList.remove("hidden");

    return new Promise((resolve) => {
      this.resolve = resolve;
    });
  }

  _close(confirmed) {
    this.popup.classList.add("hidden");
    if (this.resolve) this.resolve(confirmed);
  }
}

class ContainerNameChangePopup {
  constructor() {
    this.container; //object
    this.popup = document.querySelector(".name-popup-container");
    this.input = this.popup.querySelector(".name-input");
    this.cancelBtn = this.popup.querySelector(".cancelBtn");
    this.confirmBtn = this.popup.querySelector(".confirmBtn");

    this.resolve = null;

    this._addEventListeners();
  }

  _addEventListeners() {
    this.cancelBtn.addEventListener("click", () => this._close(null));
    this.confirmBtn.addEventListener("click", () =>
      this._close(this.input.value)
    );
    this.input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        this._close(this.input.value);
      }
    });
  }

  open(id) {
    const containerID = Number(id);
    this.container = cluesCollection.find((c) => c.uniqueID === containerID);
    this.input.value = this.container ? this.container.name : "No name?";
    this.popup.classList.remove("hidden");
    this.input.focus();
    return new Promise((resolve) => {
      this.resolve = resolve;
    });
  }
  _close(newName) {
    if (newName) {
      this.container.name = this.input.value;
    }
    this.popup.classList.add("hidden");
    console.log(cluesCollection);
    renderClueSection();
    if (this.resolve) this.resolve(newName);
  }
}

// A section's solution: read-only on the live console, editable on hints.html
// (EDIT_FILE). Closes on its button, a click outside the box, or Esc. Edits
// only change the collection; the board's Save writes them, as for a rename.
class SolutionPopup {
  constructor() {
    this.container = null;
    this.popup = document.querySelector(".solution-popup-container");
    this.heading = this.popup.querySelector(".solution-title");
    this.text = this.popup.querySelector(".solution-text");
    this.input = this.popup.querySelector(".solution-input");
    this.cancelBtn = this.popup.querySelector(".cancelBtn");
    this.confirmBtn = this.popup.querySelector(".confirmBtn");
    this.closeBtn = this.popup.querySelector(".solution-close");

    this._addEventListeners();
  }

  _addEventListeners() {
    this.cancelBtn.addEventListener("click", () => this.close());
    this.closeBtn.addEventListener("click", () => this.close());
    this.confirmBtn.addEventListener("click", () => this._save());
    this.popup.addEventListener("click", (event) => {
      if (event.target === this.popup) this.close();
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !this.popup.classList.contains("hidden")) {
        this.close();
      }
    });
  }

  open(id) {
    const containerID = Number(id);
    this.container = cluesCollection.find((c) => c.uniqueID === containerID);
    if (!this.container) return;
    const solution = this.container.solution || "";
    this.heading.textContent = this.container.name;

    const editing = Boolean(EDIT_FILE);
    this.input.classList.toggle("hidden", !editing);
    this.confirmBtn.classList.toggle("hidden", !editing);
    this.cancelBtn.classList.toggle("hidden", !editing);
    this.text.classList.toggle("hidden", editing);
    this.closeBtn.classList.toggle("hidden", editing);
    this.text.classList.toggle("empty", !solution);
    this.text.textContent = solution || "No solution written yet";
    this.input.value = solution;

    this.popup.classList.remove("hidden");
    if (editing) this.input.focus();
  }

  close() {
    this.popup.classList.add("hidden");
  }

  _save() {
    const solution = this.input.value.trim();
    // An empty solution is no solution: drop the field rather than save "".
    if (solution) this.container.solution = solution;
    else delete this.container.solution;
    this.close();
    renderClueSection();
  }
}

class ClueContextMenu {
  constructor() {
    this.menu = document.querySelector(".clue-context-menu");
    this.targetClue = null;
    this._addEventListeners();
  }

  _addEventListeners() {
    // Hide menu when clicking anywhere else
    document.addEventListener("click", () => this.hide());

    // Edit button
    this.menu.querySelector(".edit").addEventListener("click", () => {
      popup.openPopup(this.targetClue);
      this.hide();
    });

    // Delete button
    this.menu.querySelector(".delete").addEventListener("click", () => {
      confirmPopup.open("Are you sure to delete?").then((confirmed) => {
        if (confirmed) {
          removeClue(this.targetClue);
        }
      });
      this.hide();
    });
  }

  show(x, y, clue) {
    this.targetClue = clue;
    this.menu.style.left = `${x}px`;
    this.menu.style.top = `${y}px`;
    this.menu.classList.remove("hidden");

    const editItem = document.querySelector(".context-item.edit");
    // Doesn't show modify for images
    if (getClueFromTarget(this.targetClue).type === "image") {
      editItem.classList.add("hidden");
    } else {
      editItem.classList.remove("hidden");
    }
  }

  hide() {
    this.menu.classList.add("hidden");
  }
}
