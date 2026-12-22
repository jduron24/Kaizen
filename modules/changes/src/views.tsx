import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { CheckCircle2, Copy, ExternalLink, GitBranch, GitPullRequest, NotebookPen, RefreshCw, Sparkles } from 'lucide-react';
import { errorMessage, moduleClient, useKaizenEvents, useShell } from '@kaizen/module-sdk/client';
import { Badge, Button, EmptyState, Select, Spinner, relativeTime, useQuery } from '@kaizen/ui';
import { projectsApi, type ProjectDetail } from '@kaizen/projects/client';
import { notesApi } from '@kaizen/notes/api';
import { MarkdownView } from '@kaizen/notes/markdown';
import type { ChangeCode, Commit, FileDiff, StatusEntry } from '@kaizen/git';
import type server from './server';
import { DiffModeToggle, DiffView, Stat, StatusLetter, diffSize, loadDiffMode, type DiffMode } from './DiffView';

export const changesApi = moduleClient<typeof server>('changes');
const api = changesApi;

/**
 * "Ask AI" opens the LLM Hub's Ask tab with this as context. Changes doesn't depend on the
 * hub: the button only shows when that module is loaded, and it talks to it by route.
 */
function AskAiButton({ project, target, label = 'Ask AI' }: { project: ProjectDetail; target: string; label?: string }) {
  const { modules, navigate } = useShell();
  if (!modules.some((m) => m.id === 'llm')) return null;
  return (
    <Button size="sm" icon={Sparkles} onClick={() => navigate(`/projects/${project.id}/ask/${target}`)}>
      {label}
    </Button>
  );
}

const codeToStatus = (c: ChangeCode | null, untracked = false) =>
  untracked || c === 'added'
    ? ('added' as const)
    : c === 'deleted'
      ? ('deleted' as const)
      : c === 'renamed'
        ? ('renamed' as const)
        : c === 'copied'
          ? ('copied' as const)
          : c === 'unmerged'
            ? ('conflict' as const)
            : ('modified' as const);

function splitPath(p: string) {
  const i = p.lastIndexOf('/');
  return i < 0 ? { dir: '', name: p } : { dir: p.slice(0, i + 1), name: p.slice(i + 1) };
}

/** Re-run `fn` every `ms` while the window is visible, and when it regains focus. */
function usePolling(fn: () => void, ms: number) {
  useEffect(() => {
    const t = setInterval(() => document.visibilityState === 'visible' && fn(), ms);
    window.addEventListener('focus', fn);
    return () => {
      clearInterval(t);
      window.removeEventListener('focus', fn);
    };
  }, [fn, ms]);
}

function Pane({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`min-h-0 overflow-y-auto ${className}`}>{children}</div>;
}

function Toolbar({ children }: { children: ReactNode }) {
  return <div className="mb-3 flex flex-wrap items-center gap-2">{children}</div>;
}

// ── Working tree ─────────────────────────────────────────────────────────────

type Kind = 'staged' | 'unstaged' | 'untracked';
type Selected = { path: string; kind: Kind } | null;

function FileItem({
  path,
  origPath,
  status,
  active,
  onClick,
}: {
  path: string;
  origPath?: string;
  status: ReturnType<typeof codeToStatus>;
  active: boolean;
  onClick(): void;
}) {
  const { dir, name } = splitPath(path);
  return (
    <li>
      <button
        onClick={onClick}
        title={origPath ? `${origPath} → ${path}` : path}
        className={`flex w-full items-center gap-2 rounded px-2 py-1 text-left text-[13px] ${active ? 'bg-raised text-fg' : 'text-fg/90 hover:bg-raised/60'}`}
      >
        <StatusLetter status={status} />
        <span className="truncate">{name}</span>
        <span className="ml-auto truncate text-[11px] text-muted">{dir}</span>
      </button>
    </li>
  );
}

function Group({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  if (!count) return null;
  return (
    <div className="mb-3">
      <h3 className="mb-1 px-2 text-[11px] font-medium uppercase tracking-wider text-muted">
        {title} <span className="text-muted/60">{count}</span>
      </h3>
      <ul>{children}</ul>
    </div>
  );
}

export function WorkingTreeView({ project, mode }: { project: ProjectDetail; mode: DiffMode }) {
  const st = useQuery(() => api.status({ projectId: project.id }), [project.id]);
  usePolling(st.reload, 10_000);
  const [selected, setSelected] = useState<Selected>(null);
  const entries = st.data?.entries ?? [];

  const groups = useMemo(() => {
    const conflicts: StatusEntry[] = [];
    const staged: StatusEntry[] = [];
    const unstaged: StatusEntry[] = [];
    const untracked: StatusEntry[] = [];
    for (const e of entries) {
      if (e.conflicted) conflicts.push(e);
      else if (e.untracked) untracked.push(e);
      else {
        if (e.staged) staged.push(e);
        if (e.unstaged) unstaged.push(e);
      }
    }
    return { conflicts, staged, unstaged, untracked };
  }, [entries]);

  // Keep a valid selection: default to the first file.
  useEffect(() => {
    const all: Selected[] = [
      ...groups.staged.map((e) => ({ path: e.path, kind: 'staged' as const })),
      ...groups.unstaged.map((e) => ({ path: e.path, kind: 'unstaged' as const })),
      ...groups.untracked.map((e) => ({ path: e.path, kind: 'untracked' as const })),
    ];
    if (!selected || !all.some((s) => s!.path === selected.path && s!.kind === selected.kind)) setSelected(all[0] ?? null);
  }, [groups, selected]);

  const diff = useQuery(
    () => (selected ? api.fileDiff({ projectId: project.id, ...selected }) : Promise.resolve(null)),
    [project.id, selected?.path, selected?.kind, st.data],
  );

  if (st.error) return <p className="text-sm text-red-400">{st.error}</p>;
  if (!st.data) return <Spinner />;
  const s = st.data;

  return (
    <div>
      <Toolbar>
        <span className="flex items-center gap-1.5 text-[13px]">
          <GitBranch className="h-3.5 w-3.5 text-muted" />
          <span className="font-mono">{s.branch ?? 'detached HEAD'}</span>
        </span>
        {s.upstream && (
          <span className="text-xs text-muted">
            ↔ <span className="font-mono">{s.upstream}</span>
            {s.ahead > 0 && <span className="ml-1.5 text-emerald-400">↑{s.ahead}</span>}
            {s.behind > 0 && <span className="ml-1.5 text-accent">↓{s.behind}</span>}
          </span>
        )}
        <span className="text-xs text-muted">{entries.length} changed</span>
        <span className="ml-auto" />
        {entries.length > 0 && <AskAiButton project={project} target="working" label="Review with AI" />}
        <Button variant="ghost" size="sm" icon={RefreshCw} title="Refresh" onClick={st.reload} />
      </Toolbar>

      {entries.length === 0 ? (
        <EmptyState icon={CheckCircle2} title="Working tree clean">
          Nothing uncommitted on <span className="font-mono">{s.branch ?? 'HEAD'}</span>. Check History for what you've shipped.
        </EmptyState>
      ) : (
        <div className="grid h-[calc(100vh-15.5rem)] min-h-[420px] grid-cols-[18rem_1fr] gap-4">
          <Pane className="rounded-lg border border-border bg-panel p-2">
            <Group title="Conflicts" count={groups.conflicts.length}>
              {groups.conflicts.map((e) => (
                <FileItem key={`c${e.path}`} path={e.path} status="conflict" active={false} onClick={() => {}} />
              ))}
            </Group>
            <Group title="Staged" count={groups.staged.length}>
              {groups.staged.map((e) => (
                <FileItem
                  key={`s${e.path}`}
                  path={e.path}
                  origPath={e.origPath}
                  status={codeToStatus(e.staged)}
                  active={selected?.path === e.path && selected.kind === 'staged'}
                  onClick={() => setSelected({ path: e.path, kind: 'staged' })}
                />
              ))}
            </Group>
            <Group title="Changes" count={groups.unstaged.length}>
              {groups.unstaged.map((e) => (
                <FileItem
                  key={`u${e.path}`}
                  path={e.path}
                  status={codeToStatus(e.unstaged)}
                  active={selected?.path === e.path && selected.kind === 'unstaged'}
                  onClick={() => setSelected({ path: e.path, kind: 'unstaged' })}
                />
              ))}
            </Group>
            <Group title="Untracked" count={groups.untracked.length}>
              {groups.untracked.map((e) => (
                <FileItem
                  key={`n${e.path}`}
                  path={e.path}
                  status="added"
                  active={selected?.path === e.path && selected.kind === 'untracked'}
                  onClick={() => setSelected({ path: e.path, kind: 'untracked' })}
                />
              ))}
            </Group>
          </Pane>
          <Pane>
            {diff.error && <p className="text-sm text-red-400">{diff.error}</p>}
            {diff.data ? (
              <DiffView key={`${selected?.kind}:${selected?.path}`} file={diff.data} mode={mode} />
            ) : diff.loading ? (
              <Spinner />
            ) : (
              <p className="text-sm text-muted">Select a file.</p>
            )}
          </Pane>
        </div>
      )}
    </div>
  );
}

// ── History ──────────────────────────────────────────────────────────────────

function RefBadges({ refs }: { refs: string[] }) {
  return (
    <>
      {refs.slice(0, 3).map((r) => (
        <Badge key={r} tone={r.startsWith('tag: ') ? 'accent' : r.includes('/') ? 'muted' : 'blue'} className="font-mono">
          {r.replace(/^tag: /, '🏷 ')}
        </Badge>
      ))}
    </>
  );
}

function CommitRow({ c, active, onClick }: { c: Commit; active: boolean; onClick(): void }) {
  return (
    <li>
      <button
        onClick={onClick}
        className={`flex w-full flex-col gap-1 rounded px-2.5 py-2 text-left ${active ? 'bg-raised' : 'hover:bg-raised/60'}`}
      >
        <span className="line-clamp-2 text-[13px] text-fg">{c.subject}</span>
        <span className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
          <span className="font-mono">{c.hash.slice(0, 7)}</span>·<span>{c.author}</span>·<span>{relativeTime(c.date)}</span>
          {c.parents.length > 1 && <Badge tone="muted">merge</Badge>}
          <RefBadges refs={c.refs} />
        </span>
      </button>
    </li>
  );
}

function FileJumpList({ files, prefix }: { files: FileDiff[]; prefix: string }) {
  if (files.length < 2) return null;
  return (
    <ul className="mb-3 rounded-lg border border-border bg-panel p-2">
      {files.map((f, i) => (
        <li key={i}>
          <button
            onClick={() => document.getElementById(`${prefix}${i}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
            className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-[12px] hover:bg-raised"
          >
            <StatusLetter status={f.status} />
            <span className="truncate font-mono text-fg/90">{f.newPath ?? f.oldPath}</span>
            <span className="ml-auto" />
            {!f.binary && <Stat additions={f.additions} deletions={f.deletions} />}
          </button>
        </li>
      ))}
    </ul>
  );
}

function FilesDiff({ files, mode, prefix }: { files: FileDiff[]; mode: DiffMode; prefix: string }) {
  if (files.length === 0) return <p className="text-sm text-muted">No file changes.</p>;
  return (
    <>
      <FileJumpList files={files} prefix={prefix} />
      <div className="space-y-3">
        {files.map((f, i) => (
          <DiffView key={`${prefix}${i}`} id={`${prefix}${i}`} file={f} mode={mode} defaultCollapsed={files.length > 1 && diffSize(f) > 400} />
        ))}
      </div>
    </>
  );
}

function CommitPanel({ project, hash, mode }: { project: ProjectDetail; hash: string; mode: DiffMode }) {
  const { toast, navigate } = useShell();
  const q = useQuery(() => api.commit({ projectId: project.id, hash }), [project.id, hash]);
  if (q.error) return <p className="text-sm text-red-400">{q.error}</p>;
  if (!q.data) return <Spinner />;
  const c = q.data;
  const adds = c.files.reduce((n, f) => n + f.additions, 0);
  const dels = c.files.reduce((n, f) => n + f.deletions, 0);

  async function reviewNote() {
    try {
      const n = await notesApi.create({
        projectId: project.id,
        title: `Review: ${c.subject}`.slice(0, 200),
        body: `Commit \`${c.hash.slice(0, 7)}\` by ${c.author}, ${new Date(c.date).toLocaleString()}\n\n> ${c.subject}\n\n## What I noticed\n\n- \n\n## What I'd do differently\n\n- \n\n## What I learned\n\n- \n`,
      });
      navigate(`/projects/${project.id}/notes/${n.id}`);
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  }

  return (
    <div>
      <header className="mb-4 rounded-lg border border-border bg-panel p-4">
        <h2 className="select-text text-base font-semibold text-fg">{c.subject}</h2>
        {c.body && <p className="mt-2 select-text whitespace-pre-wrap text-[13px] text-fg/80">{c.body}</p>}
        <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted">
          <button
            className="flex items-center gap-1 font-mono hover:text-fg"
            title="Copy full hash"
            onClick={() => void navigator.clipboard.writeText(c.hash).then(() => toast('Hash copied'))}
          >
            {c.hash.slice(0, 10)} <Copy className="h-3 w-3" />
          </button>
          <span>
            {c.author} &lt;{c.email}&gt;
          </span>
          <span title={c.date}>{new Date(c.date).toLocaleString()}</span>
          <span>
            {c.files.length} file{c.files.length === 1 ? '' : 's'} · <Stat additions={adds} deletions={dels} />
          </span>
          <RefBadges refs={c.refs} />
          <span className="ml-auto flex gap-2">
            <AskAiButton project={project} target={`commit/${c.hash}`} />
            <Button size="sm" icon={NotebookPen} onClick={() => void reviewNote()}>
              Review note
            </Button>
            {project.git?.webUrl && (
              <Button
                size="sm"
                icon={ExternalLink}
                onClick={() => window.open(`${project.git!.webUrl}/commit/${c.hash}`, '_blank')}
              >
                GitHub
              </Button>
            )}
          </span>
        </div>
      </header>
      <FilesDiff files={c.files} mode={mode} prefix={`f-${c.hash.slice(0, 7)}-`} />
    </div>
  );
}

export function HistoryView({
  project,
  mode,
  hash,
  ref,
  base,
}: {
  project: ProjectDetail;
  mode: DiffMode;
  hash?: string;
  ref?: string;
  /** Route prefix; the selected commit hash is appended. */
  base: string;
}) {
  const { navigate } = useShell();
  const [pages, setPages] = useState(1);
  const q = useQuery(() => api.log({ projectId: project.id, ref, limit: 50 * pages }), [project.id, ref, pages]);
  const commits = q.data ?? [];
  const selected = hash ?? commits[0]?.hash;

  if (q.error) return <p className="text-sm text-red-400">{q.error}</p>;
  if (!q.data) return <Spinner />;
  if (commits.length === 0) return <EmptyState title="No commits yet">Make your first commit and it will show up here.</EmptyState>;

  return (
    <div className="grid h-[calc(100vh-13rem)] min-h-[420px] grid-cols-[22rem_1fr] gap-4">
      <Pane className="rounded-lg border border-border bg-panel p-1.5">
        {ref && (
          <p className="px-2.5 pb-2 pt-1 text-xs text-muted">
            History of <span className="font-mono text-fg">{ref}</span>
          </p>
        )}
        <ul>
          {commits.map((c) => (
            <CommitRow key={c.hash} c={c} active={c.hash === selected} onClick={() => navigate(`${base}/${c.hash}`)} />
          ))}
        </ul>
        {commits.length === 50 * pages && (
          <div className="p-2 text-center">
            <Button size="sm" variant="ghost" onClick={() => setPages((p) => p + 1)}>
              Load older commits
            </Button>
          </div>
        )}
      </Pane>
      <Pane>{selected && <CommitPanel project={project} hash={selected} mode={mode} />}</Pane>
    </div>
  );
}

// ── Branches ─────────────────────────────────────────────────────────────────

export function BranchesView({ project, base }: { project: ProjectDetail; base: string }) {
  const { navigate, toast } = useShell();
  const [showRemote, setShowRemote] = useState(false);
  const [switching, setSwitching] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const q = useQuery(() => api.branches({ projectId: project.id }), [project.id]);
  useKaizenEvents((e) => {
    if (e.type.startsWith('project.branch.') && (e.payload as { id?: string }).id === project.id) q.reload();
  });
  if (q.error) return <p className="text-sm text-red-400">{q.error}</p>;
  if (!q.data) return <Spinner />;
  const list = q.data.filter((b) => showRemote || !b.remote);
  const local = new Set(q.data.filter((b) => !b.remote).map((b) => b.name));

  async function switchTo(name: string, remote: boolean) {
    setSwitching(name);
    setProblem(null);
    try {
      const r = await projectsApi.switchBranch({ id: project.id, name, remote });
      toast(r.stale ? `On ${r.branch}, as of the last fetch: the remote couldn't be reached.` : `Switched to ${r.branch}`);
    } catch (err) {
      setProblem(errorMessage(err));
    } finally {
      setSwitching(null);
    }
  }

  return (
    <div>
      <Toolbar>
        <span className="text-xs text-muted">
          {q.data.filter((b) => !b.remote).length} local · {q.data.filter((b) => b.remote).length} remote
        </span>
        <label className="ml-auto flex items-center gap-1.5 text-xs text-muted">
          <input type="checkbox" checked={showRemote} onChange={(e) => setShowRemote(e.target.checked)} className="accent-accent" />
          Show remote branches
        </label>
      </Toolbar>
      {problem && <p className="mb-3 select-text whitespace-pre-wrap text-xs text-red-400">{problem}</p>}
      <div className="overflow-hidden rounded-lg border border-border">
        <table className="w-full text-left text-[13px]">
          <thead className="bg-panel text-xs text-muted">
            <tr>
              <th className="px-3 py-2 font-medium">Branch</th>
              <th className="px-3 py-2 font-medium">Tracking</th>
              <th className="px-3 py-2 font-medium">Last commit</th>
              <th className="px-3 py-2 text-right font-medium">Updated</th>
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody className="divide-y divide-border/60">
            {list.map((b) => (
              <tr
                key={`${b.remote}${b.name}`}
                onClick={() => navigate(`${base}/${encodeURIComponent(b.name)}`)}
                className="cursor-default hover:bg-raised"
              >
                <td className="px-3 py-2">
                  <span className="flex items-center gap-2">
                    <span className={`h-1.5 w-1.5 rounded-full ${b.current ? 'bg-accent' : 'bg-transparent'}`} />
                    <span className={`font-mono ${b.remote ? 'text-muted' : 'text-fg'}`}>{b.name}</span>
                    {b.current && <Badge tone="accent">current</Badge>}
                  </span>
                </td>
                <td className="px-3 py-2 text-xs text-muted">
                  {b.upstream ? <span className="font-mono">{b.upstream}</span> : '—'}
                  {b.ahead > 0 && <span className="ml-1.5 text-emerald-400">↑{b.ahead}</span>}
                  {b.behind > 0 && <span className="ml-1.5 text-accent">↓{b.behind}</span>}
                  {b.gone && <Badge tone="red" className="ml-1.5">gone</Badge>}
                </td>
                <td className="max-w-md truncate px-3 py-2 text-fg/80">{b.subject}</td>
                <td className="whitespace-nowrap px-3 py-2 text-right text-xs text-muted">{relativeTime(b.date)}</td>
                <td className="px-3 py-1 text-right">
                  {!b.current && !(b.remote && local.has(b.name.slice(b.name.indexOf('/') + 1))) && (
                    <Button
                      size="sm"
                      disabled={switching !== null}
                      title={`Switch to ${b.name}. Uncommitted changes come with you.`}
                      onClick={(e) => {
                        e.stopPropagation(); // the row opens the branch's history
                        void switchTo(b.name, b.remote);
                      }}
                    >
                      {switching === b.name ? 'Switching…' : 'Switch'}
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ── Pull requests ────────────────────────────────────────────────────────────

const reviewTone = (d: string | null) => (d === 'APPROVED' ? 'green' : d === 'CHANGES_REQUESTED' ? 'red' : 'muted');

function PrPanel({ project, number, mode }: { project: ProjectDetail; number: number; mode: DiffMode }) {
  const q = useQuery(() => api.pullRequest({ projectId: project.id, number }), [project.id, number]);
  if (q.error) return <p className="text-sm text-red-400">{q.error}</p>;
  if (!q.data) return <Spinner />;
  const pr = q.data;
  return (
    <div>
      <header className="mb-4 rounded-lg border border-border bg-panel p-4">
        <div className="flex items-start justify-between gap-3">
          <h2 className="select-text text-base font-semibold text-fg">
            {pr.title} <span className="font-normal text-muted">#{pr.number}</span>
          </h2>
          <span className="flex shrink-0 gap-2">
            <AskAiButton project={project} target={`pr/${pr.number}`} />
            <Button size="sm" icon={ExternalLink} onClick={() => window.open(pr.url, '_blank')}>
              GitHub
            </Button>
          </span>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted">
          <Badge tone={pr.state === 'OPEN' ? 'green' : pr.state === 'MERGED' ? 'blue' : 'muted'}>
            {pr.isDraft ? 'draft' : pr.state.toLowerCase()}
          </Badge>
          {pr.reviewDecision && <Badge tone={reviewTone(pr.reviewDecision)}>{pr.reviewDecision.toLowerCase().replace('_', ' ')}</Badge>}
          <span>{pr.author}</span>·
          <span className="font-mono">
            {pr.headRefName} → {pr.baseRefName}
          </span>
          ·<span>{pr.changedFiles} files</span>
          <Stat additions={pr.additions} deletions={pr.deletions} />
          <span>· updated {relativeTime(pr.updatedAt)}</span>
        </div>
        {pr.body.trim() && (
          <div className="mt-3 border-t border-border pt-3">
            <MarkdownView source={pr.body} />
          </div>
        )}
      </header>
      <FilesDiff files={pr.files} mode={mode} prefix={`pr${pr.number}-`} />
    </div>
  );
}

export function PullRequestsView({
  project,
  mode,
  number,
  base,
}: {
  project: ProjectDetail;
  mode: DiffMode;
  number?: number;
  base: string;
}) {
  const { navigate } = useShell();
  const [state, setState] = useState<'open' | 'closed' | 'merged' | 'all'>('open');
  const q = useQuery(() => api.pullRequests({ projectId: project.id, state }), [project.id, state]);

  if (q.error) return <p className="text-sm text-red-400">{q.error}</p>;
  if (!q.data) return <Spinner />;
  if (!q.data.ok) {
    return (
      <EmptyState icon={GitPullRequest} title="Pull requests unavailable">
        {q.data.reason}
      </EmptyState>
    );
  }
  const prs = q.data.prs;
  const selected = number ?? prs[0]?.number;

  return (
    <div className="grid h-[calc(100vh-13rem)] min-h-[420px] grid-cols-[22rem_1fr] gap-4">
      <Pane className="rounded-lg border border-border bg-panel p-1.5">
        <div className="p-1.5">
          <Select value={state} onChange={(e) => setState(e.target.value as typeof state)} className="h-7 text-xs">
            <option value="open">Open</option>
            <option value="merged">Merged</option>
            <option value="closed">Closed</option>
            <option value="all">All</option>
          </Select>
        </div>
        {prs.length === 0 && <p className="px-2.5 py-4 text-sm text-muted">No {state === 'all' ? '' : state} pull requests.</p>}
        <ul>
          {prs.map((pr) => (
            <li key={pr.number}>
              <button
                onClick={() => navigate(`${base}/${pr.number}`)}
                className={`flex w-full flex-col gap-1 rounded px-2.5 py-2 text-left ${pr.number === selected ? 'bg-raised' : 'hover:bg-raised/60'}`}
              >
                <span className="line-clamp-2 text-[13px] text-fg">
                  {pr.title} <span className="text-muted">#{pr.number}</span>
                </span>
                <span className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
                  {pr.isDraft && <Badge tone="muted">draft</Badge>}
                  {pr.reviewDecision && <Badge tone={reviewTone(pr.reviewDecision)}>{pr.reviewDecision.toLowerCase().replace('_', ' ')}</Badge>}
                  <span>{pr.author}</span>·<span>{relativeTime(pr.updatedAt)}</span>·<Stat additions={pr.additions} deletions={pr.deletions} />
                </span>
              </button>
            </li>
          ))}
        </ul>
      </Pane>
      <Pane>{selected !== undefined && <PrPanel project={project} number={selected} mode={mode} />}</Pane>
    </div>
  );
}

export { DiffModeToggle, loadDiffMode };
