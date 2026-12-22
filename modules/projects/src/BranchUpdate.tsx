import { useEffect, useRef, useState } from 'react';
import { GitMerge, RefreshCw, Undo2 } from 'lucide-react';
import { errorMessage, useKaizenEvents, useShell } from '@kaizen/module-sdk/client';
import { Button, useQuery } from '@kaizen/ui';
import type { UpdatePlan } from '@kaizen/git';
import { projectsApi as api } from './api';

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

/** Repository card row: how far the branch is behind main, with a checked, confirmed, undoable merge. */
export function BranchUpdate({ projectId, onChanged }: { projectId: string; onChanged(): void }) {
  const { toast } = useShell();
  const q = useQuery(() => api.branchUpdate({ id: projectId }), [projectId]);
  const [plan, setPlan] = useState<UpdatePlan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'check' | 'merge' | 'undo' | null>(null);
  const { reload } = q;

  // You may have committed or switched branches elsewhere: refresh this and the rest of the card.
  const changed = useRef(onChanged);
  changed.current = onChanged;
  useEffect(() => {
    const refresh = () => {
      reload();
      changed.current();
    };
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [reload]);

  useKaizenEvents((e) => {
    if ((e.type === 'project.branch.switched' || e.type === 'project.branch.created') && (e.payload as { id?: string }).id === projectId) reload();
  });

  const s = q.data;
  const branch = s?.branch;
  useEffect(() => {
    setPlan(null);
    setError(null);
  }, [projectId, branch]);

  if (!s || !s.base || !s.branch || s.onBase) return null;

  async function act(kind: 'check' | 'merge' | 'undo', fn: () => Promise<void>) {
    setBusy(kind);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setPlan(null);
      setError(errorMessage(err));
    } finally {
      setBusy(null);
      reload();
    }
  }

  const check = () => act('check', async () => setPlan(await api.checkBranchUpdate({ id: projectId })));
  const merge = (p: Extract<UpdatePlan, { state: 'ready' }>) =>
    act('merge', async () => {
      await api.applyBranchUpdate({ id: projectId, branch: p.branch, head: p.head, target: p.target });
      setPlan(null);
      toast(`Merged ${count(p.commits, 'commit')} from ${p.base} into ${p.branch}`);
      onChanged();
    });
  const undo = () =>
    act('undo', async () => {
      await api.undoBranchUpdate({ id: projectId });
      setPlan(null);
      toast(`Update undone. ${s.branch} is back to where it was.`);
      onChanged();
    });

  return (
    <div className="space-y-2">
      <div className="flex justify-between gap-3">
        <dt className="font-mono text-muted">{s.base}</dt>
        {s.behind ? (
          <dd className="text-accent">{count(s.behind, 'commit')} behind</dd>
        ) : plan?.state === 'up-to-date' || s.canUndo ? (
          <dd className="text-emerald-400">up to date</dd>
        ) : (
          <dd className="text-muted">up to date at last fetch</dd>
        )}
      </div>

      {plan?.state === 'ready' ? (
        <div className="rounded-md border border-border bg-bg p-2.5">
          <p className="text-xs text-fg">
            No conflicts. Merge {count(plan.commits, 'commit')} from <span className="font-mono">{plan.base}</span> into{' '}
            <span className="break-all font-mono">{plan.branch}</span>?
          </p>
          <p className="mt-1 text-[11px] text-muted">Changes your local branch only. Nothing is pushed.</p>
          <div className="mt-2 flex gap-2">
            <Button size="sm" variant="primary" icon={GitMerge} disabled={busy !== null} onClick={() => void merge(plan)}>
              {busy === 'merge' ? 'Merging…' : 'Merge'}
            </Button>
            <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => setPlan(null)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" icon={s.behind ? GitMerge : RefreshCw} disabled={busy !== null || Boolean(s.blocked)} onClick={() => void check()}>
            {busy === 'check' ? `Checking ${s.base}…` : s.behind ? `Update from ${s.base}` : `Check for new ${s.base}`}
          </Button>
          {s.canUndo && (
            <Button size="sm" variant="ghost" icon={Undo2} disabled={busy !== null} onClick={() => void undo()}>
              {busy === 'undo' ? 'Undoing…' : 'Undo update'}
            </Button>
          )}
        </div>
      )}

      {s.blocked && <p className="text-xs text-muted">{s.blocked}</p>}
      {plan?.state === 'up-to-date' && <p className="text-xs text-muted">Already has everything on {plan.base}.</p>}
      {plan?.state === 'conflicts' && (
        <div className="rounded-md border border-amber-500/30 bg-amber-500/5 p-2.5 text-xs">
          <p className="text-amber-400">
            {plan.base} conflicts with this branch in {count(plan.files.length, 'file')}. Nothing was changed. Merge it in your editor to resolve them:
          </p>
          <ul className="mt-1.5 max-h-40 space-y-0.5 overflow-y-auto font-mono text-[11px] text-fg/80">
            {plan.files.map((f) => (
              <li key={f} className="break-all">
                {f}
              </li>
            ))}
          </ul>
        </div>
      )}
      {error && <p className="select-text whitespace-pre-wrap break-words text-xs text-red-400">{error}</p>}
    </div>
  );
}
