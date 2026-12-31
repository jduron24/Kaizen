import { expect, it, vi } from 'vitest';
import { app, dialog, Menu } from 'electron';

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    requestSingleInstanceLock: () => true,
    whenReady: () => Promise.resolve(),
    getPath: () => '',
    getVersion: () => '0.1.0',
    on: vi.fn(),
    quit: vi.fn(),
  },
  BrowserWindow: class {
    once = vi.fn();
    on = vi.fn();
    webContents = { setWindowOpenHandler: vi.fn(), on: vi.fn() };
    loadFile = vi.fn();
  },
  dialog: { showMessageBox: vi.fn() },
  globalShortcut: { register: () => true },
  ipcMain: { handle: vi.fn() },
  Menu: { buildFromTemplate: vi.fn((template) => template), setApplicationMenu: vi.fn() },
  nativeImage: { createEmpty: vi.fn() },
  shell: { openExternal: vi.fn() },
  Tray: class {
    setTitle = vi.fn();
    setToolTip = vi.fn();
    setContextMenu = vi.fn();
  },
}));
vi.mock('@kaizen/core', () => ({ createKernel: async () => ({ on: vi.fn(), emit: vi.fn() }) }));
vi.mock('@kaizen/projects/server', () => ({ default: {} }));
vi.mock('@kaizen/notes/server', () => ({ default: {} }));
vi.mock('@kaizen/changes/server', () => ({ default: {} }));
vi.mock('@kaizen/llm-hub/server', () => ({ default: {} }));
vi.mock('@kaizen/terminal/server', () => ({ default: {} }));
vi.mock('@kaizen/database/server', () => ({ default: {} }));
vi.mock('@kaizen/notifications/server', () => ({ default: {} }));
vi.mock('@kaizen/agents/server', () => ({ createAgentsModule: () => ({}) }));
vi.mock('./desktopModule', () => ({ createDesktopModule: () => ({}), DEFAULT_HOTKEY: 'Command+Shift+K' }));
vi.mock('./host', () => ({ createHostServices: () => ({}) }));

it('confirms Command+Q and ignores repeated clicks while the dialog is open', async () => {
  const platform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  try {
    await import('./index');
    await vi.waitFor(() => expect(Menu.setApplicationMenu).toHaveBeenCalledOnce());

    const template = vi.mocked(Menu.buildFromTemplate).mock.calls[0]![0];
    const appMenu = template[0]!.submenu as Electron.MenuItemConstructorOptions[];
    const quit = appMenu.find((item) => item.label === 'Quit Kaizen')!;
    expect(quit.accelerator).toBe('Command+Q');
    const click = quit.click as () => void;

    let resolveDialog!: (value: { response: number; checkboxChecked: boolean }) => void;
    vi.mocked(dialog.showMessageBox).mockImplementationOnce(() => new Promise((resolve) => { resolveDialog = resolve; }));
    click();
    click();
    expect(dialog.showMessageBox).toHaveBeenCalledOnce();
    expect(dialog.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
      buttons: ['Cancel', 'Quit'], defaultId: 0, cancelId: 0,
    }));

    resolveDialog({ response: 0, checkboxChecked: false });
    await new Promise((resolve) => setImmediate(resolve));
    expect(app.quit).not.toHaveBeenCalled();

    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 1, checkboxChecked: false });
    click();
    await vi.waitFor(() => expect(app.quit).toHaveBeenCalledOnce());
  } finally {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  }
});
