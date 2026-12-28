import { useState } from 'react';
import { GitCommitHorizontal, GitCompare, NotebookPen, Sunrise } from 'lucide-react';
import { defineClientModule, errorMessage, useCrumbs, useShell } from '@kaizen/module-sdk/client';
import { Badge, Button, EmptyState, Spinner, relativeTime, useQuery } from '@kaizen/ui';
import { projectsApi, type ProjectTabProps } from '@kaizen/projects/client';
import { notesApi } from '@kaizen/notes/api';
import {
  BranchesView,
  DiffModeToggle,
  HistoryView,
  PullRequestsView,
  WorkingTreeView,
  changesApi as api,
  loadDiffMode,
} from './views';
import type { DayProject } from './server';

export { changesApi } from './views';

const VIEWS = [
  { id: 'working', title: 'Working tree' },
  { id: 'history', title: 'History' },
  { id: 'branches', title: 'Branches' },
  { id: 'prs', title: 'Pull requests' },
] as const;

/** Project tab. Routes: /working · /history/<hash> · /branches · /branches/<ref>/<hash> · /prs/<number> */
function ChangesTab({ project, subpath }: ProjectTabProps) {
  const { navigate } = useShell();
  const [mode, setMode] = useState(loadDiffMode);
  const [, view = 'working', a, b] = subpath.split('/');
  const base = `/projects/${project.id}/changes`;

  if (!project.isGit) {
    return <EmptyState icon={GitCompare} title="Not a git repository">Initialize git in this folder to see changes here.</EmptyState>;
  }

  return (
    <div>
      <div className="mb-4 flex items-center gap-3">
        <div className="flex rounded-md border border-border p-0.5">
          {VIEWS.map((v) => (
            <button
              key={v.id}
              onClick={() => navigate(`${base}/${v.id}`)}
              className={`rounded px-2.5 py-1 text-xs ${view === v.id ? 'bg-raised text-fg' : 'text-muted hover:text-fg'}`}
            >
              {v.title}
            </button>
          ))}
        </div>
        <span className="ml-auto" />
        {view !== 'branches' || a ? <DiffModeToggle mode={mode} onChange={setMode} /> : null}
      </div>
      {view === 'working' && <WorkingTreeView project={project} mode={mode} />}
      {view === 'history' && <HistoryView project={project} mode={mode} hash={a} base={`${base}/history`} />}
      {view === 'branches' &&
        (a ? (
          <HistoryView
            project={project}
            mode={mode}
            ref={decodeURIComponent(a)}
            hash={b}
            base={`${base}/branches/${a}`}
          />
        ) : (
          <BranchesView project={project} base={`${base}/branches`} />
        ))}
      {view === 'prs' && <PullRequestsView project={project} mode={mode} number={a ? Number(a) : undefined} base={`${base}/prs`} />}
    </div>
  );
}

// ── Daily review ─────────────────────────────────────────────────────────────

function useToday() {
  return useQuery(() => api.today(), []);
}

function totals(days: DayProject[]) {
  return {
    commits: days.reduce((n, d) => n + d.commits.length, 0),
    projects: days.filter((d) => d.commits.length > 0).length,
    uncommitted: days.reduce((n, d) => n + d.uncommitted, 0),
  };
}

function DailyReview() {
  const { navigate, toast } = useShell();
  const q = useToday();
  useCrumbs(['Today']);
  const days = q.data ?? [];
  const t = totals(days);
  const date = new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });

  async function captureReview() {
    const lines = days
      .filter((d) => d.commits.length)
      .map((d) => `### ${d.project.name}\n\n${d.commits.map((c) => `- ${c.subject} (\`${c.hash.slice(0, 7)}\`)`).join('\n')}`)
      .join('\n\n');
    try {
      const n = await notesApi.create({
        title: `Daily review: ${new Date().toISOString().slice(0, 10)}`,
        body: `${lines || '_No commits today._'}\n\n## What went well\n\n- \n\n## What was hard\n\n- \n\n## 1% better tomorrow\n\n- \n`,
      });
      navigate(`/notes/${n.id}`);
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  }

  return (
    <div className="mx-auto max-w-5xl p-8">
      <header className="mb-6 flex items-end justify-between gap-6">
        <div>
          <p className="text-sm text-muted">{date}</p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight">Your day in code</h1>
          {q.data && (
            <p className="mt-1 text-sm text-muted">
              {t.commits} commit{t.commits === 1 ? '' : 's'} across {t.projects} project{t.projects === 1 ? '' : 's'} · {t.uncommitted}{' '}
              uncommitted file{t.uncommitted === 1 ? '' : 's'}
            </p>
          )}
        </div>
        <Button variant="primary" icon={NotebookPen} onClick={() => void captureReview()}>
          Write daily review
        </Button>
      </header>

      {q.loading && !q.data && <Spinner />}
      {q.error && <p className="text-sm text-red-400">{q.error}</p>}
      {q.data && days.length === 0 && (
        <EmptyState icon={Sunrise} title="No active git projects">
          Add a project to see your commits and uncommitted work here every day.
        </EmptyState>
      )}

      <div className="space-y-4">
        {days.map((d) => (
          <section key={d.project.id} className="rounded-lg border border-border bg-panel">
            <header className="flex items-center gap-3 border-b border-border px-4 py-2.5">
              <button className="font-medium text-fg hover:underline" onClick={() => navigate(`/projects/${d.project.id}/changes`)}>
                {d.project.name}
              </button>
              {d.branch && <span className="font-mono text-xs text-muted">{d.branch}</span>}
              <span className="ml-auto" />
              {d.uncommitted > 0 && (
                <button onClick={() => navigate(`/projects/${d.project.id}/changes/working`)}>
                  <Badge tone="accent">{d.uncommitted} uncommitted</Badge>
                </button>
              )}
              <Badge tone={d.commits.length ? 'green' : 'muted'}>
                {d.commits.length} commit{d.commits.length === 1 ? '' : 's'}
              </Badge>
            </header>
            {d.error && <p className="px-4 py-3 text-xs text-red-400">{d.error}</p>}
            {d.commits.length > 0 ? (
              <ul className="p-1.5">
                {d.commits.map((c) => (
                  <li key={c.hash}>
                    <button
                      onClick={() => navigate(`/projects/${d.project.id}/changes/history/${c.hash}`)}
                      className="flex w-full items-center gap-3 rounded px-2.5 py-1.5 text-left hover:bg-raised"
                    >
                      <GitCommitHorizontal className="h-3.5 w-3.5 shrink-0 text-muted" />
                      <span className="truncate text-[13px] text-fg">{c.subject}</span>
                      <span className="ml-auto shrink-0 font-mono text-[11px] text-muted">{c.hash.slice(0, 7)}</span>
                      <span className="w-16 shrink-0 text-right text-[11px] text-muted">
                        {new Date(c.date).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              !d.error && <p className="px-4 py-3 text-xs text-muted">No commits yet today.</p>
            )}
          </section>
        ))}
      </div>
    </div>
  );
}

function TodayChangesWidget() {
  const { navigate } = useShell();
  const q = useToday();
  if (!q.data) return <Spinner />;
  const t = totals(q.data);
  return (
    <button onClick={() => navigate('/changes')} className="block w-full text-left">
      <div className="flex items-baseline gap-4">
        <div>
          <div className="text-2xl font-semibold text-fg">{t.commits}</div>
          <div className="text-[11px] text-muted">commits today</div>
        </div>
        <div>
          <div className="text-2xl font-semibold text-accent">{t.uncommitted}</div>
          <div className="text-[11px] text-muted">uncommitted</div>
        </div>
      </div>
      <ul className="mt-3 space-y-1">
        {q.data
          .filter((d) => d.commits.length)
          .slice(0, 3)
          .map((d) => (
            <li key={d.project.id} className="flex justify-between text-xs">
              <span className="truncate text-fg/90">{d.project.name}</span>
              <span className="text-muted">
                {d.commits.length} · last {relativeTime(d.commits[0]!.date)}
              </span>
            </li>
          ))}
      </ul>
    </button>
  );
}

function ChangesPage() {
  return <DailyReview />;
}

export default defineClientModule({
  id: 'changes',
  title: 'Changes',
  icon: GitCompare,
  nav: { order: 15, shortcut: 'c' },
  page: ChangesPage,
  widgets: [{ id: 'changes.today', title: "Today's code", component: TodayChangesWidget, order: 1.5 }],
  extensions: [{ point: 'project.tab', id: 'changes', title: 'Changes', order: 5, component: ChangesTab }],
  commands: [
    {
      id: 'changes.today',
      title: "Review today's changes",
      keywords: ['daily', 'commits', 'review'],
      run: ({ navigate }) => navigate('/changes'),
    },
  ],
  async dynamicCommands() {
    const projects = await projectsApi.list({ includeArchived: false, includeWorktrees: true });
    return projects
      .filter((p) => p.isGit)
      .flatMap((p) => [
        {
          id: `changes.working.${p.id}`,
          title: `Changes: ${p.name}`,
          group: 'Changes',
          keywords: [p.name, 'diff', 'status'],
          run: ({ navigate }) => navigate(`/projects/${p.id}/changes/working`),
        },
        {
          id: `changes.prs.${p.id}`,
          title: `Pull requests: ${p.name}`,
          group: 'Changes',
          keywords: [p.name, 'pr', 'github', 'review'],
          run: ({ navigate }) => navigate(`/projects/${p.id}/changes/prs`),
        },
      ]);
  },
});
