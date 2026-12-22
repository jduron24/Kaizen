import { useEffect, useState } from 'react';
import { Check, ChevronDown, GitBranch, GitBranchPlus, RefreshCw } from 'lucide-react';
import { errorMessage, useKaizenEvents, useShell } from '@kaizen/module-sdk/client';
import { Badge, Button, Input, Select, relativeTime, useQuery } from '@kaizen/ui';
import type { BranchChoice, BranchList, BranchRef } from '@kaizen/git';
import { projectsApi as api } from './api';
import { branchNameProblem } from './branchName';

const keyOf = (b: BranchRef) => `${b.remote ? 'remote' : 'local'}:${b.name}`;
const CURRENT_COMMIT = 'commit';

function CarryNote({ changes }: { changes: number }) {
  if (!changes) return null;
  return (
    <p className="text-[11px] text-muted">
      Your {changes} changed file{changes === 1 ? '' : 's'} will come with you. If they clash, nothing happens.
    </p>
  );
}

const ErrorText = ({ children }: { children: string | null }) =>
  children ? <p className="select-text whitespace-pre-wrap break-words text-xs text-red-400">{children}</p> : null;

function SwitchPanel({ projectId, list, changes, onList, onDone }: { projectId: string; list: BranchList; changes: number; onList(l: BranchList | null): void; onDone(): void }) {
  const { toast } = useShell();
  const [filter, setFilter] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const matches = list.branches.filter((b) => !b.hasLocal && b.name.toLowerCase().includes(filter.trim().toLowerCase()));
  const groups = [
    { title: 'On this Mac', branches: matches.filter((b) => !b.remote) },
    { title: 'Only on the remote', branches: matches.filter((b) => b.remote) },
  ].filter((g) => g.branches.length);

  async function act(key: string, fn: () => Promise<void>) {
    if (busy) return;
    setBusy(key);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  const switchTo = (b: BranchChoice) =>
    act(keyOf(b), async () => {
      const r = await api.switchBranch({ id: projectId, name: b.name, remote: b.remote });
      toast(r.stale ? `On ${r.branch}, as of the last fetch: the remote couldn't be reached.` : `Switched to ${r.branch}`);
      onDone();
    });

  return (
    <div className="space-y-2 rounded-md border border-border bg-bg p-2.5">
      <div className="flex gap-2">
        <Input autoFocus aria-label="Find a branch" placeholder="Find a branch" value={filter} onChange={(e) => setFilter(e.target.value)} />
        <Button
          icon={RefreshCw}
          title="Get new branches from the remote"
          aria-label="Get new branches from the remote"
          disabled={busy !== null}
          onClick={() => void act('fetch', async () => onList(await api.refreshBranches({ id: projectId })))}
        />
      </div>
      <div className="max-h-64 overflow-y-auto">
        {groups.map((g) => (
          <div key={g.title} className="mb-1.5">
            <p className="px-1.5 py-1 text-[11px] text-muted">{g.title}</p>
            {g.branches.map((b) => (
              <button
                key={keyOf(b)}
                disabled={b.current || busy !== null}
                title={b.subject}
                onClick={() => void switchTo(b)}
                className="flex w-full items-center gap-2 rounded px-1.5 py-1 text-left text-xs enabled:hover:bg-raised disabled:opacity-70"
              >
                <span className="min-w-0 flex-1 truncate font-mono text-fg">{b.short}</span>
                {b.current ? <Check className="h-3.5 w-3.5 shrink-0 text-accent" /> : <span className="shrink-0 text-muted">{busy === keyOf(b) ? 'Switching…' : relativeTime(b.date)}</span>}
              </button>
            ))}
          </div>
        ))}
        {!groups.length && <p className="px-1.5 py-1 text-xs text-muted">No branch matches.</p>}
      </div>
      {busy === 'fetch' && <p className="text-[11px] text-muted">Checking the remote…</p>}
      <CarryNote changes={changes} />
      <ErrorText>{error}</ErrorText>
    </div>
  );
}

function CreatePanel({ projectId, list, changes, onDone }: { projectId: string; list: BranchList; changes: number; onDone(): void }) {
  const { toast } = useShell();
  const [name, setName] = useState('');
  const [base, setBase] = useState(list.detachedAt || !list.defaultBase ? CURRENT_COMMIT : keyOf(list.defaultBase));
  const [switchTo, setSwitchTo] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const problem = branchNameProblem(name, list.branches);
  const from = list.branches.find((b) => keyOf(b) === base) ?? null;
  const locals = list.branches.filter((b) => !b.remote);
  const remotes = list.branches.filter((b) => b.remote);

  async function create() {
    if (!name || problem || busy) return;
    setBusy(true);
    setError(null);
    try {
      const { branch } = await api.createBranch({ id: projectId, name, base: from && { name: from.name, remote: from.remote }, switchTo });
      toast(switchTo ? `Created ${branch} and switched to it` : `Created ${branch}`);
      onDone();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const options = (bs: BranchChoice[]) =>
    bs.map((b) => (
      <option key={keyOf(b)} value={keyOf(b)}>
        {b.name}
      </option>
    ));

  return (
    <form
      className="space-y-2.5 rounded-md border border-border bg-bg p-2.5"
      onSubmit={(e) => {
        e.preventDefault();
        void create();
      }}
    >
      <label className="block space-y-1 text-xs text-muted">
        <span>Name</span>
        <Input autoFocus spellCheck={false} className="font-mono" placeholder="feat/login" value={name} onChange={(e) => setName(e.target.value.replace(/\s+/g, '-'))} />
      </label>
      {problem && <p className="text-xs text-red-400">{problem}</p>}
      <label className="block space-y-1 text-xs text-muted">
        <span>Based on</span>
        <Select value={from ? base : CURRENT_COMMIT} onChange={(e) => setBase(e.target.value)}>
          {(list.detachedAt || !from) && <option value={CURRENT_COMMIT}>Current commit{list.detachedAt ? ` (${list.detachedAt.slice(0, 7)})` : ''}</option>}
          <optgroup label="On this Mac">{options(locals)}</optgroup>
          {remotes.length > 0 && <optgroup label="On the remote">{options(remotes)}</optgroup>}
        </Select>
      </label>
      {from?.remote && <p className="text-[11px] text-muted">Gets the latest {from.short} first.</p>}
      <label className="flex items-center gap-1.5 text-xs text-fg">
        <input type="checkbox" className="accent-accent" checked={switchTo} onChange={(e) => setSwitchTo(e.target.checked)} />
        Switch to it now
      </label>
      {switchTo && <CarryNote changes={changes} />}
      <div className="flex items-center gap-2">
        <Button type="submit" size="sm" variant="primary" icon={GitBranchPlus} disabled={busy || !name || problem !== null}>
          {busy ? 'Creating…' : 'Create branch'}
        </Button>
        <span className="text-[11px] text-muted">Nothing is pushed.</span>
      </div>
      <ErrorText>{error}</ErrorText>
    </form>
  );
}

/** Repository card rows: the branch you're on, switching to another, and creating one. */
export function Branches({ projectId, current, changes, onChanged }: { projectId: string; current: string | null; changes: number; onChanged(): void }) {
  const q = useQuery(() => api.branches({ id: projectId }), [projectId, current]);
  const [open, setOpen] = useState<'switch' | 'create' | null>(null);
  const { reload } = q;
  useEffect(() => {
    window.addEventListener('focus', reload); // you may have made branches elsewhere
    return () => window.removeEventListener('focus', reload);
  }, [reload]);
  useKaizenEvents((e) => {
    if (e.type.startsWith('project.branch.') && (e.payload as { id?: string }).id === projectId) reload();
  });

  const list = q.data;
  const toggle = (panel: 'switch' | 'create') => setOpen((o) => (o === panel ? null : panel));
  const done = () => {
    setOpen(null);
    onChanged();
  };

  return (
    <div className="space-y-2">
      <div className="flex justify-between gap-3">
        <dt className="text-muted">Branch</dt>
        <dd className="min-w-0 truncate font-mono" title={current ?? undefined}>
          {current ?? <Badge tone="accent">not on a branch</Badge>}
        </dd>
      </div>
      {list && (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" icon={GitBranch} aria-expanded={open === 'switch'} onClick={() => toggle('switch')}>
            Switch branch <ChevronDown className={`h-3 w-3 transition-transform ${open === 'switch' ? 'rotate-180' : ''}`} />
          </Button>
          <Button size="sm" icon={GitBranchPlus} aria-expanded={open === 'create'} onClick={() => toggle('create')}>
            New branch
          </Button>
        </div>
      )}
      {q.error && <ErrorText>{q.error}</ErrorText>}
      {list && open === 'switch' && <SwitchPanel projectId={projectId} list={list} changes={changes} onList={(l) => l && q.setData(l)} onDone={done} />}
      {list && open === 'create' && <CreatePanel projectId={projectId} list={list} changes={changes} onDone={done} />}
    </div>
  );
}
