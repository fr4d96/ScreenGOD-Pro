const WebSocket = require('ws');
const EventEmitter = require('events');

class HomeAssistantClient extends EventEmitter {
  constructor(config) {
    super();
    this.config = {
      host: config.host || 'homeassistant.local',
      port: config.port || 8123,
      token: config.token,
      ssl: config.ssl || false
    };
    
    this.ws = null;
    this.messageId = 1;
    this.connected = false;
    this.authenticated = false;
    this.mainWindow = null;
    this.reconnectAttempts = 0;
    this.reconnectBaseDelay = 5000;
    this.maxReconnectDelay = 60000; // cap backoff, but keep retrying indefinitely
    this.intentionalDisconnect = false;

    // Add this: Store pending requests
    this.pendingRequests = new Map();
  }

  // Add this: Getter for authentication status
  get isAuthenticated() {
    return this.authenticated;
  }

  setMainWindow(window) {
    this.mainWindow = window;
  }

  getWebSocketUrl() {
    const protocol = this.config.ssl ? 'wss' : 'ws';
    return `${protocol}://${this.config.host}:${this.config.port}/api/websocket`;
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.intentionalDisconnect = false;
      const url = this.getWebSocketUrl();
      console.log(`Connecting to Home Assistant at ${url}...`);

      this.ws = new WebSocket(url);

      this.ws.on('open', () => {
        console.log('WebSocket connection opened');
        this.connected = true;
        this.reconnectAttempts = 0;
      });

      this.ws.on('message', (data) => {
        this.handleMessage(data, resolve, reject);
      });

      this.ws.on('close', () => {
        console.log('WebSocket connection closed');
        this.connected = false;
        this.authenticated = false;
        this.attemptReconnect();
      });

      this.ws.on('error', (error) => {
        console.error('WebSocket error:', error);
        reject(error);
      });
    });
  }

  handleMessage(data, resolve, reject) {
    const message = JSON.parse(data);
    console.log('Received message:', message);

    switch (message.type) {
      case 'auth_required':
        this.authenticate();
        break;

      case 'auth_ok':
        console.log('Authentication successful');
        this.authenticated = true;
        this.emit('authenticated');
        if (resolve) resolve();
        break;

      case 'auth_invalid':
        console.error('Authentication failed:', message.message);
        this.emit('auth_failed', message.message);
        if (reject) reject(new Error(message.message));
        break;

      case 'event':
        this.handleEvent(message.event);
        break;

      case 'result':
        // Handle result responses for getStates, callService, etc.
        if (message.id && this.pendingRequests.has(message.id)) {
          const { resolve: promiseResolve, reject: promiseReject } = this.pendingRequests.get(message.id);
          this.pendingRequests.delete(message.id);

          if (message.success !== false) {
            console.log('✅ Request', message.id, 'succeeded with', message.result?.length || 0, 'items');
            promiseResolve(message.result);
          } else {
            console.error('❌ Request', message.id, 'failed:', message.error);
            promiseReject(new Error(message.error?.message || 'Request failed'));
          }
        }
        this.emit('result', message);
        break;

      default:
        this.emit('message', message);
    }
  }

  authenticate() {
    const authMessage = {
      type: 'auth',
      access_token: this.config.token
    };
    this.send(authMessage);
  }

  handleEvent(event) {
    console.log('Event received:', event);
    this.emit('event', event);

    // Send event to renderer process
    if (this.mainWindow && this.mainWindow.webContents) {
      this.mainWindow.webContents.send('ha-event', event);
    }

    // Trigger action if it matches certain criteria
    if (event.event_type === 'call_service' || 
        event.data?.service === 'trigger_electron') {
      this.triggerAction(event);
    }
  }

  triggerAction(event) {
    console.log('Triggering action from event:', event);
    if (this.mainWindow && this.mainWindow.webContents) {
      this.mainWindow.webContents.send('ha-trigger', event);
    }
  }

  send(message) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(message));
    } else {
      console.error('WebSocket is not open');
    }
  }

  subscribeEvents(eventType = null) {
    const message = {
      id: this.messageId++,
      type: 'subscribe_events'
    };
    
    if (eventType) {
      message.event_type = eventType;
    }

    this.send(message);
    console.log(`Subscribed to events${eventType ? `: ${eventType}` : ''}`);
  }

  // Updated: Return a Promise and handle the response
  getStates() {
    return new Promise((resolve, reject) => {
      if (!this.authenticated) {
        reject(new Error('Not authenticated'));
        return;
      }

      const id = this.messageId++;
      const message = {
        id: id,
        type: 'get_states'
      };

      console.log('Sending get_states request with id:', id);
      
      // Store the promise handlers
      this.pendingRequests.set(id, { resolve, reject });

      // Send the message
      this.send(message);

      // Set timeout to prevent hanging
      setTimeout(() => {
        if (this.pendingRequests.has(id)) {
          this.pendingRequests.delete(id);
          reject(new Error('Request timeout after 10 seconds'));
        }
      }, 10000);
    });
  }

  // Get areas from Home Assistant
  getAreas() {
    return new Promise((resolve, reject) => {
      if (!this.authenticated) {
        reject(new Error('Not authenticated'));
        return;
      }

      const id = this.messageId++;
      const message = {
        id: id,
        type: 'config/area_registry/list'
      };

      console.log('Sending get_areas request with id:', id);
      
      // Store the promise handlers
      this.pendingRequests.set(id, { resolve, reject });

      // Send the message
      this.send(message);

      // Set timeout
      setTimeout(() => {
        if (this.pendingRequests.has(id)) {
          this.pendingRequests.delete(id);
          reject(new Error('Request timeout after 10 seconds'));
        }
      }, 10000);
    });
  }

  // Updated: Return a Promise
  callService(domain, service, serviceData = {}) {
    return new Promise((resolve, reject) => {
      if (!this.authenticated) {
        reject(new Error('Not authenticated'));
        return;
      }

      const id = this.messageId++;
      const message = {
        id: id,
        type: 'call_service',
        domain: domain,
        service: service,
        service_data: serviceData
      };

      console.log(`Calling service: ${domain}.${service} with id:`, id);
      
      // Store the promise handlers
      this.pendingRequests.set(id, { resolve, reject });

      // Send the message
      this.send(message);

      // Set timeout
      setTimeout(() => {
        if (this.pendingRequests.has(id)) {
          this.pendingRequests.delete(id);
          reject(new Error('Request timeout after 10 seconds'));
        }
      }, 10000);
    });
  }

  attemptReconnect() {
    if (this.intentionalDisconnect) {
      console.log('Disconnect was intentional, not reconnecting.');
      return;
    }

    this.reconnectAttempts++;
    // Exponential backoff, capped — retries indefinitely rather than giving
    // up, since this runs unattended for the lifetime of the app.
    const delay = Math.min(
      this.reconnectBaseDelay * 2 ** (this.reconnectAttempts - 1),
      this.maxReconnectDelay
    );
    console.log(`Attempting to reconnect in ${delay / 1000}s... (attempt ${this.reconnectAttempts})`);
    this.emit('reconnecting', { attempt: this.reconnectAttempts, delayMs: delay });

    setTimeout(() => {
      this.connect().catch(err => {
        console.error('Reconnection failed:', err);
      });
    }, delay);
  }

  disconnect() {
    return new Promise((resolve) => {
      this.intentionalDisconnect = true;
      if (this.ws) {
        this.ws.close();
        this.ws = null;
      }
      this.connected = false;
      this.authenticated = false;
      resolve();
    });
  }
}

module.exports = HomeAssistantClient;