/**
 * Link Row Component
 * Creates and manages individual automation link rows
 */

const LinkRow = {
  /**
   * Create a new link row element
   */
  create(link = null) {
    const state = window.HALinkerState;
    const id = link ? link.id : state.getNextLinkId();
    
    const linkData = {
      id,
      triggerEntityId: link?.triggerEntityId || '',
      triggerState: link?.triggerState || 'on',
      triggerFilter: link?.triggerFilter || 'all',
      hasCondition: link?.hasCondition || false,
      conditionEntityId: link?.conditionEntityId || '',
      conditionState: link?.conditionState || 'on',
      conditionFilter: link?.conditionFilter || 'all',
      action: link?.action || 'minimize',
      containerId: link?.containerId || ''
    };

    const row = document.createElement('div');
    row.className = 'link-row';
    row.dataset.linkId = id;
    row.innerHTML = this.buildHTML(linkData);

    this.attachEventListeners(row, id);

    if (!link) {
      state.addLink(linkData);
    }

    return row;
  },

  /**
   * Build HTML for link row
   */
  buildHTML(linkData) {
    const state = window.HALinkerState;
    
    // Get filtered entities
    const triggerEntities = state.getFilteredEntities(linkData.triggerFilter);
    const conditionEntities = state.getFilteredEntities(linkData.conditionFilter);
    
    // Get possible states
    const triggerEntity = state.getAllEntities().find(e => e.id === linkData.triggerEntityId);
    const triggerStates = triggerEntity?.possibleStates || ['on', 'off'];
    
    const conditionEntity = state.getAllEntities().find(e => e.id === linkData.conditionEntityId);
    const conditionStates = conditionEntity?.possibleStates || ['on', 'off'];

    return `
      <div class="row-section">
        <div class="section-title">🎯 Trigger</div>
        <div class="type-filter">
          <label class="label">Filter:</label>
          <select class="trigger-type-filter">
            ${this.buildTypeOptions(linkData.triggerFilter)}
          </select>
        </div>
        <div class="select-wrapper">
          <label class="label">Entity</label>
          <select class="trigger-entity-select">
            ${this.buildEntityOptions(triggerEntities, linkData.triggerEntityId)}
          </select>
        </div>
        <div class="select-wrapper">
          <label class="label">When State Becomes</label>
          <select class="trigger-state-select">
            ${this.buildStateOptions(triggerStates, linkData.triggerState)}
          </select>
        </div>
      </div>

      <div class="condition-toggle">
        <input type="checkbox" class="condition-checkbox" ${linkData.hasCondition ? 'checked' : ''}>
        <label>Add Condition (IF statement)</label>
      </div>

      <div class="condition-section ${linkData.hasCondition ? 'active' : ''}">
        <div class="row-section">
          <div class="section-title">✓ Condition (Optional)</div>
          <div class="type-filter">
            <label class="label">Filter:</label>
            <select class="condition-type-filter">
              ${this.buildTypeOptions(linkData.conditionFilter)}
            </select>
          </div>
          <div class="select-wrapper">
            <label class="label">Entity to Check</label>
            <select class="condition-entity-select">
              ${this.buildEntityOptions(conditionEntities, linkData.conditionEntityId)}
            </select>
          </div>
          <div class="select-wrapper">
            <label class="label">Must Be in State</label>
            <select class="condition-state-select">
              ${this.buildStateOptions(conditionStates, linkData.conditionState)}
            </select>
          </div>
        </div>
      </div>

      <div class="row-section">
        <div class="section-title">⚡ Action</div>
        <div class="select-wrapper">
          <label class="label">Action</label>
          <select class="action-select">
            <option value="minimize" ${linkData.action === 'minimize' ? 'selected' : ''}>Minimize</option>
            <option value="maximize" ${linkData.action === 'maximize' ? 'selected' : ''}>Maximize</option>
            <option value="toggle" ${linkData.action === 'toggle' ? 'selected' : ''}>Toggle</option>
          </select>
        </div>
        <div class="select-wrapper">
          <label class="label">Container</label>
          <select class="container-select">
            ${this.buildContainerOptions(linkData.containerId)}
          </select>
        </div>
        <button class="btn-delete" title="Delete">×</button>
      </div>
    `;
  },

  /**
   * Build entity type options
   */
  buildTypeOptions(selectedType) {
    const types = window.HALinkerState.getEntityTypes();
    return types.map(type => 
      `<option value="${type.id}" ${type.id === selectedType ? 'selected' : ''}>${type.name}</option>`
    ).join('');
  },

  /**
   * Build entity options
   */
  buildEntityOptions(entities, selectedId) {
    let options = '<option value="">Select Entity...</option>';
    
    entities.forEach(e => {
      const selected = e.id === selectedId ? 'selected' : '';
      options += `<option value="${e.id}" ${selected}>${e.name}</option>`;
    });
    
    // Preserve selected entity if not in filtered list
    if (selectedId && !entities.find(e => e.id === selectedId)) {
      const entity = window.HALinkerState.getAllEntities().find(e => e.id === selectedId);
      if (entity) {
        options += `<option value="${entity.id}" selected>${entity.name} ✓</option>`;
      }
    }
    
    return options;
  },

  /**
   * Build state options
   */
  buildStateOptions(states, selectedState) {
    return states.map(state => 
      `<option value="${state}" ${state === selectedState ? 'selected' : ''}>${state}</option>`
    ).join('');
  },

  /**
   * Build container options
   */
  buildContainerOptions(selectedId) {
    const containers = window.HALinkerState.getContainers();
    let options = '<option value="">Select Container...</option>';
    
    containers.forEach(c => {
      const selected = c.id === selectedId ? 'selected' : '';
      options += `<option value="${c.id}" ${selected}>${c.name}</option>`;
    });
    
    return options;
  },

  /**
   * Attach event listeners to row elements
   */
  attachEventListeners(row, id) {
    const state = window.HALinkerState;
    
    // Get elements
    const deleteBtn = row.querySelector('.btn-delete');
    const triggerTypeFilter = row.querySelector('.trigger-type-filter');
    const triggerEntitySelect = row.querySelector('.trigger-entity-select');
    const triggerStateSelect = row.querySelector('.trigger-state-select');
    const conditionCheckbox = row.querySelector('.condition-checkbox');
    const conditionSection = row.querySelector('.condition-section');
    const conditionTypeFilter = row.querySelector('.condition-type-filter');
    const conditionEntitySelect = row.querySelector('.condition-entity-select');
    const conditionStateSelect = row.querySelector('.condition-state-select');
    const actionSelect = row.querySelector('.action-select');
    const containerSelect = row.querySelector('.container-select');

    // Delete button
    deleteBtn.addEventListener('click', () => {
      state.removeLink(id);
      row.remove();
      if (state.getLinks().length === 0) {
        window.HALinkerUI.showEmptyState();
      }
    });

    // Trigger type filter
    triggerTypeFilter.addEventListener('change', () => {
      const filteredEntities = state.getFilteredEntities(triggerTypeFilter.value);
      triggerEntitySelect.innerHTML = this.buildEntityOptions(filteredEntities, '');
      this.updateLinkData(row, id);
    });

    // Trigger entity change
    triggerEntitySelect.addEventListener('change', () => {
      const selectedEntity = state.getAllEntities().find(e => e.id === triggerEntitySelect.value);
      if (selectedEntity?.possibleStates) {
        triggerStateSelect.innerHTML = this.buildStateOptions(selectedEntity.possibleStates, selectedEntity.possibleStates[0]);
      }
      this.updateLinkData(row, id);
    });

    // Condition type filter
    conditionTypeFilter.addEventListener('change', () => {
      const filteredEntities = state.getFilteredEntities(conditionTypeFilter.value);
      conditionEntitySelect.innerHTML = this.buildEntityOptions(filteredEntities, '');
      this.updateLinkData(row, id);
    });

    // Condition entity change
    conditionEntitySelect.addEventListener('change', () => {
      const selectedEntity = state.getAllEntities().find(e => e.id === conditionEntitySelect.value);
      if (selectedEntity?.possibleStates) {
        conditionStateSelect.innerHTML = this.buildStateOptions(selectedEntity.possibleStates, selectedEntity.possibleStates[0]);
      }
      this.updateLinkData(row, id);
    });

    // Condition toggle
    conditionCheckbox.addEventListener('change', () => {
      if (conditionCheckbox.checked) {
        conditionSection.classList.add('active');
      } else {
        conditionSection.classList.remove('active');
      }
      this.updateLinkData(row, id);
    });

    // All other selects
    [triggerStateSelect, conditionStateSelect, actionSelect, containerSelect].forEach(element => {
      element.addEventListener('change', () => this.updateLinkData(row, id));
    });
  },

  /**
   * Update link data in state
   */
  updateLinkData(row, id) {
    const data = {
      triggerEntityId: row.querySelector('.trigger-entity-select').value,
      triggerState: row.querySelector('.trigger-state-select').value,
      triggerFilter: row.querySelector('.trigger-type-filter').value,
      hasCondition: row.querySelector('.condition-checkbox').checked,
      conditionEntityId: row.querySelector('.condition-entity-select').value,
      conditionState: row.querySelector('.condition-state-select').value,
      conditionFilter: row.querySelector('.condition-type-filter').value,
      action: row.querySelector('.action-select').value,
      containerId: row.querySelector('.container-select').value
    };

    window.HALinkerState.updateLink(id, data);
  }
};

window.HALinkerLinkRow = LinkRow;