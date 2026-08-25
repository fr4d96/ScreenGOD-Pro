/**
 * Main Application Controller for HA Linker
 * Coordinates all modules and handles business logic
 */

const App = {
  /**
   * Initialize the application
   */
  async init() {
    console.log('[App] Initializing HA Linker...');

    // Initialize UI
    window.HALinkerUI.init();

    // Load all data
    await this.loadAllData();

    // Check connection status
    this.updateConnectionStatus();

    // Setup event listeners
    this.setupEventListeners();

    console.log('[App] Initialization complete');
  },

  /**
   * Load all data from main process
   */
  async loadAllData() {
    const api = window.HALinkerAPI;
    const state = window.HALinkerState;

    try {
      // Load file name
      const fileName = await api.getFileName();
      window.HALinkerUI.setFileName(fileName);

      // Load entities
      const entities = await api.getEntities();
      state.setEntities(entities);

      // Debug entity domains
      if (entities.length > 0) {
        const domains = [...new Set(entities.map(e => e.domain).filter(d => d))];
        console.log('[App] Entity domains:', domains);
        console.log('[App] Sample entities:', entities.slice(0, 3));
      }

      // Load entity types
      const types = await api.getEntityTypes();
      state.setEntityTypes(types);

      // Load containers
      const containers = await api.getContainers();
      state.setContainers(containers);

      // Load existing links
      const links = await api.loadLinks();
      state.setLinks(links);
      
      if (links.length > 0) {
        this.renderLinks();
      }

    } catch (error) {
      console.error('[App] Error loading data:', error);
      window.HALinkerUI.showError('Failed to load data: ' + error.message);
    }
  },

  /**
   * Setup UI event listeners
   */
  setupEventListeners() {
    const ui = window.HALinkerUI;

    ui.elements.btnAdd.addEventListener('click', () => this.addLink());
    ui.elements.btnSave.addEventListener('click', () => this.saveLinks());
  },

  /**
   * Update connection status
   */
  updateConnectionStatus() {
    const connected = window.HALinkerState.isConnected();
    window.HALinkerUI.updateConnectionStatus(connected);
  },

  /**
   * Add a new link
   */
  addLink() {
    console.log('[App] Adding new link');
    console.log(window.HALinkerLinkRow.linkRow);

    if (window.HALinkerUI.elements.btnAdd.disabled) {
      window.HALinkerUI.showError('Cannot add links while disconnected from Home Assistant');
      return;
    }

    try {
      const linkRow = window.HALinkerLinkRow.create();
      window.HALinkerUI.addLinkRow(linkRow);
      console.log('[App] Link added successfully');
    } catch (error) {
      console.error('[App] Error adding link:', error);
      window.HALinkerUI.showError('Failed to add link: ' + error.message);
    }
  },

  /**
   * Save all links
   */
  async saveLinks() {
    console.log('[App] Saving links...');

    if (window.HALinkerUI.elements.btnSave.disabled) {
      window.HALinkerUI.showError('Cannot save while disconnected from Home Assistant');
      return;
    }

    try {
      const links = window.HALinkerState.getLinks();
      console.log('[App] Saving', links.length, 'links');

      const result = await window.HALinkerAPI.saveLinks(links);

      if (result.success !== false) {
        window.HALinkerUI.showSuccess('Configuration saved successfully!');
      } else {
        window.HALinkerUI.showError('Failed to save configuration');
      }
    } catch (error) {
      console.error('[App] Error saving links:', error);
      window.HALinkerUI.showError('Failed to save configuration: ' + error.message);
    }
  },

  /**
   * Render all links
   */
  renderLinks() {
    const links = window.HALinkerState.getLinks();
    window.HALinkerUI.clearLinks();

    if (links.length === 0) {
      window.HALinkerUI.showEmptyState();
      return;
    }

    links.forEach(link => {
      const linkRow = window.HALinkerLinkRow.create(link);
      window.HALinkerUI.addLinkRow(linkRow);
    });

    console.log('[App] Rendered', links.length, 'links');
  },

  /**
   * Reconnect to Home Assistant
   */
  async reconnect() {
    console.log('[App] Reconnecting...');
    window.HALinkerUI.elements.statusText.textContent = 'Reconnecting...';
    window.HALinkerUI.elements.statusDot.classList.remove('disconnected');
    
    await this.loadAllData();
    this.updateConnectionStatus();
  }
};

// Make app available globally
window.HALinkerApp = App;

// Initialize when DOM is ready
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => App.init());
} else {
  App.init();
}