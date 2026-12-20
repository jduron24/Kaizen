import { defineServerModule, type KaizenEvent, type ModuleInfo } from '@kaizen/module-sdk';

export interface SystemDeps {
  dataDir: string;
  appVersion: string;
  modules: () => ModuleInfo[];
  recentEvents: (limit?: number) => KaizenEvent[];
}

/** Built-in module: app info, loaded modules, the event log, and shell settings. */
export function createSystemModule(deps: SystemDeps) {
  return defineServerModule({
    id: 'system',
    name: 'System',
    description: 'App info, loaded modules and the event log.',
    setup: (ctx) => ({
      info: () => ({
        version: deps.appVersion,
        dataDir: deps.dataDir,
        modules: deps.modules(),
      }),
      recentEvents: (limit?: number) => deps.recentEvents(limit),
      getSetting: ({ key }: { key: string }) => ctx.settings.get<unknown>(key, null),
      setSetting: ({ key, value }: { key: string; value: unknown }) => {
        ctx.settings.set(key, value);
        return true as const;
      },
    }),
  });
}

export type SystemModule = ReturnType<typeof createSystemModule>;
