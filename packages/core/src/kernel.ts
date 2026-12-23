import type { DatabaseSync } from 'node:sqlite';
import type {
  HostServices,
  KaizenEvent,
  Logger,
  Migration,
  ModuleContext,
  ModuleInfo,
  Procedures,
  ServerModule,
} from '@kaizen/module-sdk';
import { openDatabase, runMigrations } from './db';
import { createEventBus } from './events';
import { createSettings } from './settings';
import { createSystemModule } from './system';

const MODULE_ID = /^[a-z][a-z0-9-]*$/;

const coreMigrations: Migration[] = [
  {
    id: '001-events-settings',
    up: `
      CREATE TABLE events (
        id      INTEGER PRIMARY KEY AUTOINCREMENT,
        type    TEXT NOT NULL,
        source  TEXT NOT NULL,
        payload TEXT NOT NULL,
        ts      TEXT NOT NULL
      );
      CREATE INDEX events_type ON events (type);
      CREATE TABLE settings (
        module TEXT NOT NULL,
        key    TEXT NOT NULL,
        value  TEXT NOT NULL,
        PRIMARY KEY (module, key)
      );
    `,
  },
];

export interface KernelOptions {
  dataDir: string;
  /** Defaults to `<dataDir>/kaizen.db`. Use `:memory:` in tests. */
  dbPath?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  modules: readonly ServerModule<string, any>[];
  appVersion?: string;
  /** Host services (folder picker, Finder, browser). Defaults to stubs that throw. */
  host?: Partial<HostServices>;
  log?: Logger;
}

export interface Kernel {
  db: DatabaseSync;
  modules: ModuleInfo[];
  /** Call a module procedure. Throws if the module or procedure doesn't exist. */
  invoke(moduleId: string, procedure: string, input?: unknown): Promise<unknown>;
  /** Emit an event as the kernel (`source: "system"`). */
  emit<T>(type: string, payload: T): KaizenEvent<T>;
  /** Subscribe to events (`*` for all). */
  on(type: string, handler: (e: KaizenEvent) => void): () => void;
  close(): Promise<void>;
}

const consoleLogger: Logger = {
  info: (...a) => console.log('[kaizen]', ...a),
  warn: (...a) => console.warn('[kaizen]', ...a),
  error: (...a) => console.error('[kaizen]', ...a),
};

function prefixed(log: Logger, prefix: string): Logger {
  return {
    info: (...a) => log.info(`[${prefix}]`, ...a),
    warn: (...a) => log.warn(`[${prefix}]`, ...a),
    error: (...a) => log.error(`[${prefix}]`, ...a),
  };
}

function unavailable(name: string) {
  return async () => {
    throw new Error(`Host service "${name}" is not available`);
  };
}

export async function createKernel(options: KernelOptions): Promise<Kernel> {
  const log = options.log ?? consoleLogger;
  const host: HostServices = {
    pickDirectory: unavailable('pickDirectory'),
    revealPath: unavailable('revealPath'),
    openExternal: unavailable('openExternal'),
    openInApp: unavailable('openInApp'),
    notify: unavailable('notify'),
    ...options.host,
  };
  const db = openDatabase(options.dbPath ?? `${options.dataDir}/kaizen.db`);
  runMigrations(db, 'core', coreMigrations);
  const bus = createEventBus(db, log);

  const procedures = new Map<string, Procedures>();
  const infos: ModuleInfo[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const loaded: ServerModule<string, any>[] = [];
  const disposers: { id: string; fn: () => void | Promise<void> }[] = [];

  async function invoke(moduleId: string, procedure: string, input?: unknown): Promise<unknown> {
    const procs = procedures.get(moduleId);
    if (!procs) throw new Error(`Unknown module "${moduleId}"`);
    if (!Object.hasOwn(procs, procedure) || typeof procs[procedure] !== 'function') {
      throw new Error(`Unknown procedure "${moduleId}.${procedure}"`);
    }
    return await procs[procedure]!(input);
  }

  const system = createSystemModule({
    dataDir: options.dataDir,
    appVersion: options.appVersion ?? '0.0.0',
    modules: () => infos,
    recentEvents: (limit) => bus.recent(limit),
  });

  try {
    for (const mod of [system, ...options.modules]) {
      if (!MODULE_ID.test(mod.id)) throw new Error(`Invalid module id "${mod.id}"`);
      if (procedures.has(mod.id) || mod.id === 'core') throw new Error(`Duplicate module id "${mod.id}"`);

      runMigrations(db, mod.id, mod.migrations ?? []);
      const ctx: ModuleContext = {
        moduleId: mod.id,
        host,
        db,
        dataDir: options.dataDir,
        log: prefixed(log, mod.id),
        settings: createSettings(db, mod.id),
        events: {
          emit: (type, payload) => bus.emit(mod.id, type, payload),
          broadcast: (type, payload) => bus.broadcast(mod.id, type, payload),
          on: (type, handler) => bus.on(type, handler),
        },
        invoke,
        onDispose: (fn) => {
          disposers.push({ id: mod.id, fn });
        },
      };
      const procs = (await mod.setup(ctx)) ?? {};
      procedures.set(mod.id, procs);
      loaded.push(mod);
      infos.push({
        id: mod.id,
        name: mod.name,
        description: mod.description,
        procedures: Object.keys(procs).sort(),
      });
    }
  } catch (err) {
    for (const d of disposers.reverse()) await Promise.resolve(d.fn()).catch(() => {});
    db.close();
    throw err;
  }

  return {
    db,
    modules: infos,
    invoke,
    emit: (type, payload) => bus.emit('system', type, payload),
    on: (type, handler) => bus.on(type, handler),
    async close() {
      for (const d of [...disposers].reverse()) {
        try {
          await d.fn();
        } catch (err) {
          log.error(`Module "${d.id}" cleanup failed`, err);
        }
      }
      for (const mod of [...loaded].reverse()) {
        try {
          await mod.dispose?.();
        } catch (err) {
          log.error(`Module "${mod.id}" failed to dispose`, err);
        }
      }
      db.close();
    },
  };
}
