/**
 * @kaizen/module-sdk: the contract every Kaizen module is built against.
 *
 * A module has up to two halves:
 *  - a **server** half (this file) that runs in Electron's main process
 *    with access to SQLite, the event bus, git and the LLM CLIs;
 *  - a **client** half (`@kaizen/module-sdk/client`) that runs in the
 *    sandboxed renderer and contributes UI: a page, widgets, ⌘K commands.
 *
 * The halves talk only through typed procedures (over IPC) and events.
 */
import type { DatabaseSync } from 'node:sqlite';

/** A forward-only SQL migration owned by a module. `id` must never change once shipped. */
export interface Migration {
  id: string;
  up: string;
}

export interface KaizenEvent<T = unknown> {
  id: number;
  /** Dotted name, e.g. `app.started`, `agent.run.completed`. */
  type: string;
  /** The id of the module that emitted it (`system` for the kernel). */
  source: string;
  payload: T;
  /** ISO-8601 timestamp. */
  ts: string;
  /** Not stored and not shown in Activity (e.g. streamed LLM tokens). `id` is 0. */
  ephemeral?: true;
}

export type EventHandler = (event: KaizenEvent) => void;

export interface ModuleEvents {
  /** Emit an event. `source` is set to the emitting module's id automatically. */
  emit<T>(type: string, payload: T): KaizenEvent<T>;
  /** Send a live-only event: delivered to subscribers and the UI, never stored. */
  broadcast<T>(type: string, payload: T): void;
  /** Subscribe to one event type, or `*` for all. Returns an unsubscribe function. */
  on(type: string, handler: EventHandler): () => void;
}

export interface ModuleSettings {
  get<T>(key: string, fallback: T): T;
  set<T>(key: string, value: T): void;
}

export interface Logger {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

/**
 * Services the host application (the desktop shell) provides to modules.
 * Keeps modules free of Electron imports, so they also run in tests or a future hosted build.
 */
export interface HostServices {
  /** Ask the user to choose a folder. Resolves to `null` if they cancel. */
  pickDirectory(opts?: { title?: string }): Promise<string | null>;
  /** Reveal a file or folder in Finder / Explorer. */
  revealPath(path: string): Promise<void>;
  /** Open an http(s) URL in the default browser. */
  openExternal(url: string): Promise<void>;
  /** Open a folder in an app, e.g. your editor (`Visual Studio Code`, `Cursor`). */
  openInApp(path: string, app: string): Promise<void>;
  /** Show a system notification. Clicking it brings Kaizen forward on `path`. */
  notify(n: { title: string; body: string; path: string }): Promise<void>;
}

export interface ModuleContext {
  moduleId: string;
  host: HostServices;
  db: DatabaseSync;
  events: ModuleEvents;
  /** Key-value settings, namespaced to this module. */
  settings: ModuleSettings;
  log: Logger;
  /** Kaizen's data folder (where the database and notes live). */
  dataDir: string;
  /**
   * Call another module's procedure (server to server). Modules talk through procedures and
   * events, never each other's tables.
   */
  invoke(moduleId: string, procedure: string, input?: unknown): Promise<unknown>;
  /** Register cleanup (close watchers, kill processes) to run on shutdown. */
  onDispose(fn: () => void | Promise<void>): void;
}

// Procedures are called from the renderer; their input/output must be structured-cloneable.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Procedure = (input: any) => unknown;
export type Procedures = Record<string, Procedure>;

export interface ServerModule<Id extends string = string, P extends Procedures = Procedures> {
  /** Lowercase id, also the IPC namespace: `^[a-z][a-z0-9-]*$`. */
  id: Id;
  name: string;
  description?: string;
  migrations?: Migration[];
  /** Runs once at startup, after migrations. Returns the module's procedures. */
  setup(ctx: ModuleContext): P | Promise<P>;
  /** Runs on shutdown. */
  dispose?(): void | Promise<void>;
}

export function defineServerModule<const Id extends string, P extends Procedures>(
  module: ServerModule<Id, P>,
): ServerModule<Id, P> {
  return module;
}

/** The procedures a server module exposes, as the renderer sees them (always async). */
export type ClientProcedures<M> =
  M extends ServerModule<string, infer P>
    ? {
        [K in keyof P]: P[K] extends (...args: infer A) => infer R
          ? (...args: A) => Promise<Awaited<R>>
          : never;
      }
    : never;

/** Information about a loaded module, as reported by the kernel. */
export interface ModuleInfo {
  id: string;
  name: string;
  description?: string;
  procedures: string[];
}

/** The bridge the preload script exposes on `window.kaizen`. */
export interface KaizenBridge {
  invoke(moduleId: string, procedure: string, input?: unknown): Promise<unknown>;
  onEvent(handler: EventHandler): () => void;
  platform: string;
}

/** What crosses the IPC boundary for every procedure call. */
export type InvokeResult = { ok: true; data: unknown } | { ok: false; error: string };

export const IPC = {
  invoke: 'kaizen:invoke',
  event: 'kaizen:event',
} as const;
