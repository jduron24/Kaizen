import { Command } from 'cmdk';
import type { ClientCommand, ClientModule } from '@kaizen/module-sdk/client';
import { navigate } from '../router';

interface Props {
  open: boolean;
  onOpenChange(open: boolean): void;
  modules: ClientModule[];
}

export function CommandPalette({ open, onOpenChange, modules }: Props) {
  const goTo = modules.filter((m) => m.page);
  const groups = new Map<string, ClientCommand[]>();
  for (const m of modules) {
    for (const c of m.commands ?? []) {
      const g = c.group ?? m.title;
      groups.set(g, [...(groups.get(g) ?? []), c]);
    }
  }

  const run = (fn: () => void | Promise<void>) => {
    onOpenChange(false);
    void Promise.resolve(fn()).catch((err) => console.error('[kaizen] command failed', err));
  };

  return (
    <Command.Dialog
      open={open}
      onOpenChange={onOpenChange}
      label="Command palette"
      contentClassName="overflow-hidden rounded-xl border border-border bg-panel shadow-2xl"
    >
      <Command.Input
        autoFocus
        placeholder="Type a command or search…"
        className="w-full border-b border-border bg-transparent px-4 py-3.5 text-sm text-fg outline-none placeholder:text-muted"
      />
      <Command.List className="max-h-[360px] overflow-y-auto p-2">
        <Command.Empty className="px-3 py-6 text-center text-sm text-muted">No results.</Command.Empty>
        <Command.Group heading="Go to">
          {goTo.map((m) => {
            const Icon = m.icon;
            return (
              <Command.Item
                key={m.id}
                value={`go to ${m.title}`}
                onSelect={() => run(() => navigate(`/${m.id}`))}
                className="flex cursor-default items-center justify-between rounded-md px-3 py-2 text-sm text-muted"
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
        {[...groups].map(([heading, cmds]) => (
          <Command.Group key={heading} heading={heading}>
            {cmds.map((c) => (
              <Command.Item
                key={c.id}
                value={`${c.title} ${c.id}`}
                keywords={c.keywords}
                onSelect={() => run(() => c.run({ navigate }))}
                className="cursor-default rounded-md px-3 py-2 text-sm text-muted"
              >
                {c.title}
              </Command.Item>
            ))}
          </Command.Group>
        ))}
      </Command.List>
    </Command.Dialog>
  );
}
