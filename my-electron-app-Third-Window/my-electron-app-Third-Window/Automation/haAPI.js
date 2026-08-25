/**
 * API Layer for HA Linker
 * Handles all communication with main process
 */

const API = {
  /**
   * Load HA links from file
   */
  async loadLinks() {
    if (!window.electronAPI?.loadHALinks) return [];
    
    try {
      const links = await window.electronAPI.loadHALinks();
      console.log('[API] Links loaded:', links);
      return links || [];
    } catch (err) {
      console.error('[API] Failed to load links:', err);
      throw err;
    }
  },

  /**
   * Save HA links to file
   */
  async saveLinks(links) {
    if (!window.electronAPI?.saveHALinks) {
      console.warn('[API] saveHALinks not available, using localStorage');
      localStorage.setItem('haLinks', JSON.stringify(links));
      return { success: true };
    }
    
    try {
      const result = await window.electronAPI.saveHALinks(links);
      console.log('[API] Links saved:', result);
      return result;
    } catch (err) {
      console.error('[API] Failed to save links:', err);
      throw err;
    }
  },

  /**
   * Get Home Assistant entities
   */
  async getEntities() {
    if (!window.electronAPI?.getHAEntities) return [];
    
    try {
      const entities = await window.electronAPI.getHAEntities();
      console.log('[API] Entities loaded:', entities.length);
      return entities || [];
    } catch (err) {
      console.error('[API] Failed to load entities:', err);
      throw err;
    }
  },

  /**
   * Get entity types/domains
   */
  async getEntityTypes() {
    if (!window.electronAPI?.getHAAreas) return [{ id: 'all', name: 'All Entities' }];
    
    try {
      const types = await window.electronAPI.getHAAreas();
      console.log('[API] Entity types loaded:', types.length);
      return types || [];
    } catch (err) {
      console.error('[API] Failed to load entity types:', err);
      return [{ id: 'all', name: 'All Entities' }];
    }
  },

  /**
   * Get containers
   */
  async getContainers() {
    if (!window.electronAPI?.getContainers) return [];
    
    try {
      const containers = await window.electronAPI.getContainers();
      console.log('[API] Containers loaded:', containers.length);
      return containers || [];
    } catch (err) {
      console.error('[API] Failed to load containers:', err);
      throw err;
    }
  },

  /**
   * Get current HA links file name
   */
  async getFileName() {
    if (!window.electronAPI?.getHALinksFile) return 'ha-links.json';
    
    try {
      const fileName = await window.electronAPI.getHALinksFile();
      return fileName;
    } catch (err) {
      console.error('[API] Failed to get file name:', err);
      return 'ha-links.json';
    }
  }
};

window.HALinkerAPI = API;