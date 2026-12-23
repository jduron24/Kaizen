import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { app, dialog, Notification, shell, type BrowserWindow } from 'electron';
import type { HostServices } from '@kaizen/module-sdk';

/** Electron implementations of the services modules can ask the host for. */
export function createHostServices(getWindow: () => BrowserWindow | null, openPage: (path: string) => void): HostServices {
  /** Notifications on screen; without a reference their click handlers can be garbage-collected. */
  const shown = new Set<Notification>();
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

    async notify({ title, body, path }) {
      if (!Notification.isSupported()) throw new Error('System notifications are not supported here');
      const n = new Notification({ title, body, silent: true });
      shown.add(n);
      if (shown.size > 50) shown.delete(shown.values().next().value!);
      n.on('click', () => {
        shown.delete(n);
        openPage(path);
      });
      await new Promise<void>((resolve, reject) => {
        n.on('show', () => resolve());
        n.on('failed', (_e, error) => {
          shown.delete(n);
          app.dock?.bounce('informational'); // at least hint at it
          reject(new Error(error));
        });
        setTimeout(resolve, 5000); // no answer yet, e.g. while macOS asks for permission
        n.show();
      });
    },
  };
}
