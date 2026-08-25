/**
 * UI Controller for HA Linker
 * Manages UI state and user interactions
 */

const UI = {
  elements: {},

  /**
   * Initialize UI elements
   */
  init() {
    this.elements = {
      linksContainer: document.getElementById('linksContainer'),
      btnAdd: document.getElementById('btnAdd'),
      btnSave: document.getElementById('btnSave'),
      statusDot: document.getElementById('statusDot'),
      statusText: document.getElementById('statusText'),
      fileName: document.getElementById('fileName')
    };

    // Debug
    console.log('[UI] Elements initialized:', {
      linksContainer: !!this.elements.linksContainer,
      btnAdd: !!this.elements.btnAdd,
      btnSave: !!this.elements.btnSave,
      statusDot: !!this.elements.statusDot,
      statusText: !!this.elements.statusText
    });

    return this.elements;
  },

  /**
   * Update connection status
   */
  updateConnectionStatus(connected) {
    if (connected) {
      this.elements.statusDot.classList.remove('disconnected');
      this.elements.statusText.textContent = 'Connected to Home Assistant';
      this.enableUI();
    } else {
      this.elements.statusDot.classList.add('disconnected');
      this.elements.statusText.textContent = 'Disconnected - Click to reconnect';
      this.disableUI();
    }
  },

  /**
   * Enable UI controls
   */
  enableUI() {
    this.elements.btnAdd.disabled = false;
    this.elements.btnSave.disabled = false;
    this.elements.btnAdd.style.opacity = '1';
    this.elements.btnAdd.style.cursor = 'pointer';
    this.elements.btnSave.style.opacity = '1';
    this.elements.btnSave.style.cursor = 'pointer';
    
    const connectionStatus = document.querySelector('.connection-status');
    if (connectionStatus) {
      connectionStatus.style.cursor = 'default';
      connectionStatus.onclick = null;
    }
  },

  /**
   * Disable UI controls
   */
  disableUI() {
    this.elements.btnAdd.disabled = true;
    this.elements.btnSave.disabled = true;
    this.elements.btnAdd.style.opacity = '0.5';
    this.elements.btnAdd.style.cursor = 'not-allowed';
    this.elements.btnSave.style.opacity = '0.5';
    this.elements.btnSave.style.cursor = 'not-allowed';
    
    const connectionStatus = document.querySelector('.connection-status');
    if (connectionStatus) {
      connectionStatus.style.cursor = 'pointer';
      connectionStatus.onclick = () => window.HALinkerApp.reconnect();
    }
    
    this.showEmptyState('Cannot create links while disconnected from Home Assistant.<br><br>Click the status bar above to reconnect.');
  },

  /**
   * Set file name in UI
   */
  setFileName(name) {
    if (this.elements.fileName) {
      this.elements.fileName.textContent = name;
    }
  },

  /**
   * Show empty state message
   */
  showEmptyState(message = 'No links yet. Click + to add one.') {
    this.elements.linksContainer.innerHTML = `<div class="empty-state">${message}</div>`;
  },

  /**
   * Clear links container
   */
  clearLinks() {
    this.elements.linksContainer.innerHTML = '';
  },

  /**
   * Add link row to container
   */
  addLinkRow(linkRowElement) {
    if (this.elements.linksContainer.querySelector('.empty-state')) {
      this.elements.linksContainer.innerHTML = '';
    }
    this.elements.linksContainer.appendChild(linkRowElement);
  },

  /**
   * Show success message
   */
  showSuccess(message) {
    alert(message);
  },

  /**
   * Show error message
   */
  showError(message) {
    alert(message);
  }
};

window.HALinkerUI = UI;