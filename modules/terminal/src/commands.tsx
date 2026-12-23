import { useState } from 'react';
import { ChevronDown, ChevronRight, Copy, Pencil, Plus, TextCursorInput, Trash2 } from 'lucide-react';
import { errorMessage, useKaizenEvents, useShell } from '@kaizen/module-sdk/client';
import { Button, Input, useQuery } from '@kaizen/ui';
import type { SavedCommand } from './server';
import { terminalApi as api } from './screens';

const OPEN_KEY = 'kaizen.terminal.commands';

function CommandForm({ initial, onSave, onCancel }: { initial?: SavedCommand; onSave(command: string, note: string): Promise<boolean>; onCancel(): void }) {
  const [command, setCommand] = useState(initial?.command ?? '');
  const [note, setNote] = useState(initial?.note ?? '');
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="flex items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (!command.trim() || busy) return;
        setBusy(true);
        void onSave(command, note).then((saved) => !saved && setBusy(false));
      }}
      onKeyDown={(e) => e.key === 'Escape' && onCancel()}
    >
      <Input autoFocus aria-label="Command" placeholder="Command, e.g. pnpm dev" maxLength={2000} value={command} onChange={(e) => setCommand(e.target.value)} className="min-w-0 flex-[3] font-mono text-xs" spellCheck={false} autoCapitalize="off" autoCorrect="off" />
      <Input aria-label="What it does" placeholder="What it does (optional)" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} className="min-w-0 flex-[2] text-xs" />
      <Button size="sm" variant="primary" type="submit" disabled={!command.trim() || busy}>
        Save
      </Button>
      <Button size="sm" variant="ghost" type="button" onClick={onCancel}>
        Cancel
      </Button>
    </form>
  );
}

const action = 'shrink-0 rounded p-1 text-muted hover:bg-border hover:text-fg disabled:pointer-events-none disabled:opacity-40';

/** Handy commands for a project, above its terminals. */
export function CommandNotes({ projectId, onCopied, onInsert }: { projectId: string; /** Copied, so get ready for a paste. */ onCopied(): void; /** Missing when no terminal is open. */ onInsert?(command: string): void }) {
  const { toast } = useShell();
  const [open, setOpen] = useState(() => localStorage.getItem(OPEN_KEY) !== 'closed');
  /** The command being edited, or `new`. */
  const [editing, setEditing] = useState<string | null>(null);
  const q = useQuery(() => api.commands({ projectId }), [projectId]);
  useKaizenEvents((e) => {
    if (e.type === 'terminal.commands' && (e.payload as { projectId: string }).projectId === projectId) q.reload();
  });
  const commands = q.data ?? [];

  function toggle(next: boolean) {
    localStorage.setItem(OPEN_KEY, next ? 'open' : 'closed');
    setOpen(next);
  }

  async function save(id: string | undefined, command: string, note: string): Promise<boolean> {
    try {
      await api.saveCommand({ id, projectId, command, note });
      setEditing(null);
      return true;
    } catch (err) {
      toast(errorMessage(err), 'error');
      return false;
    }
  }

  async function copy(command: string) {
    try {
      await navigator.clipboard.writeText(command);
      toast('Copied. Paste it with ⌘V.');
      onCopied();
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  }

  async function remove(c: SavedCommand) {
    if (!window.confirm(`Delete this command?\n\n${c.command}`)) return;
    await api.removeCommand({ id: c.id }).catch((err: unknown) => toast(errorMessage(err), 'error'));
  }

  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <section aria-label="Commands" className="shrink-0 rounded-lg border border-border bg-panel">
      <div className="flex h-9 items-center justify-between pl-2 pr-1">
        <button aria-expanded={open} onClick={() => toggle(!open)} className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-muted hover:text-fg">
          <Chevron className="h-3.5 w-3.5" /> Commands{!open && commands.length > 0 && ` (${commands.length})`}
        </button>
        <Button
          size="sm"
          variant="ghost"
          icon={Plus}
          onClick={() => {
            toggle(true);
            setEditing('new');
          }}
        >
          Add
        </Button>
      </div>
      {open && (
        <div className="max-h-44 space-y-1 overflow-y-auto px-2 pb-2">
          {editing === 'new' && <CommandForm onSave={(c, n) => save(undefined, c, n)} onCancel={() => setEditing(null)} />}
          {q.error && <p className="text-xs text-red-400">{q.error}</p>}
          {q.data?.length === 0 && editing !== 'new' && <p className="px-1 pb-1 text-xs text-muted">Keep the commands you use here. Click one to copy it.</p>}
          <ul className="grid grid-cols-1 gap-x-3 gap-y-0.5 lg:grid-cols-2">
            {commands.map((c) =>
              editing === c.id ? (
                <li key={c.id} className="col-span-full">
                  <CommandForm initial={c} onSave={(command, note) => save(c.id, command, note)} onCancel={() => setEditing(null)} />
                </li>
              ) : (
                <li key={c.id} className="group flex min-w-0 items-center gap-0.5 rounded-md pr-1 hover:bg-raised">
                  <button title={`Copy: ${c.command}`} onClick={() => void copy(c.command)} className="flex min-w-0 flex-1 items-center gap-2 px-1.5 py-1.5 text-left text-xs">
                    <Copy className="h-3 w-3 shrink-0 text-muted" />
                    <code className="truncate font-mono text-fg">{c.command}</code>
                    {c.note && <span className="min-w-0 shrink-[2] truncate text-muted">{c.note}</span>}
                  </button>
                  <span className="flex opacity-0 focus-within:opacity-100 group-hover:opacity-100">
                    <button className={action} title="Type it into the terminal, without running it" aria-label={`Type ${c.command} into the terminal`} disabled={!onInsert} onClick={() => onInsert?.(c.command)}>
                      <TextCursorInput className="h-3.5 w-3.5" />
                    </button>
                    <button className={action} title="Edit" aria-label={`Edit ${c.command}`} onClick={() => setEditing(c.id)}>
                      <Pencil className="h-3.5 w-3.5" />
                    </button>
                    <button className={action} title="Delete" aria-label={`Delete ${c.command}`} onClick={() => void remove(c)}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </span>
                </li>
              ),
            )}
          </ul>
        </div>
      )}
    </section>
  );
}
