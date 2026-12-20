import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { dialog, shell, type BrowserWindow } from 'electron';
import type { HostServices } from '@kaizen/module-sdk';

/** Electron implementations of the services modules can ask the host for. */
export function createHostServices(getWindow: () => BrowserWindow | null): HostServices {
  return {
    async pickDirectory(opts) {
      const win = getWindow();
      const options: Electron.OpenDialogOptions = {
        title: opts?.title ?? 'Choose a folder',
        properties: ['openDirectory'],
      };
      const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
      return res.canceled ? null : (res.filePaths[0] ?? null);
    },

    async revealPath(path) {
      const isDir = (await stat(path).catch(() => null))?.isDirectory();
      if (isDir) {
        const err = await shell.openPath(path);
        if (err) throw new Error(err);
      } else {
        shell.showItemInFolder(path);
      }
    },

    async openExternal(url) {
      if (!/^https?:\/\//i.test(url)) throw new Error('Only http(s) links can be opened');
      await shell.openExternal(url);
    },

    async openInApp(path, appName) {
      if (process.platform !== 'darwin') throw new Error('Opening in an app is only supported on macOS for now');
      await new Promise<void>((resolve, reject) => {
        execFile('open', ['-a', appName, path], (err, _out, stderr) =>
          err ? reject(new Error(stderr.trim() || `Couldn't open ${appName}`)) : resolve(),
        );
      });
    },
  };
}
