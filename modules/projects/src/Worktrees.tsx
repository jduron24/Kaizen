import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, FolderGit2, GitBranch, Plus } from 'lucide-react';
import { errorMessage, useKaizenEvents, useShell } from '@kaizen/module-sdk/client';
import { Button, Input, Select, Spinner, shortPath, useQuery } from '@kaizen/ui';
import type { BranchChoice, BranchRef, WorktreeBranch } from '@kaizen/git';
import type { ProjectDetail, ProjectWorktree } from './server';
import { projectsApi as api } from './api';
import { branchNameProblem, worktreeFolder } from './branchName';

const keyOf = (b: BranchRef) => `${b.remote ? 'remote' : 'local'}:${b.name}`;

/** Projects with a chat answering right now. Empty if the LLM Hub isn't loaded. */
function useAnswering(): Set<string> {
  const { modules } = useShell();
  const available = modules.some((m) => m.id === 'llm');
  const q = useQuery(async () => (available ? ((await window.kaizen.invoke('llm', 'activeChats')) as { projectId: string; running: boolean }[]) : []), [available]);
  useKaizenEvents((e) => {
    if (e.type === 'llm.run.started' || e.type === 'llm.run.finished') q.reload();
  });
  return new Set((q.data ?? []).filter((c) => c.running).map((c) => c.projectId));
}

const Dot = () => <span title="Answering" className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-accent" />;

function NewWorktree({ projectId, folder, open, onCancel, onCreated }: { projectId: string; folder: string; /** Branches that already have a folder. */ open: Set<string>; onCancel(): void; onCreated(id: string, name: string): void }) {
  const q = useQuery(() => api.branches({ id: projectId }), [projectId]);
  const [kind, setKind] = useState<'new' | 'existing'>('new');
  const [name, setName] = useState('');
  const [base, setBase] = useState<string | null>(null);
  const [picked, setPicked] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (q.error) return <p className="p-3 text-xs text-red-400">{q.error}</p>;
  if (q.loading && !q.data) return <div className="p-3"><Spinner /></div>;
  if (!q.data) return <p className="p-3 text-xs text-muted">Make a first commit before adding a worktree.</p>;

  const { branches, defaultBase } = q.data;
  const from = branches.find((b) => keyOf(b) === (base ?? (defaultBase && keyOf(defaultBase)))) ?? null;
  const free = branches.filter((b) => (b.remote ? !b.hasLocal : !open.has(b.name)));
  const existing = free.find((b) => keyOf(b) === picked) ?? null;
  const problem = kind === 'new' ? branchNameProblem(name, branches) : null;
  const branch = kind === 'new' ? name : (existing?.short ?? '');
  const ready = branch !== '' && !problem && !busy;

  async function create() {
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      const choice: WorktreeBranch =
        kind === 'new' ? { kind, name, base: from && { name: from.name, remote: from.remote } } : { kind, name: existing!.name, remote: existing!.remote };
      const p = await api.createWorktree({ id: projectId, branch: choice });
      onCreated(p.id, branch);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  const options = (list: BranchChoice[]) =>
    [
      { title: 'On this Mac', list: list.filter((b) => !b.remote) },
      { title: 'On the remote', list: list.filter((b) => b.remote) },
    ]
      .filter((g) => g.list.length)
      .map((g) => (
        <optgroup key={g.title} label={g.title}>
          {g.list.map((b) => (
            <option key={keyOf(b)} value={keyOf(b)}>
              {b.name}
            </option>
          ))}
        </optgroup>
      ));

  return (
    <form
      className="space-y-3 p-3"
      onSubmit={(e) => {
        e.preventDefault();
        void create();
      }}
    >
      <div className="flex rounded-md border border-border p-0.5">
        {(['new', 'existing'] as const).map((k) => (
          <button key={k} type="button" aria-pressed={kind === k} onClick={() => setKind(k)} className={`flex-1 rounded px-2 py-1 text-xs ${kind === k ? 'bg-raised text-fg' : 'text-muted hover:text-fg'}`}>
            {k === 'new' ? 'New branch' : 'Existing branch'}
          </button>
        ))}
      </div>
      {kind === 'new' ? (
        <>
          <Input autoFocus aria-label="Branch name" spellCheck={false} className="font-mono" placeholder="feat/login" value={name} onChange={(e) => setName(e.target.value.replace(/\s+/g, '-'))} />
          <label className="block space-y-1 text-xs text-muted">
            <span>Based on</span>
            <Select value={from ? keyOf(from) : ''} onChange={(e) => setBase(e.target.value)}>
              {!from && <option value="">Current commit</option>}
              {options(branches)}
            </Select>
          </label>
        </>
      ) : free.length ? (
        <Select aria-label="Branch" value={existing ? picked : ''} onChange={(e) => setPicked(e.target.value)}>
          <option value="" disabled>
            Pick a branch
          </option>
          {options(free)}
        </Select>
      ) : (
        <p className="text-xs text-muted">Every branch is already open in a folder.</p>
      )}
      {problem && <p className="text-xs text-red-400">{problem}</p>}
      <p className="text-[11px] text-muted">
        {branch && !problem && (
          <span className="mb-1 block break-all font-mono text-fg/80">{shortPath(`${folder}/${worktreeFolder(branch)}`)}</span>
        )}
        Files git ignores, such as <span className="font-mono">node_modules</span> and <span className="font-mono">.env</span>, aren't copied.
      </p>
      {error && <p className="max-h-40 select-text overflow-y-auto whitespace-pre-wrap break-words text-xs text-red-400">{error}</p>}
      <div className="flex gap-2">
        <Button type="submit" size="sm" variant="primary" disabled={!ready}>
          {busy ? 'Creating…' : 'Create worktree'}
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function Row({ w, current, answering, onClick }: { w: ProjectWorktree; current: boolean; answering: boolean; onClick(): void }) {
  const Icon = w.main ? FolderGit2 : GitBranch;
  return (
    <li>
      <button aria-current={current ? 'true' : undefined} title={shortPath(w.path)} onClick={onClick} className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[13px] ${current ? 'bg-raised text-fg' : 'text-fg/90 hover:bg-raised/60'}`}>
        <Icon className="h-3.5 w-3.5 shrink-0 text-muted" />
        <span className="min-w-0 truncate font-mono text-xs">{w.label}</span>
        {w.main && <span className="shrink-0 text-[11px] text-muted">main folder</span>}
        <span className="ml-auto" />
        {answering && <Dot />}
        {w.changes > 0 && <span className="shrink-0 text-[11px] text-accent">{w.changes} changed</span>}
        {current && <Check className="h-3.5 w-3.5 shrink-0 text-accent" />}
      </button>
    </li>
  );
}

/** Beside the project's name: which folder you're in, the others, and a way to add one. */
export function WorktreeSwitcher({ project, tabId }: { project: ProjectDetail; tabId: string }) {
  const { navigate, toast } = useShell();
  const q = useQuery(() => api.worktrees({ id: project.id }), [project.id]);
  const answering = useAnswering();
  const [open, setOpen] = useState<'list' | 'new' | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const { reload } = q;
  useKaizenEvents((e) => {
    if (e.type.startsWith('project.') || e.type === 'git.committed' || e.type === 'llm.run.finished') reload();
  });
  const close = useCallback(() => setOpen(null), []);

  useEffect(() => {
    window.addEventListener('focus', reload); // you may have added one in a terminal
    return () => window.removeEventListener('focus', reload);
  }, [reload]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => !box.current?.contains(e.target as Node) && close();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      close();
      button.current?.focus();
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open, close]);

  if (!q.data) return null;
  const { worktrees, folder } = q.data;
  const here = worktrees.find((w) => w.id === project.id);
  const elsewhere = worktrees.some((w) => w.id !== project.id && answering.has(w.id));

  return (
    <div ref={box} className="relative shrink-0">
      <button
        ref={button}
        aria-label={`Worktree: ${here?.label ?? 'removed'}`}
        aria-expanded={open !== null}
        title="Switch to another worktree, or add one"
        onClick={() => {
          if (!open) reload();
          setOpen(open ? null : 'list');
        }}
        className="flex h-7 items-center gap-1.5 rounded-md border border-border px-2 text-muted hover:bg-raised hover:text-fg"
      >
        <GitBranch className="h-3.5 w-3.5" />
        <span className="max-w-56 truncate font-mono text-xs text-fg">{here?.label ?? 'worktrees'}</span>
        {elsewhere && <Dot />}
        <ChevronDown className={`h-3 w-3 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div className="absolute left-0 top-full z-30 mt-1.5 w-80 rounded-lg border border-border bg-panel shadow-xl">
          {open === 'list' ? (
            <>
              <ul className="max-h-80 overflow-y-auto p-1.5">
                {worktrees.map((w) => (
                  <Row
                    key={w.id}
                    w={w}
                    current={w.id === project.id}
                    answering={answering.has(w.id)}
                    onClick={() => {
                      close();
                      if (w.id !== project.id) navigate(`/projects/${w.id}/${tabId}`);
                    }}
                  />
                ))}
              </ul>
              <div className="border-t border-border p-1.5">
                <button onClick={() => setOpen('new')} className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[13px] text-muted hover:bg-raised/60 hover:text-fg">
                  <Plus className="h-3.5 w-3.5" /> New worktree
                </button>
              </div>
            </>
          ) : (
            <NewWorktree
              projectId={project.id}
              folder={folder}
              open={new Set(worktrees.flatMap((w) => (w.branch ? [w.branch] : [])))}
              onCancel={() => setOpen('list')}
              onCreated={(id, name) => {
                close();
                toast(`Created a worktree on ${name}`);
                navigate(`/projects/${id}/ask`);
              }}
            />
          )}
        </div>
      )}
    </div>
  );
}
