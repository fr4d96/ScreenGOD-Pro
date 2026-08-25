// Mock data - will be replaced with actual data from your app
let entities = [];
let allEntities = []; // Store all entities
let entityTypes = []; // Store entity types/domains
let containers = [];
let links = [];
let linkIdCounter = 0;

const linksContainer = document.getElementById('linksContainer');
const btnAdd = document.getElementById('btnAdd');
const btnSave = document.getElementById('btnSave');
const statusDot = document.getElementById('statusDot');
const statusText = document.getElementById('statusText');

// Debug: Check if elements are found
console.log('Elements found:', {
  linksContainer: !!linksContainer,
  btnAdd: !!btnAdd,
  btnSave: !!btnSave,
  statusDot: !!statusDot,
  statusText: !!statusText
});

// Initialize - load data if available
async function init() {
  console.log('Initializing HA Linker...');
  console.log('electronAPI available:', !!window.electronAPI);
  
  // Load and display current file name
  if (window.electronAPI && window.electronAPI.getHALinksFile) {
    try {
      const fileName = await window.electronAPI.getHALinksFile();
      const fileNameElement = document.getElementById('fileName');
      if (fileNameElement) {
        fileNameElement.textContent = fileName;
      }
    } catch (err) {
      console.error('Failed to get HA links file name:', err);
    }
  }
  
  // Try to load existing links
  if (window.electronAPI && window.electronAPI.loadHALinks) {
    try {
      console.log('Loading saved links...');
      const savedLinks = await window.electronAPI.loadHALinks();
      console.log('Saved links loaded:', savedLinks);
      if (savedLinks && savedLinks.length > 0) {
        links = savedLinks;
        linkIdCounter = Math.max(...links.map(l => l.id)) + 1;
        renderLinks();
      }
    } catch (err) {
      console.error('Failed to load links:', err);
      alert('Failed to load saved links: ' + err.message);
    }
  } else {
    console.warn('loadHALinks not available in electronAPI');
  }

  // Try to load entities from Home Assistant
  if (window.electronAPI && window.electronAPI.getHAEntities) {
    try {
      console.log('Loading HA entities...');
      const haEntities = await window.electronAPI.getHAEntities();
      console.log('HA entities loaded:', haEntities);
      if (haEntities && haEntities.length > 0) {
        allEntities = haEntities; // Store all entities
        entities = haEntities; // Initially show all
        console.log(`Loaded ${entities.length} entities from HA`);
        
        // Debug: Show what domain values we have
        const domainValues = [...new Set(haEntities.map(e => e.domain).filter(d => d))];
        console.log('Unique domain values in entities:', domainValues);
        console.log('Sample entities with domains:', haEntities.slice(0, 5).map(e => ({
          id: e.id,
          name: e.name,
          domain: e.domain
        })));
      } else {
        console.warn('No entities returned from Home Assistant');
      }
    } catch (err) {
      console.error('Failed to load HA entities:', err);
      alert('Failed to load Home Assistant entities: ' + err.message);
    }
  } else {
    console.warn('getHAEntities not available in electronAPI');
  }

  // Try to load entity types from Home Assistant
  if (window.electronAPI && window.electronAPI.getHAAreas) {
    try {
      console.log('Loading HA entity types...');
      const haTypes = await window.electronAPI.getHAAreas();
      console.log('HA entity types loaded:', haTypes);
      if (haTypes && haTypes.length > 0) {
        entityTypes = haTypes;
        console.log('Entity types available:', entityTypes);
        console.log(`Loaded ${entityTypes.length} entity types from HA`);
      }
    } catch (err) {
      console.error('Failed to load HA entity types:', err);
    }
  } else {
    console.warn('getHAAreas not available in electronAPI');
  }

  // Try to load containers
  if (window.electronAPI && window.electronAPI.getContainers) {
    try {
      console.log('Loading containers...');
      const appContainers = await window.electronAPI.getContainers();
      console.log('Containers loaded:', appContainers);
      if (appContainers && appContainers.length > 0) {
        containers = appContainers;
        console.log(`Loaded ${containers.length} containers`);
      } else {
        console.warn('No containers returned');
      }
    } catch (err) {
      console.error('Failed to load containers:', err);
      alert('Failed to load containers: ' + err.message);
    }
  } else {
    console.warn('getContainers not available in electronAPI');
  }

  // Check connection status
  checkConnectionStatus();
  console.log('Initialization complete');
  console.log('Final state - Entities:', allEntities.length, 'Containers:', containers.length);
}

function checkConnectionStatus() {
  // Check if we actually have entities loaded (indicates HA connection)
  const connected = allEntities.length > 5;
  
  if (connected) {
    statusDot.classList.remove('disconnected');
    statusText.textContent = 'Connected to Home Assistant';
    enableUI();
  } else {
    statusDot.classList.add('disconnected');
    statusText.textContent = 'Disconnected - Click to reconnect';
    disableUI();
  }
}

function getFilteredEntities(filterType) {
  if (filterType === 'all') {
    return allEntities;
  } else {
    return allEntities.filter(entity => entity.domain === filterType);
  }
}

function enableUI() {
  btnAdd.disabled = false;
  btnSave.disabled = false;
  btnAdd.style.opacity = '1';
  btnAdd.style.cursor = 'pointer';
  btnSave.style.opacity = '1';
  btnSave.style.cursor = 'pointer';
  
  const connectionStatus = document.querySelector('.connection-status');
  connectionStatus.style.cursor = 'default';
  connectionStatus.onclick = null;
}

function disableUI() {
  btnAdd.disabled = true;
  btnSave.disabled = true;
  btnAdd.style.opacity = '0.5';
  btnAdd.style.cursor = 'not-allowed';
  btnSave.style.opacity = '0.5';
  btnSave.style.cursor = 'not-allowed';
  
  const connectionStatus = document.querySelector('.connection-status');
  connectionStatus.style.cursor = 'pointer';
  connectionStatus.onclick = refreshConnection;
  
  linksContainer.innerHTML = '<div class="empty-state">Cannot create links while disconnected from Home Assistant.<br><br>Click the status bar above to reconnect.</div>';
}

async function refreshConnection() {
  statusText.textContent = 'Reconnecting...';
  statusDot.classList.remove('disconnected');
  await init();
}

function createLinkRow(link = null) {
  const id = link ? link.id : linkIdCounter++;
  const triggerEntityId = link ? link.triggerEntityId : '';
  const triggerState = link ? link.triggerState : 'on';
  const triggerFilter = link ? link.triggerFilter : 'all';
  const hasCondition = link ? link.hasCondition : false;
  const conditionEntityId = link ? link.conditionEntityId : '';
  const conditionState = link ? link.conditionState : 'on';
  const conditionFilter = link ? link.conditionFilter : 'all';
  const action = link ? link.action : 'minimize';
  const containerId = link ? link.containerId : '';

  const row = document.createElement('div');
  row.className = 'link-row';
  row.dataset.linkId = id;

  // Get filtered entities for trigger
  let triggerEntities = getFilteredEntities(triggerFilter);
  const triggerEntity = allEntities.find(e => e.id === triggerEntityId);
  const triggerStates = triggerEntity?.possibleStates || ['on', 'off'];
  
  // Get filtered entities for condition
  let conditionEntities = getFilteredEntities(conditionFilter);
  const conditionEntity = allEntities.find(e => e.id === conditionEntityId);
  const conditionStates = conditionEntity?.possibleStates || ['on', 'off'];
  
  // Build entity options with selected entity preserved
  const buildEntityOptions = (entities, selectedId) => {
    let options = '<option value="">Select Entity...</option>';
    
    entities.forEach(e => {
      const selected = e.id === selectedId ? 'selected' : '';
      options += `<option value="${e.id}" ${selected}>${e.name}</option>`;
    });
    
    // If selected entity not in filtered list, add it
    if (selectedId && !entities.find(e => e.id === selectedId)) {
      const entity = allEntities.find(e => e.id === selectedId);
      if (entity) {
        options += `<option value="${entity.id}" selected>${entity.name} ✓</option>`;
      }
    }
    
    return options;
  };

  row.innerHTML = `
    <div class="row-section">
      <div class="section-title">🎯 Trigger</div>
      <div class="type-filter">
        <label class="label">Filter:</label>
        <select class="trigger-type-filter">
          ${entityTypes.map(type => `<option value="${type.id}" ${type.id === triggerFilter ? 'selected' : ''}>${type.name}</option>`).join('')}
        </select>
      </div>
      <div class="select-wrapper">
        <label class="label">Entity</label>
        <select class="trigger-entity-select">
          ${buildEntityOptions(triggerEntities, triggerEntityId)}
        </select>
      </div>
      <div class="select-wrapper">
        <label class="label">When State Becomes</label>
        <select class="trigger-state-select">
          ${triggerStates.map(state => `<option value="${state}" ${state === triggerState ? 'selected' : ''}>${state}</option>`).join('')}
        </select>
      </div>
    </div>

    <div class="condition-toggle">
      <input type="checkbox" class="condition-checkbox" ${hasCondition ? 'checked' : ''}>
      <label>Add Condition (IF statement)</label>
    </div>

    <div class="condition-section ${hasCondition ? 'active' : ''}">
      <div class="row-section">
        <div class="section-title">✓ Condition (Optional)</div>
        <div class="type-filter">
          <label class="label">Filter:</label>
          <select class="condition-type-filter">
            ${entityTypes.map(type => `<option value="${type.id}" ${type.id === conditionFilter ? 'selected' : ''}>${type.name}</option>`).join('')}
          </select>
        </div>
        <div class="select-wrapper">
          <label class="label">Entity to Check</label>
          <select class="condition-entity-select">
            ${buildEntityOptions(conditionEntities, conditionEntityId)}
          </select>
        </div>
        <div class="select-wrapper">
          <label class="label">Must Be in State</label>
          <select class="condition-state-select">
            ${conditionStates.map(state => `<option value="${state}" ${state === conditionState ? 'selected' : ''}>${state}</option>`).join('')}
          </select>
        </div>
      </div>
    </div>

    <div class="row-section">
      <div class="section-title">⚡ Action</div>
      <div class="select-wrapper">
        <label class="label">Action</label>
        <select class="action-select">
          <option value="minimize" ${action === 'minimize' ? 'selected' : ''}>Minimize</option>
          <option value="maximize" ${action === 'maximize' ? 'selected' : ''}>Maximize</option>
          <option value="toggle" ${action === 'toggle' ? 'selected' : ''}>Toggle</option>
        </select>
      </div>
      <div class="select-wrapper">
        <label class="label">Container</label>
        <select class="container-select">
          <option value="">Select Container...</option>
          ${containers.map(c => `<option value="${c.id}" ${c.id === containerId ? 'selected' : ''}>${c.name}</option>`).join('')}
        </select>
      </div>
      <button class="btn-delete" title="Delete">×</button>
    </div>
  `;

  // Get all interactive elements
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

  // Delete functionality
  deleteBtn.addEventListener('click', () => {
    links = links.filter(l => l.id !== id);
    row.remove();
    if (links.length === 0) {
      showEmptyState();
    }
  });

  // When trigger type filter changes, update entity dropdown
  triggerTypeFilter.addEventListener('change', () => {
    const filterType = triggerTypeFilter.value;
    const filteredEntities = getFilteredEntities(filterType);
    triggerEntitySelect.innerHTML = buildEntityOptions(filteredEntities, '');
    updateLinkData();
  });

  // When trigger entity changes, update the state dropdown
  triggerEntitySelect.addEventListener('change', () => {
    const selectedEntity = allEntities.find(e => e.id === triggerEntitySelect.value);
    
    if (selectedEntity && selectedEntity.possibleStates) {
      triggerStateSelect.innerHTML = selectedEntity.possibleStates
        .map(state => `<option value="${state}">${state}</option>`)
        .join('');
    } else {
      triggerStateSelect.innerHTML = '<option value="on">on</option><option value="off">off</option>';
    }
    updateLinkData();
  });

  // When condition type filter changes, update entity dropdown
  conditionTypeFilter.addEventListener('change', () => {
    const filterType = conditionTypeFilter.value;
    const filteredEntities = getFilteredEntities(filterType);
    conditionEntitySelect.innerHTML = buildEntityOptions(filteredEntities, '');
    updateLinkData();
  });

  // When condition entity changes, update the state dropdown
  conditionEntitySelect.addEventListener('change', () => {
    const selectedEntity = allEntities.find(e => e.id === conditionEntitySelect.value);
    
    if (selectedEntity && selectedEntity.possibleStates) {
      conditionStateSelect.innerHTML = selectedEntity.possibleStates
        .map(state => `<option value="${state}">${state}</option>`)
        .join('');
    } else {
      conditionStateSelect.innerHTML = '<option value="on">on</option><option value="off">off</option>';
    }
    updateLinkData();
  });

  // Condition toggle
  conditionCheckbox.addEventListener('change', () => {
    if (conditionCheckbox.checked) {
      conditionSection.classList.add('active');
      updateLink(id, { hasCondition: true });
    } else {
      conditionSection.classList.remove('active');
      updateLink(id, { hasCondition: false, conditionEntityId: '', conditionState: '' });
    }
  });

  // Helper function to update link
  function updateLinkData() {
    updateLink(id, {
      triggerEntityId: triggerEntitySelect.value,
      triggerState: triggerStateSelect.value,
      triggerFilter: triggerTypeFilter.value,
      hasCondition: conditionCheckbox.checked,
      conditionEntityId: conditionEntitySelect.value,
      conditionState: conditionStateSelect.value,
      conditionFilter: conditionTypeFilter.value,
      action: actionSelect.value,
      containerId: containerSelect.value
    });
  }

  // Update link data on change for all selects
  [triggerStateSelect, conditionStateSelect, actionSelect, containerSelect].forEach(element => {
    element.addEventListener('change', updateLinkData);
  });

  if (!link) {
    links.push({
      id,
      triggerEntityId: '',
      triggerState: 'on',
      triggerFilter: 'all',
      hasCondition: false,
      conditionEntityId: '',
      conditionState: 'on',
      conditionFilter: 'all',
      action: 'minimize',
      containerId: ''
    });
  }

  return row;
}

function updateLink(id, data) {
  const link = links.find(l => l.id === id);
  if (link) {
    Object.assign(link, data);
  }
}

function renderLinks() {
  linksContainer.innerHTML = '';
  
  if (links.length === 0) {
    showEmptyState();
    return;
  }

  links.forEach(link => {
    linksContainer.appendChild(createLinkRow(link));
  });
}

function showEmptyState() {
  linksContainer.innerHTML = '<div class="empty-state">No links yet. Click + to add one.</div>';
}

function addLink() {
  console.log('Add link clicked!');
  
  if (btnAdd.disabled) {
    alert('Cannot add links while disconnected from Home Assistant');
    return;
  }
  
  try {
    if (linksContainer.querySelector('.empty-state')) {
      linksContainer.innerHTML = '';
    }
    linksContainer.appendChild(createLinkRow());
    console.log('Link added successfully');
  } catch (error) {
    console.error('Error adding link:', error);
    alert('Failed to add link: ' + error.message);
  }
}

async function saveLinks() {
  console.log('Saving links:', links);
  
  if (btnSave.disabled) {
    alert('Cannot save while disconnected from Home Assistant');
    return;
  }
  
  if (window.electronAPI && window.electronAPI.saveHALinks) {
    try {
      await window.electronAPI.saveHALinks(links);
      alert('Configuration saved successfully!');
    } catch (err) {
      console.error('Failed to save links:', err);
      alert('Failed to save configuration');
    }
  } else {
    localStorage.setItem('haLinks', JSON.stringify(links));
    alert('Configuration saved (local storage)!');
  }
}

// Wait for DOM to be fully loaded
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    btnAdd.addEventListener('click', addLink);
    btnSave.addEventListener('click', saveLinks);
    init();
  });
} else {
  btnAdd.addEventListener('click', addLink);
  btnSave.addEventListener('click', saveLinks);
  init();
}