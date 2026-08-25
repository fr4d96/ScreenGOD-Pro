/**
 * Home Assistant Automation Handler
 * Manages automation links and executes actions based on HA state changes
 */

class AutomationHandler {
  constructor(haClient, mainWindow) {
    this.haClient = haClient;
    this.mainWindow = mainWindow;
    this.links = [];
    this.isListening = false;
    this.stateCache = new Map(); // Cache entity states for faster lookups
  }

  /**
   * Load automation links from configuration
   * @param {Array} links - Array of automation link objects
   */
  loadLinks(links) {
    this.links = links;
    console.log(`[AutomationHandler] Loaded ${links.length} automation links`);
    
    // Log each link for debugging
    links.forEach((link, index) => {
      console.log(`[AutomationHandler] Link ${index + 1}:`, {
        trigger: `${link.triggerEntityId} → ${link.triggerState}`,
        condition: link.hasCondition ? `${link.conditionEntityId} = ${link.conditionState}` : 'none',
        action: `${link.action} ${link.containerId}`
      });
    });
  }

  /**
   * Start listening to Home Assistant events
   */
  startListening() {
    if (this.isListening) {
      console.log('[AutomationHandler] Already listening');
      return;
    }

    if (!this.haClient || !this.haClient.isAuthenticated) {
      console.error('[AutomationHandler] HA Client not authenticated');
      return;
    }

    this.haClient.on('event', (event) => this.handleEvent(event));
    this.isListening = true;
    console.log('[AutomationHandler] Started listening to HA events');
    
    // Populate initial state cache
    this.refreshStateCache();
  }

  /**
   * Stop listening to Home Assistant events
   */
  stopListening() {
    this.isListening = false;
    console.log('[AutomationHandler] Stopped listening to HA events');
  }

  /**
   * Refresh the state cache from Home Assistant
   */
  async refreshStateCache() {
    try {
      const states = await this.haClient.getStates();
      this.stateCache.clear();
      
      states.forEach(state => {
        this.stateCache.set(state.entity_id, state.state);
      });
      
      console.log(`[AutomationHandler] State cache refreshed with ${this.stateCache.size} entities`);
    } catch (error) {
      console.error('[AutomationHandler] Error refreshing state cache:', error);
    }
  }

  /**
   * Handle incoming Home Assistant event
   * @param {Object} event - HA event object
   */
  async handleEvent(event) {
    // Only process state_changed events
    if (event.event_type !== 'state_changed') {
      return;
    }

    const { entity_id, new_state, old_state } = event.data;
    
    // Update cache with new state
    this.stateCache.set(entity_id, new_state.state);

    // Find all links that match this trigger entity
    const matchingLinks = this.links.filter(link => link.triggerEntityId === entity_id);

    if (matchingLinks.length === 0) {
      return; // No links configured for this entity
    }

    // Process each matching link
    for (const link of matchingLinks) {
      await this.processLink(link, entity_id, new_state, old_state);
    }
  }

  /**
   * Process a single automation link
   * @param {Object} link - Automation link configuration
   * @param {String} entityId - Entity that triggered the event
   * @param {Object} newState - New state of the entity
   * @param {Object} oldState - Previous state of the entity
   */
  async processLink(link, entityId, newState, oldState) {
    try {
      const startTime = Date.now();
      
      // Step 1: Check if trigger state matches
      const triggerMatches = this.checkTrigger(link, newState, oldState);
      
      if (!triggerMatches) {
        return; // Trigger condition not met
      }

      console.log(`[AutomationHandler] ✓ Trigger matched: ${entityId} became ${link.triggerState}`);

      // Step 2: Check condition if it exists (using cache for speed)
      if (link.hasCondition && link.conditionEntityId) {
        const conditionMet = this.checkConditionFast(link);
        
        if (!conditionMet) {
          console.log(`[AutomationHandler] ✗ Condition not met, skipping action`);
          return;
        }

        console.log(`[AutomationHandler] ✓ Condition met: ${link.conditionEntityId} is ${link.conditionState}`);
      }

      // Step 3: Execute action
      this.executeAction(link);
      
      const elapsed = Date.now() - startTime;
      console.log(`[AutomationHandler] ⚡ Action executed in ${elapsed}ms`);

    } catch (error) {
      console.error('[AutomationHandler] Error processing link:', error);
    }
  }

  /**
   * Check if trigger conditions are met
   * @param {Object} link - Automation link
   * @param {Object} newState - New state
   * @param {Object} oldState - Old state
   * @returns {Boolean} True if trigger matches
   */
  checkTrigger(link, newState, oldState) {
    // Check if state actually changed to the trigger state
    const stateChanged = newState.state === link.triggerState;
    const wasNotInStateBefore = oldState?.state !== link.triggerState;

    return stateChanged && wasNotInStateBefore;
  }

  /**
   * Check condition using cached state (FAST)
   * @param {Object} link - Automation link
   * @returns {Boolean} True if condition is met
   */
  checkConditionFast(link) {
    const cachedState = this.stateCache.get(link.conditionEntityId);
    
    if (cachedState === undefined) {
      console.warn(`[AutomationHandler] Condition entity not in cache: ${link.conditionEntityId}`);
      return false;
    }

    const matches = cachedState === link.conditionState;
    console.log(`[AutomationHandler] Condition check (cached): ${link.conditionEntityId} is ${cachedState}, expected ${link.conditionState} = ${matches}`);
    
    return matches;
  }

  /**
   * Check if condition is met (SLOW - fetches from HA)
   * @param {Object} link - Automation link
   * @returns {Promise<Boolean>} True if condition is met
   */
  async checkCondition(link) {
    try {
      // Get current states from Home Assistant
      const states = await this.haClient.getStates();
      
      // Find the condition entity
      const conditionEntity = states.find(s => s.entity_id === link.conditionEntityId);

      if (!conditionEntity) {
        console.warn(`[AutomationHandler] Condition entity not found: ${link.conditionEntityId}`);
        return false;
      }

      // Check if condition state matches
      const matches = conditionEntity.state === link.conditionState;
      
      console.log(`[AutomationHandler] Condition check: ${link.conditionEntityId} is ${conditionEntity.state}, expected ${link.conditionState} = ${matches}`);
      
      return matches;

    } catch (error) {
      console.error('[AutomationHandler] Error checking condition:', error);
      return false;
    }
  }

  /**
   * Execute the automation action
   * @param {Object} link - Automation link
   */
  executeAction(link) {
    if (!this.mainWindow || !this.mainWindow.webContents) {
      console.error('[AutomationHandler] Main window not available');
      return;
    }

    console.log(`[AutomationHandler] ⚡ Executing action: ${link.action} on ${link.containerId}`);

    // Send IPC message to renderer process based on action
    switch (link.action) {
      case 'minimize':
        this.mainWindow.webContents.send('do-minimize-container', link.containerId);
        break;

      case 'maximize':
        this.mainWindow.webContents.send('do-maximize-container', link.containerId);
        break;

      case 'toggle':
        this.mainWindow.webContents.send('do-toggle-container', link.containerId);
        break;

      default:
        console.warn(`[AutomationHandler] Unknown action: ${link.action}`);
    }
  }

  /**
   * Reload links from configuration file
   * @param {Array} newLinks - New array of automation links
   */
  reloadLinks(newLinks) {
    console.log('[AutomationHandler] Reloading automation links...');
    this.loadLinks(newLinks);
  }

  /**
   * Get current automation statistics
   * @returns {Object} Statistics object
   */
  getStats() {
    return {
      totalLinks: this.links.length,
      linksWithConditions: this.links.filter(l => l.hasCondition).length,
      isListening: this.isListening,
      uniqueTriggers: [...new Set(this.links.map(l => l.triggerEntityId))].length,
      cachedStates: this.stateCache.size
    };
  }

  /**
   * Load automation links from configuration
   * @param {Array} links - Array of automation link objects
   */
  loadLinks(links) {
    this.links = links;
    console.log(`[AutomationHandler] Loaded ${links.length} automation links`);
    
    // Log each link for debugging
    links.forEach((link, index) => {
      console.log(`[AutomationHandler] Link ${index + 1}:`, {
        trigger: `${link.triggerEntityId} → ${link.triggerState}`,
        condition: link.hasCondition ? `${link.conditionEntityId} = ${link.conditionState}` : 'none',
        action: `${link.action} ${link.containerId}`
      });
    });
  }

  /**
   * Start listening to Home Assistant events
   */
  startListening() {
    if (this.isListening) {
      console.log('[AutomationHandler] Already listening');
      return;
    }

    if (!this.haClient || !this.haClient.isAuthenticated) {
      console.error('[AutomationHandler] HA Client not authenticated');
      return;
    }

    this.haClient.on('event', (event) => this.handleEvent(event));
    this.isListening = true;
    console.log('[AutomationHandler] Started listening to HA events');
  }

  /**
   * Stop listening to Home Assistant events
   */
  stopListening() {
    this.isListening = false;
    console.log('[AutomationHandler] Stopped listening to HA events');
  }

  /**
   * Handle incoming Home Assistant event
   * @param {Object} event - HA event object
   */
  async handleEvent(event) {
    // Only process state_changed events
    if (event.event_type !== 'state_changed') {
      return;
    }

    const { entity_id, new_state, old_state } = event.data;

    // Find all links that match this trigger entity
    const matchingLinks = this.links.filter(link => link.triggerEntityId === entity_id);

    if (matchingLinks.length === 0) {
      return; // No links configured for this entity
    }

    // Process each matching link
    for (const link of matchingLinks) {
      await this.processLink(link, entity_id, new_state, old_state);
    }
  }

  /**
   * Process a single automation link
   * @param {Object} link - Automation link configuration
   * @param {String} entityId - Entity that triggered the event
   * @param {Object} newState - New state of the entity
   * @param {Object} oldState - Previous state of the entity
   */
  async processLink(link, entityId, newState, oldState) {
    try {
      // Step 1: Check if trigger state matches
      const triggerMatches = this.checkTrigger(link, newState, oldState);
      
      if (!triggerMatches) {
        return; // Trigger condition not met
      }

      console.log(`[AutomationHandler] ✓ Trigger matched: ${entityId} became ${link.triggerState}`);

      // Step 2: Check condition if it exists
      if (link.hasCondition && link.conditionEntityId) {
        const conditionMet = await this.checkCondition(link);
        
        if (!conditionMet) {
          console.log(`[AutomationHandler] ✗ Condition not met, skipping action`);
          return;
        }

        console.log(`[AutomationHandler] ✓ Condition met: ${link.conditionEntityId} is ${link.conditionState}`);
      }

      // Step 3: Execute action
      this.executeAction(link);

    } catch (error) {
      console.error('[AutomationHandler] Error processing link:', error);
    }
  }

  /**
   * Check if trigger conditions are met
   * @param {Object} link - Automation link
   * @param {Object} newState - New state
   * @param {Object} oldState - Old state
   * @returns {Boolean} True if trigger matches
   */
  checkTrigger(link, newState, oldState) {
    // Check if state actually changed to the trigger state
    const stateChanged = newState.state === link.triggerState;
    const wasNotInStateBefore = oldState?.state !== link.triggerState;

    return stateChanged && wasNotInStateBefore;
  }

  /**
   * Check if condition is met
   * @param {Object} link - Automation link
   * @returns {Promise<Boolean>} True if condition is met
   */
  async checkCondition(link) {
    try {
      // Get current states from Home Assistant
      const states = await this.haClient.getStates();
      
      // Find the condition entity
      const conditionEntity = states.find(s => s.entity_id === link.conditionEntityId);

      if (!conditionEntity) {
        console.warn(`[AutomationHandler] Condition entity not found: ${link.conditionEntityId}`);
        return false;
      }

      // Check if condition state matches
      const matches = conditionEntity.state === link.conditionState;
      
      console.log(`[AutomationHandler] Condition check: ${link.conditionEntityId} is ${conditionEntity.state}, expected ${link.conditionState} = ${matches}`);
      
      return matches;

    } catch (error) {
      console.error('[AutomationHandler] Error checking condition:', error);
      return false;
    }
  }

  /**
   * Execute the automation action
   * @param {Object} link - Automation link
   */
  executeAction(link) {
    if (!this.mainWindow || !this.mainWindow.webContents) {
      console.error('[AutomationHandler] Main window not available');
      return;
    }

    console.log(`[AutomationHandler] ⚡ Executing action: ${link.action} on ${link.containerId}`);

    // Send IPC message to renderer process based on action
    switch (link.action) {
      case 'minimize':
        this.mainWindow.webContents.send('do-minimize-container', link.containerId);
        break;

      case 'maximize':
        this.mainWindow.webContents.send('do-maximize-container', link.containerId);
        break;

      case 'toggle':
        this.mainWindow.webContents.send('do-toggle-container', link.containerId);
        break;

      default:
        console.warn(`[AutomationHandler] Unknown action: ${link.action}`);
    }
  }

  /**
   * Reload links from configuration file
   * @param {Array} newLinks - New array of automation links
   */
  reloadLinks(newLinks) {
    console.log('[AutomationHandler] Reloading automation links...');
    this.loadLinks(newLinks);
  }

  /**
   * Get current automation statistics
   * @returns {Object} Statistics object
   */
  getStats() {
    return {
      totalLinks: this.links.length,
      linksWithConditions: this.links.filter(l => l.hasCondition).length,
      isListening: this.isListening,
      uniqueTriggers: [...new Set(this.links.map(l => l.triggerEntityId))].length
    };
  }
}

module.exports = AutomationHandler;