/**
 * Client half of the module contract: runs in the renderer.
 */
import { createContext, useContext, useEffect, useRef, type ComponentType } from 'react';
import type { ClientProcedures, KaizenBridge, KaizenEvent, ServerModule } from './index';

declare global {
  interface Window {
    kaizen: KaizenBridge;
  }
}

export interface CommandContext {
  navigate(path: string): void;
}

export interface ClientCommand {
  id: string;
  title: string;
  /** Group heading in the ⌘K palette. Defaults to the module's title. */
  group?: string;
  keywords?: string[];
  run(ctx: CommandContext): void | Promise<void>;
}

export interface ClientWidget {
  id: string;
  title: string;
  component: ComponentType;
  /** Columns to span in the Today grid (1–3). */
  span?: 1 | 2 | 3;
  /** Lower comes first. */
  order?: number;
}

export interface PageProps {
  /** The rest of the route after `/<moduleId>`, e.g. `/payments-api/notes`. */
  subpath: string;
}

export interface ClientModule {
  id: string;
  title: string;
  icon: ComponentType<{ className?: string }>;
  /** Show in the nav rail. `shortcut` is the key pressed after `g` (e.g. `g t`). */
  nav?: { order: number; position?: 'top' | 'bottom'; shortcut?: string };
  page?: ComponentType<PageProps>;
  widgets?: ClientWidget[];
  commands?: ClientCommand[];
}

export function defineClientModule(module: ClientModule): ClientModule {
  return module;
}

/**
 * A typed client for a server module's procedures.
 *
 *   import type server from './server';
 *   const api = moduleClient<typeof server>('today');
 *   await api.someProcedure(input);
 */
export function moduleClient<M extends ServerModule>(id: M['id']): ClientProcedures<M> {
  return new Proxy({} as ClientProcedures<M>, {
    get(_target, procedure) {
      if (typeof procedure !== 'string') return undefined;
      return (input?: unknown) => window.kaizen.invoke(id, procedure, input);
    },
  });
}

/** Subscribe to kernel events for the lifetime of the component. */
export function useKaizenEvents(handler: (event: KaizenEvent) => void): void {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => window.kaizen.onEvent((e) => ref.current(e)), []);
}

export interface ShellContextValue {
  modules: ClientModule[];
  navigate(path: string): void;
}

export const ShellContext = createContext<ShellContextValue | null>(null);

/** Access the app shell (all loaded modules, navigation) from inside a module. */
export function useShell(): ShellContextValue {
  const ctx = useContext(ShellContext);
  if (!ctx) throw new Error('useShell must be used inside the Kaizen shell');
  return ctx;
}
