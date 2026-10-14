class ClueContainer {
  constructor(uniqueID, name = `New Container`, solution = "") {
    this.uniqueID = uniqueID;
    this.name = name;
    // Staff-only note on how the puzzle is solved. Optional: only set when
    // written, so a section without one saves exactly as it always did.
    if (solution) this.solution = solution;
    this.clues = []; // Store clues as an array
  }

  createClueContainer() {
    const newContainerButton = document.querySelector(
      ".btn-new-clue-container"
    );

    // Create the main container for the new clue section
    const newClueContainer = document.createElement("div");
    newClueContainer.classList.add("clue-container"); // Add a class for styling
    newClueContainer.dataset.containerId = this.uniqueID;
    //newClueContainer.setAttribute("draggable", true);

    // --- Create the header (name and control buttons) ---
    const nameAndBtnDiv = document.createElement("div");
    nameAndBtnDiv.classList.add("name-and-btn");

    // Create the clue name element
    const clueName = document.createElement("div");
    clueName.classList.add("clue-name");
    clueName.textContent = this.name;
    clueName.title = "Edit";

    // Create a container for minimize and delete buttons
    const minimizeAndDelDiv = document.createElement("div");
    minimizeAndDelDiv.classList.add("btn-min-and-del");

    // Create the minimize button
    const minimizeBtn = document.createElement("button");
    minimizeBtn.classList.add("btn-minimize");
    minimizeBtn.textContent = "-";
    minimizeBtn.title = "Minimize"; // Collapse and expand

    // Create the delete button
    const delBtn = document.createElement("button");
    delBtn.classList.add("btn-del");
    delBtn.textContent = "×";
    delBtn.title = "Delete";

    // Create arrow up button
    const arrowUp = document.createElement("button");
    arrowUp.classList.add("btn-arrow");
    arrowUp.id = "btn-arrow-up";
    // U+25B2/25BC rather than the heavier U+2B9D/2B9F this used: those are
    // missing from iPadOS fonts, so Safari drew both as empty boxes. These two
    // are in every system font, and the console's dock arrows already use them.
    arrowUp.textContent = "\u25B2";
    arrowUp.title = "Move up";

    // Create arrow down button
    const arrowDown = document.createElement("button");
    arrowDown.classList.add("btn-arrow");
    arrowDown.id = "btn-arrow-down";
    arrowDown.textContent = "\u25BC";
    arrowDown.title = "Move down";

    // Append the buttons to their container, then to the header
    minimizeAndDelDiv.appendChild(arrowUp);
    minimizeAndDelDiv.appendChild(arrowDown);
    minimizeAndDelDiv.appendChild(minimizeBtn);
    minimizeAndDelDiv.appendChild(delBtn);
    // The info icon sits right beside the title; it opens the solution.
    const infoBtn = document.createElement("button");
    infoBtn.classList.add("clue-info");
    infoBtn.textContent = "i";
    if (this.solution) {
      infoBtn.title = "Solution";
    } else {
      infoBtn.classList.add("empty");
      infoBtn.title = "No solution written yet";
    }

    const nameAndInfo = document.createElement("div");
    nameAndInfo.classList.add("name-and-info");
    nameAndInfo.appendChild(clueName);
    nameAndInfo.appendChild(infoBtn);

    nameAndBtnDiv.appendChild(nameAndInfo);
    nameAndBtnDiv.appendChild(minimizeAndDelDiv);
    newClueContainer.appendChild(nameAndBtnDiv);

    // --- Create the clue grid (container for hint boxes) ---
    const clueGrid = document.createElement("div");
    clueGrid.classList.add("clue-grid");

    // Create the "+" button to add new hints
    const plusBox = document.createElement("div");
    plusBox.classList.add("btn-plus");
    plusBox.textContent = "➕";
    plusBox.title = "New clue";
    // Append the "+" button to the clue grid
    clueGrid.appendChild(plusBox);

    // Append the clue grid to the main clue container
    newClueContainer.appendChild(clueGrid);

    // Create clue boxes for each clue in clues array
    this.clues.forEach((clue) => {
      clue.createClueBox(newClueContainer);
    });

    // Insert the new clue container before the "New Section" button
    newContainerButton.parentNode.insertBefore(
      newClueContainer,
      newContainerButton
    );

    // this.setUpContainerDrag(newClueContainer);
  }

  //Still need to create implement drag and drop logic
}
