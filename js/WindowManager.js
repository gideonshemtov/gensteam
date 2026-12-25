// WindowManager.js
const { BrowserWindow, shell, Menu, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const { applyZoom, stepZoom, ZOOM_STEP, zoomPercent } = require('./ZoomController');
const { sameOrigin } = require('./origin');
const { GAME_URL, GAME_ORIGIN } = require('./game');

// Only these schemes may be handed to the operating system
const SAFE_EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

// Open a URL in the user's default browser, but only for safe schemes.
// Untrusted page content must never be able to reach arbitrary OS protocol handlers.
function openExternalSafely(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return; // Ignore malformed URLs
  }
  if (!SAFE_EXTERNAL_PROTOCOLS.has(parsed.protocol)) {
    return;
  }
  shell.openExternal(url);
}

// Function to initialize button panel, timer manager, sound manager, and MUD connector
function initializeButtonPanelAndTimers(win, settings) {
  // Read the class files
  const commandSenderCode = fs.readFileSync(path.join(__dirname, 'CommandSender.js'), 'utf8');
  const pageToastCode = fs.readFileSync(path.join(__dirname, 'PageToast.js'), 'utf8');
  const buttonPanelCode = fs.readFileSync(path.join(__dirname, 'ButtonPanel.js'), 'utf8');
  const timerManagerCode = fs.readFileSync(path.join(__dirname, 'TimerManager.js'), 'utf8');
  const soundManagerCode = fs.readFileSync(path.join(__dirname, 'SoundManager.js'), 'utf8');
  const mudConnectorCode = fs.readFileSync(path.join(__dirname, 'MudConnector.js'), 'utf8');
  
  return win.webContents.executeJavaScript(`
    // Shared helpers (must be defined before the classes that use them)
    ${pageToastCode}
    ${commandSenderCode}
    
    // Load TimerManager class first
    ${timerManagerCode}
    
    // Load SoundManager class
    ${soundManagerCode}
    
    // Load ButtonPanel class
    ${buttonPanelCode}
    
    // Load MudConnector class
    ${mudConnectorCode}
    
    // Initialize MUD connector first (to analyze the page)
    window.mudConnector = new MudConnector();
    window.mudConnector.init();
    
    // Initialize sound manager
    window.soundManager = new SoundManager(${JSON.stringify(settings)});
    
    // Initialize button panel
    window.buttonPanel = new ButtonPanel();
    
    // Wait for page to be ready, then initialize
    function initButtonPanel() {
      const clientDiv = document.getElementById('client');
      const mainDiv = document.getElementById('main');
      
      if (clientDiv && mainDiv) {
        window.buttonPanel.init(${JSON.stringify(settings)});
      } else {
        setTimeout(initButtonPanel, 500);
      }
    }
    
    setTimeout(initButtonPanel, 10);
  `);
}

// Default output layout in the Genesis web client (see the site CSS):
// - 80 columns at 14px Source Code Pro are 80 * 8.4 = 672px.
// - With the default button panel, #main loses 50px panel + 2rem (32px) and
//   the output wrapper loses 42px of margins/padding/border.
//   (672 + 50 + 32 + 42) / 0.6 = 1327px, so the 1400px default leaves room
//   for the window frame and scrollbar. The 40% sidebar is then wide enough
//   for the magic map too.
function windowedBounds(windowSettings) {
  const requested = {
    width: windowSettings?.width ?? 1400,
    height: windowSettings?.height ?? 900,
  };

  try {
    const { workAreaSize } = screen.getPrimaryDisplay();
    return {
      width: Math.min(requested.width, workAreaSize.width),
      height: Math.min(requested.height, workAreaSize.height),
    };
  } catch {
    // Keep the configured size if the display cannot be queried.
    return requested;
  }
}

// Keep remembered sizes inside the settings schema's valid range so saving
// the last window state can never fail validation.
const MIN_WINDOW_WIDTH = 800;
const MAX_WINDOW_WIDTH = 3840;
const MIN_WINDOW_HEIGHT = 600;
const MAX_WINDOW_HEIGHT = 2160;

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, Math.round(value)));
}

function currentWindowState(win) {
  let startMode = 'windowed';
  try {
    if (win.isFullScreen()) {
      startMode = 'fullscreen';
    } else if (win.isMaximized()) {
      startMode = 'maximized';
    }
  } catch {
    // Fall back to windowed if the state cannot be queried.
  }

  let bounds = null;
  try {
    bounds = win.getNormalBounds ? win.getNormalBounds() : null;
  } catch {
    bounds = null;
  }

  const state = { startMode };
  if (bounds && Number.isFinite(bounds.width) && Number.isFinite(bounds.height)) {
    state.width = clamp(bounds.width, MIN_WINDOW_WIDTH, MAX_WINDOW_WIDTH);
    state.height = clamp(bounds.height, MIN_WINDOW_HEIGHT, MAX_WINDOW_HEIGHT);
  }
  return state;
}

class WindowManager {
  constructor(settingsManager, menuBuilder, findBarManager) {
    this.settingsManager = settingsManager;
    this.menuBuilder = menuBuilder;
    this.findBarManager = findBarManager;
    this.win = null;
    this.webClientBridge = null;
  }

  create() {
    const settings = this.settingsManager.get();
    const bounds = windowedBounds(settings.window);
    
    this.win = new BrowserWindow({
      width: bounds.width,
      height: bounds.height,
      backgroundColor: '#000000',
      // On macOS the window is shown inactive first and only brought forward by
      // the guarded launch activation (see main.js), so creating it must not
      // activate the app on its own.
      show: process.platform !== 'darwin',
      autoHideMenuBar: settings.ui.hideMenuBar,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        preload: path.join(__dirname, '..', 'timer-preload.js')
      },
    });

    this.applyStartMode(settings.window.startMode);

    // Load Genesis web client
    this.win.loadURL(GAME_URL);

    // Apply the saved zoom level (affects game text size)
    applyZoom(this.win, settings.ui.zoomLevel ?? 0);

    // Build the menu now so the zoom percentage reflects the applied level.
    this.refreshMenu();

    // Ctrl + mouse wheel emits 'zoom-changed'; Electron does not apply the
    // zoom itself, so step and remember it here.
    this.setupZoomHandler();

    // Set up settings change listener
    this.setupSettingsListener();

    // Set up page load handler
    this.setupPageLoadHandler(settings);

    // Set up navigation handlers
    this.setupNavigationHandlers();

    // Set up window close handler
    this.setupCloseHandler();

    return this.win;
  }

  applyStartMode(startMode) {
    if (startMode === 'fullscreen') {
      this.win.setFullScreen(true);
    } else if (startMode !== 'windowed') {
      // Maximized is the default and preserves the original startup behaviour.
      this.win.maximize();
    }
  }

  setupSettingsListener() {
    this.settingsManager.subscribe((newSettings, oldSettings) => {
      // Update menu bar visibility if setting changed
      if (newSettings.ui.hideMenuBar !== oldSettings.ui.hideMenuBar) {
        this.win.setAutoHideMenuBar(newSettings.ui.hideMenuBar);
        if (newSettings.ui.hideMenuBar) {
          this.win.setMenuBarVisibility(false);
        } else {
          this.win.setMenuBarVisibility(true);
        }
      }

      // Update button panel with new settings
      this.win.webContents.executeJavaScript(`
        if (typeof window.buttonPanel !== 'undefined' && window.buttonPanel.isInitialized) {
          window.buttonPanel.updateSettings(${JSON.stringify(newSettings)});
        }
        if (typeof window.soundManager !== 'undefined') {
          window.soundManager.updateSettings(${JSON.stringify(newSettings)});
        }
      `).catch(() => {
        // Ignore errors if page not ready
      });
    });
  }

  setupPageLoadHandler(settings) {
    this.win.webContents.once('did-finish-load', () => {
      // Re-apply the saved zoom after navigation: Chromium restores its own
      // per-host zoom level on load, which can override the value set at create.
      applyZoom(this.win, settings.ui.zoomLevel ?? 0);

      this.win.webContents.executeJavaScript(`
        // Override beforeunload to prevent it from blocking window close
        window.addEventListener('beforeunload', function(e) {
          e.preventDefault = function() {};
          delete e.returnValue;
        }, true);
        
        // Also override the onbeforeunload property
        window.onbeforeunload = null;
      `);
      
      // Initialize button panel and timer manager
      initializeButtonPanelAndTimers(this.win, settings)
        .then(() => this.checkWebClientBridge())
        .catch(err => {
          console.error('Failed to initialize button panel:', err);
        });
    });
  }

  // Report whether the command bridge injected by WebClientHook.js made it into
  // the page. Buttons, hotkeys and timers use it to run the web client's aliases.
  checkWebClientBridge() {
    if (!this.win || this.win.isDestroyed?.()) {
      return;
    }

    this.win.webContents
      .executeJavaScript(`
        ({
          genesisClient: typeof window.genesisClient !== 'undefined',
          methods: window.genesisClient ? Object.keys(window.genesisClient) : []
        })
      `)
      .then((status) => {
        if (!status) {
          return;
        }
        this.webClientBridge = status;
        if (!status.genesisClient) {
          console.warn(
            'Genesis client bridge was not injected; commands will use the fallback send path.',
          );
        } else {
          console.log('🧩 Genesis client bridge:', status);
        }
      })
      .catch(() => {
        // Ignore if the page is navigating or the window is gone.
      });
  }

  setupNavigationHandlers() {
    // Open all new windows/links in the external browser
    this.win.webContents.setWindowOpenHandler(({ url }) => {
      openExternalSafely(url);
      return { action: 'deny' };
    });

    // Prevent unexpected navigations away from Genesis
    this.win.webContents.on('will-navigate', (event, url) => {
      // Compare parsed origins exactly so look-alike domains
      // (e.g. https://www.genesismud.org.attacker.example) are rejected.
      if (!sameOrigin(url, GAME_ORIGIN)) {
        event.preventDefault();
        openExternalSafely(url);
      }
    });
  }

  setupCloseHandler() {
    // Remember how the window was left so the next launch reopens it in the
    // same state and, when windowed, at the same size.
    this.win.on('close', () => {
      this.rememberWindowState();
    });

    this.win.on('closed', () => {
      this.findBarManager.close();
    });
  }

  rememberWindowState() {
    if (!this.win || this.win.isDestroyed()) {
      return;
    }

    const state = currentWindowState(this.win);

    try {
      const next = JSON.parse(JSON.stringify(this.settingsManager.get() || {}));
      next.window = { ...(next.window || {}) };
      next.window.startMode = state.startMode;
      if (state.width !== undefined) {
        next.window.width = state.width;
      }
      if (state.height !== undefined) {
        next.window.height = state.height;
      }

      if (typeof this.settingsManager.save === 'function') {
        // Do not notify subscribers: the window is closing and settings panes
        // must not push changes to a page that is going away.
        this.settingsManager.save(next, { notify: false });
      } else {
        this.settingsManager.set('window.startMode', next.window.startMode, { notify: false });
        if (state.width !== undefined) {
          this.settingsManager.set('window.width', next.window.width, { notify: false });
        }
        if (state.height !== undefined) {
          this.settingsManager.set('window.height', next.window.height, { notify: false });
        }
      }
    } catch (error) {
      // Never block the window from closing because a setting could not save.
      console.warn('Failed to remember window state:', error);
    }
  }

  setupZoomHandler() {
    let lastZoomAt = 0;
    this.win.webContents.on('zoom-changed', (_event, direction) => {
      // Collapse burst/duplicate events so one wheel notch is one step.
      const now = Date.now();
      if (now - lastZoomAt < 50) {
        return;
      }
      lastZoomAt = now;
      stepZoom(this.settingsManager, this.win, direction === 'in' ? ZOOM_STEP : -ZOOM_STEP);
      this.showZoomBadge();
    });
  }

  // Show a boxed zoom-percentage badge in the top-right of the game window,
  // fading out shortly after the last change.
  showZoomBadge() {
    const percent = zoomPercent(this.settingsManager.get('ui.zoomLevel') ?? 0);
    this.win.webContents.executeJavaScript(
      `if (window.pageToast) { window.pageToast('${percent}%'); }`,
    ).catch(() => {
      // Ignore if the page is not ready.
    });
  }

  // Rebuild the application menu so the top-level zoom percentage stays current.
  refreshMenu() {
    const findBar = this.findBarManager ? this.findBarManager.get() : null;
    const menu = this.menuBuilder.createMenu(this.win, findBar);
    Menu.setApplicationMenu(menu);
  }

  setupFindBar() {
    if (this.findBarManager) {
      // Create the find bar
      this.findBarManager.create();
      this.findBarManager.setupIPCHandlers();

      // Update the menu with find bar reference
      this.refreshMenu();
    }
  }

  getWindow() {
    return this.win;
  }
}

module.exports = { WindowManager, initializeButtonPanelAndTimers, GAME_URL, GAME_ORIGIN, openExternalSafely };
