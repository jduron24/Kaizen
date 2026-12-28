import { useCallback, useEffect, useRef, useState } from 'react';
import { Plus, SquareTerminal, X } from 'lucide-react';
import { defineClientModule, errorMessage, useCrumbs, useKaizenEvents, useShell } from '@kaizen/module-sdk/client';
import { Button, EmptyState, Spinner } from '@kaizen/ui';
import { projectsApi, sharedId, type ProjectTabProps } from '@kaizen/projects/client';
import type { TerminalInfo } from './server';
import { CommandNotes } from './commands';
import { forgetClosed, screenFor, terminalApi as api } from './screens';

const label = (t: TerminalInfo) => t.title ?? t.running ?? `Terminal ${t.number}`;

/** The tab last shown in each project, to come back to it. */
const lastShown = new Map<string, string>();
/** First terminals being started, so a page that mounts twice starts only one. */
const starting = new Map<string, Promise<TerminalInfo>>();

function firstTerminal(projectId: string): Promise<TerminalInfo> {
  let p = starting.get(projectId);
  if (!p) {
    p = api.create({ projectId }).finally(() => starting.delete(projectId));
    starting.set(projectId, p);
  }
  return p;
}

function TerminalScreen({ id, onShortcut }: { id: string; onShortcut(e: KeyboardEvent): boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const shortcut = useRef(onShortcut);
  shortcut.current = onShortcut;

  useEffect(() => {
    const el = box.current!;
    const s = screenFor(id);
    el.append(s.element);
    if (!s.term.element) s.term.open(s.element);
    s.onShortcut = (e) => shortcut.current(e);
    const fit = () => {
      if (el.clientWidth && el.clientHeight) s.fit.fit();
    };
    fit();
    s.term.focus();
    const resized = new ResizeObserver(fit);
    resized.observe(el);
    return () => {
      resized.disconnect();
      s.onShortcut = null;
      s.element.remove();
    };
  }, [id]);

  return <div ref={box} className="min-h-0 flex-1 overflow-hidden p-2" />;
}

function TabButton({ t, active, onSelect, onClose, onRename }: { t: TerminalInfo; active: boolean; onSelect(): void; onClose(): void; onRename(title: string): void }) {
  const [name, setName] = useState<string | null>(null);
  const cancelled = useRef(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (active) ref.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [active]);

  return (
    <div ref={ref} className={`group flex h-7 shrink-0 items-center rounded-md text-xs ${active ? 'bg-raised text-fg' : 'text-muted hover:text-fg'}`}>
      {name === null ? (
        <button
          role="tab"
          aria-selected={active}
          title={`${t.running ? `Running ${t.running}. ` : ''}Double-click to rename`}
          onClick={onSelect}
          onDoubleClick={() => {
            cancelled.current = false;
            setName(t.title ?? '');
          }}
          className="flex h-full items-center gap-1.5 pl-2.5"
        >
          {t.running && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />}
          <span className="max-w-40 truncate">{label(t)}</span>
        </button>
      ) : (
        <input
          autoFocus
          aria-label="Terminal name"
          maxLength={60}
          placeholder={`Terminal ${t.number}`}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onBlur={() => {
            if (!cancelled.current) onRename(name);
            setName(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') cancelled.current = true;
            if (e.key === 'Enter' || e.key === 'Escape') e.currentTarget.blur();
          }}
          className="ml-2 w-32 bg-transparent text-fg outline-none"
        />
      )}
      <button aria-label={`Close ${label(t)}`} title="Close (⌘W)" onClick={onClose} className={`mx-1 rounded p-0.5 hover:bg-border ${active ? '' : 'opacity-0 focus:opacity-100 group-hover:opacity-100'}`}>
        <X className="h-3 w-3" />
      </button>
    </div>
  );
}

/** Project tab. Route: /<terminal id>, or nothing for the last one shown. */
function TerminalTab({ project, subpath }: ProjectTabProps) {
  const { navigate, toast } = useShell();
  const [tabs, setTabs] = useState<TerminalInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const known = useRef<string[]>([]);
  const wanted = subpath.split('/').filter(Boolean)[0] ?? lastShown.get(project.id);
  const active = tabs?.find((t) => t.id === wanted) ?? tabs?.at(-1);
  const base = `/projects/${project.id}/terminal`;

  const load = useCallback(async () => {
    const list = await api.list({ projectId: project.id });
    const ids = list.map((t) => t.id);
    forgetClosed(ids, known.current);
    known.current = ids;
    setTabs(list);
    return list;
  }, [project.id]);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        if ((await api.list({ projectId: project.id })).length === 0) await firstTerminal(project.id);
        if (alive) await load();
      } catch (err) {
        if (alive) {
          setTabs([]);
          setError(errorMessage(err));
        }
      }
    })();
    // Tabs are named after what's running in them, which only polling can tell.
    const t = setInterval(() => void load().catch(() => {}), 2000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [project.id, load]);

  useKaizenEvents((e) => {
    if (e.type === 'terminal.changed' && (e.payload as { projectId: string }).projectId === project.id) void load().catch(() => {});
  });
  useEffect(() => {
    if (!active) return;
    lastShown.set(project.id, active.id);
    if (!subpath.split('/').some(Boolean)) navigate(`/projects/${project.id}/terminal/${active.id}`); // so others can tell which one is on screen
  }, [project.id, active?.id, subpath, navigate]);
  useCrumbs(active ? [project.name, 'Terminal', label(active)] : null, 2);

  const show = (id: string) => navigate(`${base}/${id}`);

  async function create() {
    try {
      const size = active && screenFor(active.id).term;
      const t = await api.create({ projectId: project.id, cols: size?.cols, rows: size?.rows });
      setError(null);
      await load();
      show(t.id);
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  }

  async function close(id: string) {
    try {
      const before = await api.list({ projectId: project.id });
      const i = before.findIndex((t) => t.id === id);
      const t = before[i];
      if (!t) return;
      if (t.running && !window.confirm(`Close "${label(t)}"?\n\n${t.running} is still running in it and will be stopped.`)) return;
      const next = before[i + 1] ?? before[i - 1];
      await api.close({ id });
      if (id === active?.id && next) show(next.id);
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  }

  async function rename(id: string, title: string) {
    try {
      await api.rename({ id, title });
      if (id === active?.id) screenFor(id).term.focus();
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  }

  function onShortcut(e: KeyboardEvent): boolean {
    if (!e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return false;
    if (e.key === 't') void create();
    else if (e.key === 'w' && active) void close(active.id);
    else if (/^[1-9]$/.test(e.key)) {
      const t = e.key === '9' ? tabs?.at(-1) : tabs?.[Number(e.key) - 1];
      if (t) show(t.id);
    } else return false;
    return true;
  }

  if (!tabs) return <Spinner />;
  const notes = (
    <CommandNotes
      projectId={sharedId(project)}
      onCopied={() => active && screenFor(active.id).term.focus()}
      onInsert={
        active &&
        ((command) => {
          const { term } = screenFor(active.id);
          term.paste(command);
          term.focus();
        })
      }
    />
  );
  if (!active)
    return (
      <div className="space-y-3">
        {notes}
        <EmptyState
          icon={SquareTerminal}
          title={error ? "Couldn't start a terminal" : 'No terminals open'}
          action={
            <Button size="sm" icon={Plus} onClick={() => void create()}>
              New terminal
            </Button>
          }
        >
          {error ?? `Opens your shell in ${project.name}'s folder.`}
        </EmptyState>
      </div>
    );

  return (
    <div className="flex h-[calc(100vh-15.5rem)] min-h-96 flex-col gap-3">
      {notes}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-bg">
        <div className="flex items-center gap-1 border-b border-border bg-panel p-1">
          <div role="tablist" aria-label="Terminals" className="flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none]">
            {tabs.map((t) => (
              <TabButton key={t.id} t={t} active={t.id === active.id} onSelect={() => show(t.id)} onClose={() => void close(t.id)} onRename={(title) => void rename(t.id, title)} />
            ))}
          </div>
          <Button size="sm" variant="ghost" icon={Plus} title="New terminal (⌘T)" aria-label="New terminal" onClick={() => void create()} />
        </div>
        {active.exitCode !== null && <p className="border-b border-border px-3 py-1.5 text-xs text-red-400">Your shell stopped right after starting (exit code {active.exitCode}).</p>}
        <TerminalScreen key={active.id} id={active.id} onShortcut={onShortcut} />
      </div>
    </div>
  );
}

export default defineClientModule({
  id: 'terminal',
  title: 'Terminal',
  icon: SquareTerminal,
  extensions: [{ point: 'project.tab', id: 'terminal', title: 'Terminal', order: 7, component: TerminalTab }],
  async dynamicCommands() {
    const [projects, open] = await Promise.all([projectsApi.list({ includeArchived: false, includeWorktrees: true }), api.list()]);
    return projects.flatMap((p) => {
      const terminals = open.filter((t) => t.projectId === p.id);
      return [
        ...terminals.map((t) => ({
          id: `terminal.show.${t.id}`,
          title: `Terminal: ${p.name} · ${label(t)}`,
          keywords: [p.name, 'shell', 'tab', t.running ?? ''],
          run: ({ navigate }: { navigate(path: string): void }) => navigate(`/projects/${p.id}/terminal/${t.id}`),
        })),
        {
          id: `terminal.new.${p.id}`,
          title: `New terminal in ${p.name}`,
          keywords: [p.name, 'shell', 'cli', 'tab'],
          run: async ({ navigate }: { navigate(path: string): void }) => {
            const t = await api.create({ projectId: p.id });
            navigate(`/projects/${p.id}/terminal/${t.id}`);
          },
        },
      ];
    });
  },
});
