const { app, BrowserWindow, ipcMain, globalShortcut, screen, desktopCapturer, session, systemPreferences } = require('electron');
const path = require('path');
const Tesseract = require('tesseract.js');

let mainWindow;

function createWindow() {
  const { width } = screen.getPrimaryDisplay().workAreaSize;

  mainWindow = new BrowserWindow({
    width: 900,
    height: 250, // Initial height
    x: Math.floor((width - 900) / 2),
    y: 100,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    resizable: true,
    hasShadow: false, // Custom shadow in CSS
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      backgroundThrottling: false
    }
  });

  mainWindow.loadFile('index.html');

  // mainWindow.webContents.openDevTools({ mode: 'detach' });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  createWindow();

  // Grant microphone permission for STT
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    console.log(`Permission requested: ${permission}`);
    if (permission === 'media') {
      console.log('Granting media permission');
      callback(true);
    } else {
      callback(false);
    }
  });

  // Check for media access status (useful for debugging)
  if (process.platform === 'darwin') {
    const status = systemPreferences.getMediaAccessStatus('microphone');
    console.log(`Microphone access status: ${status}`);
  }

  // Global Hotkey to toggle visibility (Alt+T)
  globalShortcut.register('Alt+T', () => {
    if (mainWindow) {
      if (mainWindow.isVisible()) {
        mainWindow.hide();
      } else {
        mainWindow.show();
        mainWindow.focus();
      }
    }
  });

  // Global Hotkey for OCR (Alt+Shift+O)
  globalShortcut.register('Alt+Shift+O', () => {
    performOCR();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

// IPC Handlers
ipcMain.on('resize-window', (event, { width, height }) => {
  if (mainWindow) {
    mainWindow.setSize(Math.round(width), Math.round(height));
  }
});

ipcMain.on('set-opacity', (event, opacity) => {
  if (mainWindow) {
    mainWindow.setOpacity(parseFloat(opacity));
  }
});

ipcMain.on('close-app', () => {
  app.quit();
});

ipcMain.handle('get-screen-capture', async () => {
  try {
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: 1920, height: 1080 } // Adjust if needed for higher res
    });

    if (sources.length === 0) {
      throw new Error('No screen sources found');
    }

    const screenSource = sources[0];
    return screenSource.thumbnail.toDataURL();
  } catch (error) {
    console.error('Screen capture error:', error);
    throw error;
  }
});

// Shake Detection Logic
let lastCursor = { x: 0, y: 0 };
let lastVelocity = { x: 0, y: 0 };
let shakeCount = 0;
let lastShakeTime = Date.now();

const POLL_INTERVAL = 50; // Check every 50ms
const MIN_SHAKE_SPEED = 20; // Pixels per 50ms (approx 400px/s)
const REVERSAL_THRESHOLD = 6; // Number of reversals needed (approx 1-1.5s of shaking)

setInterval(() => {
  const cursor = screen.getCursorScreenPoint();
  const now = Date.now();

  // Calculate velocity (pixels per interval)
  const dx = cursor.x - lastCursor.x;
  const dy = cursor.y - lastCursor.y;

  // Check for significant movement
  const isMovingFast = Math.abs(dx) > MIN_SHAKE_SPEED || Math.abs(dy) > MIN_SHAKE_SPEED;

  if (isMovingFast) {
    // Check for direction reversal on X axis (Left <-> Right)
    if (Math.sign(dx) !== Math.sign(lastVelocity.x) && Math.sign(lastVelocity.x) !== 0) {
      shakeCount++;
      lastShakeTime = now;
    }
    // Check for direction reversal on Y axis (Up <-> Down)
    else if (Math.sign(dy) !== Math.sign(lastVelocity.y) && Math.sign(lastVelocity.y) !== 0) {
      shakeCount++;
      lastShakeTime = now;
    }
  }

  // Reset if too much time passed since last shake movement (0.5s)
  if (now - lastShakeTime > 500) {
    shakeCount = 0;
  }

  // Trigger Toggle
  if (shakeCount >= REVERSAL_THRESHOLD) {
    toggleWindow(cursor);
    shakeCount = 0; // Reset after triggering
  }

  lastCursor = cursor;
  lastVelocity = { x: dx, y: dy };
}, POLL_INTERVAL);

function toggleWindow(cursor) {
  if (mainWindow) {
    if (mainWindow.isVisible()) {
      mainWindow.hide();
    } else {
      // Center window on cursor
      const [width, height] = mainWindow.getSize();
      const x = Math.round(cursor.x - width / 2);
      const y = Math.round(cursor.y - height / 2);

      mainWindow.setPosition(x, y);
      mainWindow.show();
      mainWindow.focus();
    }
  }
}

// OCR Functionality
async function performOCR() {
  if (!mainWindow) return;

  try {
    // Capture the screen
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: 1920, height: 1080 }
    });

    if (sources.length === 0) return;

    const screenSource = sources[0]; // Primary screen
    const imageBuffer = screenSource.thumbnail.toPNG();

    // Run Tesseract OCR
    const { data: { text } } = await Tesseract.recognize(imageBuffer, 'eng');

    // Send text to renderer
    if (text && text.trim().length > 0) {
      mainWindow.webContents.send('set-input-text', text.trim());
      mainWindow.show();
      mainWindow.focus();
    }

  } catch (error) {
    console.error('OCR Error:', error);
  }
}
