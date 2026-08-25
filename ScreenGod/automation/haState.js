/**
 * State Management for HA Linker
 * Centralized state storage and access
 */

const state = {
  // Data
  allEntities: [],
  entityTypes: [],
  containers: [],
  links: [],
  
  // UI State
  linkIdCounter: 0,
  
  // Getters
  getAllEntities() {
    return this.allEntities;
  },
  
  getEntityTypes() {
    return this.entityTypes;
  },
  
  getContainers() {
    return this.containers;
  },
  
  getLinks() {
    return this.links;
  },
  
  getNextLinkId() {
    return this.linkIdCounter++;
  },
  
  // Setters
  setEntities(entities) {
    this.allEntities = entities;
    console.log(`[State] Loaded ${entities.length} entities`);
  },
  
  setEntityTypes(types) {
    this.entityTypes = types;
    console.log(`[State] Loaded ${types.length} entity types`);
  },
  
  setContainers(containers) {
    this.containers = containers;
    console.log(`[State] Loaded ${containers.length} containers`);
  },
  
  setLinks(links) {
    this.links = links;
    if (links.length > 0) {
      this.linkIdCounter = Math.max(...links.map(l => l.id)) + 1;
    }
    console.log(`[State] Loaded ${links.length} links`);
  },
  
  addLink(link) {
    this.links.push(link);
  },
  
  removeLink(id) {
    this.links = this.links.filter(l => l.id !== id);
  },
  
  updateLink(id, data) {
    const link = this.links.find(l => l.id === id);
    if (link) {
      Object.assign(link, data);
    }
  },
  
  // Utility
  getFilteredEntities(filterType) {
    if (filterType === 'all') {
      return this.allEntities;
    }
    return this.allEntities.filter(entity => entity.domain === filterType);
  },
  
  isConnected() {
    return this.allEntities.length > 5;
  }
};

// Make state available globally
window.HALinkerState = state;