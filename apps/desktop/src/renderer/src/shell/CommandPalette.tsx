import { useEffect, useState } from 'react';
import { Command } from 'cmdk';
import type { ClientCommand, ClientModule, ShellContextValue } from '@kaizen/module-sdk/client';
import { navigate } from '../router';

interface Props {
  open: boolean;
  onOpenChange(open: boolean): void;
  modules: ClientModule[];
  toast: ShellContextValue['toast'];
}

export function CommandPalette({ open, onOpenChange, modules, toast }: Props) {
  const [dynamic, setDynamic] = useState<ClientCommand[]>([]);
  const [search, setSearch] = useState('');

  // Load dynamic commands (open project X, open note Y) each time the palette opens.
  useEffect(() => {
    if (!open) return;
    setSearch('');
    let alive = true;
    void Promise.allSettled(modules.map((m) => m.dynamicCommands?.() ?? Promise.resolve([]))).then((results) => {
      if (!alive) return;
      setDynamic(results.flatMap((r) => (r.status === 'fulfilled' ? r.value : [])));
    });
    return () => {
      alive = false;
    };
  }, [open, modules]);

  const goTo = modules.filter((m) => m.page);
  const groups = new Map<string, ClientCommand[]>();
  for (const m of modules) {
    for (const c of m.commands ?? []) {
      const g = c.group ?? m.title;
      groups.set(g, [...(groups.get(g) ?? []), c]);
    }
  }
  // Dynamic commands only show when searching, so the default list stays short.
  const dynamicGroups = new Map<string, ClientCommand[]>();
  if (search.trim()) {
    for (const c of dynamic) {
      const g = c.group ?? 'More';
      dynamicGroups.set(g, [...(dynamicGroups.get(g) ?? []), c]);
    }
  }

  const run = (cmd: ClientCommand) => {
    onOpenChange(false);
    void Promise.resolve()
      .then(() => cmd.run({ navigate, toast }))
      .catch((err: unknown) => toast(err instanceof Error ? err.message : String(err), 'error'));
  };

  const item = 'cursor-default rounded-md px-3 py-2 text-sm text-muted';
  return (
    <Command.Dialog
      open={open}
      onOpenChange={onOpenChange}
      label="Command palette"
      contentClassName="overflow-hidden rounded-xl border border-border bg-panel shadow-2xl"
    >
      <Command.Input
        autoFocus
        value={search}
        onValueChange={setSearch}
        placeholder="Type a command, project or note…"
        className="w-full border-b border-border bg-transparent px-4 py-3.5 text-sm text-fg outline-none placeholder:text-muted"
      />
      <Command.List className="max-h-[380px] overflow-y-auto p-2">
        <Command.Empty className="px-3 py-6 text-center text-sm text-muted">No results.</Command.Empty>
        <Command.Group heading="Go to">
          {goTo.map((m) => {
            const Icon = m.icon;
            return (
              <Command.Item
                key={m.id}
                value={`go to ${m.title}`}
                onSelect={() => run({ id: `go.${m.id}`, title: m.title, run: () => navigate(`/${m.id}`) })}
                className={`${item} flex items-center justify-between`}
              >
                <span className="flex items-center gap-2.5">
                  <Icon className="h-4 w-4" />
                  {m.title}
                </span>
                {m.nav?.shortcut && <kbd className="font-mono text-[11px]">g {m.nav.shortcut}</kbd>}
              </Command.Item>
            );
          })}
        </Command.Group>
        {[...groups, ...dynamicGroups].map(([heading, cmds]) => (
          <Command.Group key={heading} heading={heading}>
            {cmds.map((c) => (
              <Command.Item key={c.id} value={`${c.title} ${c.id}`} keywords={c.keywords} onSelect={() => run(c)} className={item}>
                {c.title}
              </Command.Item>
            ))}
          </Command.Group>
        ))}
      </Command.List>
    </Command.Dialog>
  );
}
