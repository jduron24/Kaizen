import { useState } from 'react';
import { Undo2 } from 'lucide-react';
import { errorMessage, moduleClient, useShell } from '@kaizen/module-sdk/client';
import { DiffModeToggle, DiffView, diffSize, loadDiffMode, type DiffMode } from '@kaizen/changes/diff-view';
import { Button, Spinner, useQuery } from '@kaizen/ui';
import type server from './server';
import type { RunDetail } from './server';

const api = moduleClient<typeof server>('llm');
const count = (n: number) => `${n} file${n === 1 ? '' : 's'}`;

/** What an editing run changed, with Undo. */
export function RunChangesView({ run, onUndone }: { run: RunDetail; onUndone(): void }) {
  const { toast } = useShell();
  const q = useQuery(() => api.changes({ id: run.id }), [run.id, run.status]);
  const [mode, setMode] = useState<DiffMode>(loadDiffMode);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [conflicts, setConflicts] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function undo() {
    setBusy(true);
    setError(null);
    setConflicts(null);
    try {
      const r = await api.undo({ id: run.id });
      if (r.state === 'undone') {
        toast(`Undone. ${count(r.files)} put back.`);
        onUndone();
      } else setConflicts(r.files);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  }

  if (q.error) return <p className="text-xs text-muted">Can't show what changed: {errorMessage(q.error)}</p>;
  if (!q.data) return <Spinner />;
  const { files, sinceStart } = q.data;
  if (files.length === 0) return <p className="text-xs text-muted">No files changed.</p>;

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-[13px] font-medium text-fg">
          {count(files.length)} changed{run.undoneAt ? ' (undone)' : ''}
        </h3>
        <span className="ml-auto" />
        <DiffModeToggle mode={mode} onChange={setMode} />
        {!run.undoneAt &&
          !sinceStart &&
          (confirming ? (
            <>
              <Button size="sm" variant="danger" icon={Undo2} disabled={busy} onClick={() => void undo()}>
                {busy ? 'Undoing…' : `Put ${count(files.length)} back`}
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirming(false)}>
                Cancel
              </Button>
            </>
          ) : (
            <Button size="sm" icon={Undo2} onClick={() => setConfirming(true)}>
              Undo run
            </Button>
          ))}
      </div>
      <p className="text-xs text-muted">
        {sinceStart
          ? "Kaizen was closed during this run, so this shows everything that changed since it started, including your own edits. It can't be undone here."
          : run.undoneAt
            ? 'These files were put back to how they were before the run.'
            : "Nothing is committed: commit what you want to keep from your editor or terminal. Edits you made yourself during the run are included here. Files git ignores aren't tracked."}
      </p>
      {conflicts && (
        <div className="rounded-md border border-amber-500/30 bg-amber-500/5 p-2.5 text-xs">
          <p className="text-amber-400">Nothing was undone. These files changed again after the run, and undoing would lose that work:</p>
          <ul className="mt-1.5 max-h-40 space-y-0.5 overflow-y-auto font-mono text-[11px] text-fg/80">
            {conflicts.map((f) => (
              <li key={f} className="break-all">
                {f}
              </li>
            ))}
          </ul>
        </div>
      )}
      {error && <p className="select-text whitespace-pre-wrap break-words text-xs text-red-400">{error}</p>}
      {files.map((f, i) => (
        <DiffView key={i} file={f} mode={mode} defaultCollapsed={Boolean(run.undoneAt) || (files.length > 1 && diffSize(f) > 400)} />
      ))}
    </section>
  );
}
