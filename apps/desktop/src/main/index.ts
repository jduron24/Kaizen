import { join } from 'node:path';
import { app, BrowserWindow, dialog, globalShortcut, ipcMain, Menu, nativeImage, shell, Tray } from 'electron';
import { createKernel, type Kernel } from '@kaizen/core';
import { IPC, type InvokeResult, type KaizenEvent } from '@kaizen/module-sdk';
import projects from '@kaizen/projects/server';
import notes from '@kaizen/notes/server';
import changes from '@kaizen/changes/server';
import llm from '@kaizen/llm-hub/server';
import terminal from '@kaizen/terminal/server';
import database from '@kaizen/database/server';
import notifications from '@kaizen/notifications/server';
import { createAgentsModule } from '@kaizen/agents/server';
import { createDesktopModule, DEFAULT_HOTKEY } from './desktopModule';
import { createHostServices } from './host';

// Keep dev data separate from the real app's data. KAIZEN_USER_DATA overrides it
// (e.g. for a throwaway test instance; it also gets its own single-instance lock).
if (process.env['KAIZEN_USER_DATA']) app.setPath('userData', process.env['KAIZEN_USER_DATA']);
else if (!app.isPackaged) app.setPath('userData', `${app.getPath('userData')}-dev`);

let kernel: Kernel | null = null;
let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let quitting = false;
let hotkeyRegistered = false;

const devUrl = process.env['ELECTRON_RENDERER_URL'];

function createWindow(): BrowserWindow {
  const w = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 600,
    show: false,
    title: 'Kaizen',
    backgroundColor: '#0b0d10',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 16, y: 14 },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  w.once('ready-to-show', () => w.show());

  // Closing the window hides it; Kaizen keeps running in the menu bar.
  w.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      w.hide();
    }
  });

  // Never navigate the app window away; open http(s) links in the browser.
  w.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  w.webContents.on('will-navigate', (e, url) => {
    if (devUrl && url.startsWith(devUrl)) return;
    e.preventDefault();
  });

  if (devUrl) void w.loadURL(devUrl);
  else void w.loadFile(join(__dirname, '../renderer/index.html'));
  return w;
}

function showWindow() {
  if (!win || win.isDestroyed()) win = createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  // macOS won't raise a background app on its own (e.g. when `work` is run in a terminal).
  if (process.platform === 'darwin') app.focus({ steal: true });
  win.focus();
}

/** Bring Kaizen forward on a page, e.g. from a system notification. */
function openPage(path: string) {
  showWindow();
  const event: KaizenEvent = { id: 0, type: 'app.navigate', source: 'system', payload: { path }, ts: new Date().toISOString(), ephemeral: true };
  win?.webContents.send(IPC.event, event);
}

function toggleWindow() {
  if (win && win.isVisible() && win.isFocused()) win.hide();
  else showWindow();
}

let confirmingQuit = false;

async function confirmQuit() {
  if (confirmingQuit) return;
  confirmingQuit = true;
  try {
    const { response } = await dialog.showMessageBox({
      type: 'question',
      message: 'Quit Kaizen?',
      detail: 'To keep it running in the menu bar, cancel and close the window with ⌘W instead.',
      buttons: ['Cancel', 'Quit'],
      defaultId: 0,
      cancelId: 0,
    });
    if (response === 1) app.quit();
  } finally {
    confirmingQuit = false;
  }
}

function createAppMenu() {
  if (process.platform !== 'darwin') return;
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: 'Kaizen',
        submenu: [
          { role: 'about' },
          { type: 'separator' },
          { role: 'services' },
          { type: 'separator' },
          { role: 'hide' },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          { label: 'Quit Kaizen', accelerator: 'Command+Q', click: () => void confirmQuit() },
        ],
      },
      { role: 'fileMenu' },
      { role: 'editMenu' },
      { role: 'viewMenu' },
      { role: 'windowMenu' },
    ]),
  );
}

function createTray() {
  tray = new Tray(nativeImage.createEmpty());
  if (process.platform === 'darwin') tray.setTitle('改');
  tray.setToolTip('Kaizen');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Show Kaizen', accelerator: DEFAULT_HOTKEY, click: showWindow },
      { type: 'separator' },
      { label: 'Quit Kaizen', role: 'quit' },
    ]),
  );
}

function registerIpc(k: Kernel) {
  ipcMain.handle(IPC.invoke, async (event, req: unknown): Promise<InvokeResult> => {
    // Only the app's own window may call into the kernel.
    if (!win || event.sender !== win.webContents) return { ok: false, error: 'Forbidden' };
    const { moduleId, procedure, input } = (req ?? {}) as Record<string, unknown>;
    if (typeof moduleId !== 'string' || typeof procedure !== 'string') {
      return { ok: false, error: 'Invalid request' };
    }
    try {
      return { ok: true, data: await k.invoke(moduleId, procedure, input) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // Forward every kernel event to the renderer (activity panel, live widgets).
  k.on('*', (e) => {
    if (win && !win.isDestroyed()) win.webContents.send(IPC.event, e);
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showWindow);

  void app.whenReady().then(async () => {
    kernel = await createKernel({
      dataDir: app.getPath('userData'),
      appVersion: app.getVersion(),
      host: createHostServices(() => win, openPage),
      modules: [createDesktopModule({ hotkeyRegistered: () => hotkeyRegistered }), projects, notes, changes, llm, terminal, database, notifications, createAgentsModule({ env: agentFileEnv() })],
    });
    registerIpc(kernel);

    createAppMenu();
    win = createWindow();
    createTray();
    hotkeyRegistered = globalShortcut.register(DEFAULT_HOTKEY, toggleWindow);
    if (!hotkeyRegistered) console.warn(`[kaizen] Could not register global hotkey ${DEFAULT_HOTKEY}`);

    kernel.emit('app.started', { version: app.getVersion(), dev: !app.isPackaged });

    app.on('activate', showWindow);
  });

  app.on('before-quit', () => {
    quitting = true;
  });

  app.on('will-quit', (e) => {
    globalShortcut.unregisterAll();
    if (kernel) {
      e.preventDefault();
      const k = kernel;
      kernel = null;
      // exit, not quit: close() can settle while this quit is still being handled, and a
      // nested app.quit() is ignored then, leaving a windowless process holding the lock.
      void k.close().finally(() => app.exit(0));
    }
  });
}

/**
 * Where synced agent files go. Normally the tools' own homes (~/.claude, ~/.codex, or CLAUDE_CONFIG_DIR / CODEX_HOME).
 * KAIZEN_CLAUDE_HOME / KAIZEN_CODEX_HOME redirect only Kaizen's agent files (for testing), leaving the CLIs' logins alone.
 */
function agentFileEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (process.env['KAIZEN_CLAUDE_HOME']) env['CLAUDE_CONFIG_DIR'] = process.env['KAIZEN_CLAUDE_HOME'];
  if (process.env['KAIZEN_CODEX_HOME']) env['CODEX_HOME'] = process.env['KAIZEN_CODEX_HOME'];
  return env;
}
