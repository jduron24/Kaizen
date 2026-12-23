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
  toast(message: string, kind?: 'info' | 'error'): void;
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

/**
 * A contribution to another module's extension point, e.g. a tab on the project page.
 * The host module documents each point's id and the props its components receive.
 */
export interface ClientExtension {
  /** Extension point id, e.g. `project.tab`. */
  point: string;
  id: string;
  title: string;
  /** Lower comes first. */
  order?: number;
  // Props depend on the extension point.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  component: ComponentType<any>;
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
  /** Commands built when the palette opens, e.g. "Open project: payments-api". */
  dynamicCommands?: () => Promise<ClientCommand[]>;
  extensions?: ClientExtension[];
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

export interface ToastOptions {
  /** Makes the message clickable. It then stays longer, in the corner. Lines after the first are shown smaller. */
  onClick?(): void;
}

export interface ShellContextValue {
  modules: ClientModule[];
  navigate(path: string): void;
  /** Show a short, temporary message. */
  toast(message: string, kind?: 'info' | 'error', opts?: ToastOptions): void;
  /** Set the top-bar breadcrumbs for the current route. The deepest `level` wins. */
  setCrumbs(level: number, parts: string[] | null): void;
}

export const ShellContext = createContext<ShellContextValue | null>(null);

/** Access the app shell (all loaded modules, navigation) from inside a module. */
export function useShell(): ShellContextValue {
  const ctx = useContext(ShellContext);
  if (!ctx) throw new Error('useShell must be used inside the Kaizen shell');
  return ctx;
}

/** Every contribution to an extension point, in order. */
export function useExtensions(point: string): ClientExtension[] {
  const { modules } = useShell();
  return modules
    .flatMap((m) => m.extensions ?? [])
    .filter((e) => e.point === point)
    .sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
}

/** Format an error from a failed procedure call for display. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Set the breadcrumbs shown in the top bar while this component is mounted. */
export function useCrumbs(parts: string[] | null, level = 1): void {
  const { setCrumbs } = useShell();
  const key = parts ? parts.join('\u0000') : null;
  useEffect(() => {
    setCrumbs(level, parts);
    return () => setCrumbs(level, null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, level, setCrumbs]);
}
