import { app } from 'electron';
import { defineServerModule } from '@kaizen/module-sdk';

export const DEFAULT_HOTKEY = 'Alt+Space';

/** Desktop-only procedures (Electron APIs), kept out of @kaizen/core so the core stays portable. */
export function createDesktopModule(opts: { hotkeyRegistered: () => boolean }) {
  return defineServerModule({
    id: 'desktop',
    name: 'Desktop',
    description: 'Window, hotkey and launch-at-login settings.',
    setup: () => ({
      info: () => ({
        platform: process.platform,
        electron: process.versions.electron,
        node: process.versions.node,
        hotkey: DEFAULT_HOTKEY,
        hotkeyRegistered: opts.hotkeyRegistered(),
        packaged: app.isPackaged,
      }),
      getLaunchAtLogin: () => app.getLoginItemSettings().openAtLogin,
      setLaunchAtLogin: ({ enabled }: { enabled: boolean }) => {
        // Only meaningful for the packaged app; in dev it would register the Electron binary.
        if (!app.isPackaged) return { applied: false, reason: 'Only available in the packaged app' } as const;
        app.setLoginItemSettings({ openAtLogin: Boolean(enabled) });
        return { applied: true } as const;
      },
    }),
  });
}

export type DesktopModule = ReturnType<typeof createDesktopModule>;
