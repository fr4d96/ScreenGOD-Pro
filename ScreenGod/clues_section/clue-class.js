// Remove Index

class Clue {
  constructor(uniqueID, container, value, type) {
    this.uniqueID = uniqueID;
    this.container = container;
    this.value = value; // How much is the clue worth 1-5
    this.type = type; // Type of clue: e.g., 'text', 'video', or 'image'
  }

  setupClueBoxEvents(clueBox, container) {
    // Timer for tooltip
    let timer;

    // 🔥 Make it draggable
    clueBox.setAttribute("draggable", "true");

    clueBox.addEventListener("dragstart", (e) => {
      // Prevent tooltip from showing
      clearTimeout(tooltipTimer); // Stop any delayed tooltip
      tooltip.classList.add("hidden");
      tooltip.classList.remove("visible");
      clueBox.classList.add("dragging");
      e.dataTransfer.setData(
        "text/plain",
        JSON.stringify({
          containerId: e.currentTarget.dataset.containerId,
          clueId: e.currentTarget.dataset.clueId,
        })
      );
    });

    clueBox.addEventListener("dragend", () => {
      clueBox.classList.remove("dragging");
    });

    clueBox.addEventListener("dragleave", () => {
      // Clear previous drop indicators
      document.querySelectorAll(".drop-left, .drop-right").forEach((el) => {
        el.classList.remove("drop-left", "drop-right");
      });
    });

    clueBox.addEventListener("dragover", (e) => {
      e.preventDefault();

      const box = clueBox.getBoundingClientRect();
      const offset = e.clientX - box.left;
      const isLeft = offset < box.width / 2;

      // Clear previous drop indicators
      document.querySelectorAll(".drop-left, .drop-right").forEach((el) => {
        el.classList.remove("drop-left", "drop-right");
      });

      // Highlight the current clue box
      clueBox.classList.add(isLeft ? "drop-left" : "drop-right");

      // Highlight the neighbor
      const sibling = isLeft
        ? clueBox.previousElementSibling
        : clueBox.nextElementSibling;
      if (sibling && sibling.classList.contains("clue-box")) {
        sibling.classList.add(isLeft ? "drop-right" : "drop-left");
      }
    });

    clueBox.addEventListener("drop", (e) => {
      e.preventDefault();

      // Clear any visual drop indicators
      document.querySelectorAll(".drop-left, .drop-right").forEach((el) => {
        el.classList.remove("drop-left", "drop-right");
      });

      // Parse data about dragged clue
      const data = JSON.parse(e.dataTransfer.getData("text/plain"));
      const draggedClueId = parseInt(data.clueId);
      const fromContainerId = parseInt(data.containerId);

      // Get target clue info from the drop target element
      const targetClueId = parseInt(clueBox.dataset.clueId);
      const targetContainerId = parseInt(clueBox.dataset.containerId);

      // Find source and target containers in the collection
      const fromContainer = cluesCollection.find(
        (c) => c.uniqueID === fromContainerId
      );
      const toContainer = cluesCollection.find(
        (c) => c.uniqueID === targetContainerId
      );

      // Find index of dragged clue and target clue in their containers
      const fromIndex = fromContainer.clues.findIndex(
        (c) => c.uniqueID === draggedClueId
      );
      const targetIndex = toContainer.clues.findIndex(
        (c) => c.uniqueID === targetClueId
      );

      // Calculate if drop is on left or right half of target clue box
      const box = clueBox.getBoundingClientRect();
      const offsetX = e.clientX - box.left;
      const isLeft = offsetX < box.width / 2;

      // Prevent no-op moves when dragging within the same container
      if (fromContainerId === targetContainerId) {
        const isLeftOfNext = isLeft && fromIndex === targetIndex - 1;
        const isRightOfPrev = !isLeft && fromIndex === targetIndex + 1;
        const isSame = fromIndex === targetIndex;
        if (isLeftOfNext || isRightOfPrev || isSame) {
          console.log("Skipping no-op move");
          return;
        }
      }

      // Remove the dragged clue from its source container array
      const [draggedClue] = fromContainer.clues.splice(fromIndex, 1);

      // Calculate insertion index in the target container
      let insertIndex = isLeft ? targetIndex : targetIndex + 1;

      // Adjust insert index if dragging within the same container and moving forward
      if (fromContainerId === targetContainerId && fromIndex < insertIndex) {
        insertIndex -= 1;
      }

      // Clamp insertIndex so it’s not out of bounds
      if (insertIndex > toContainer.clues.length) {
        insertIndex = toContainer.clues.length;
      }
      if (insertIndex < 0) {
        insertIndex = 0;
      }

      // Insert the dragged clue at the calculated position
      toContainer.clues.splice(insertIndex, 0, draggedClue);

      // Update the container reference if it changed
      if (fromContainer.uniqueID !== toContainer.uniqueID) {
        draggedClue.container = toContainer.uniqueID;
      }

      // Re-render the clues after moving
      renderClueSection();
    });

    // Find the clue-grid within the container
    const clueGrid = container.querySelector(".clue-grid");

    // Find the last child in the clue-grid, which is the "plus" button
    const plusButton = clueGrid.querySelector(".btn-plus");

    // Insert the new clue box before the last child (the "plus" button)
    clueGrid.insertBefore(clueBox, plusButton);
  }
}

class TextClue extends Clue {
  constructor(uniqueID, container, value, text) {
    super(uniqueID, container, value, "text"); // Pass 'text' as the type
    this.text = text; // Store the text specific to a text clue
  }

  createClueBox(container) {
    const clueBox = document.createElement("div");
    clueBox.classList.add("clue-box");

    clueBox.dataset.containerId = this.container;
    clueBox.dataset.clueId = this.uniqueID;
    clueBox.dataset.tooltip = this.text;

    const textClue = document.createElement("p");
    textClue.classList.add("text-clue");
    textClue.innerText = this.text;
    clueBox.appendChild(textClue);

    this.setupClueBoxEvents(clueBox, container);

    // Blue if there's a translated version of the clue
    if (translatedClues) {
      const hasTranslation = translatedClues.some((container) =>
        container.clues?.some((clue) => clue.uniqueID === this.uniqueID)
      );

      if (hasTranslation) {
        clueBox.classList.add("translated-blue");
      }
    }

    return clueBox;
  }
}

class ImageClue extends Clue {
  constructor(uniqueID, container, value, path, fullPath = null) {
    super(uniqueID, container, value, "image"); // Pass 'image' as the type
    this.path = path; // Store the image path
    this.fullPath = fullPath; // Optional, set later if not passed
  }

  createClueBox(container) {
    const clueBox = document.createElement("div");
    const imageClue = document.createElement("img");

    clueBox.dataset.containerId = this.container;
    clueBox.dataset.clueId = this.uniqueID;
    clueBox.dataset.tooltip = this.path;

    clueBox.classList.add("clue-box");
    imageClue.classList.add("image-clue");

    // imageClue.loading = "lazy";

    // // Lower resolution of image to a thumbnail
    // const thumbPath = await window.clueAPI.getThumbnailPath(this.fullPath);

    // // ✅ Use precomputed fullPath
    // imageClue.src = thumbPath;

    clueBox.appendChild(imageClue);

    this.setupClueBoxEvents(clueBox, container);

    // 🔥 Now asynchronously load real thumbnail and swap it in
    (async () => {
      const thumbPath = await window.clueAPI.getThumbnailPath(this.fullPath);
      imageClue.src = thumbPath;
    })();

    return clueBox;
  }
}
