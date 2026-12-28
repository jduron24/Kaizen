import { useEffect, useState } from 'react';
import {
  ArrowLeft,
  Code2,
  ExternalLink,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  GitBranch,
  GitCommitHorizontal,
  Pin,
  PinOff,
  SquareTerminal,
} from 'lucide-react';
import {
  defineClientModule,
  errorMessage,
  useCrumbs,
  useExtensions,
  useKaizenEvents,
  useShell,
  type PageProps,
} from '@kaizen/module-sdk/client';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorBoundary,
  Input,
  Select,
  Spinner,
  Tabs,
  Textarea,
  relativeTime,
  shortPath,
  useQuery,
} from '@kaizen/ui';
import type { Project, ProjectDetail, ProjectStatus } from './server';
import type { GitSummary } from '@kaizen/git';
import { BranchUpdate } from './BranchUpdate';
import { Branches } from './Branches';
import { WorktreeSwitcher } from './Worktrees';
import { EditableProjectIcon, ProjectIcon } from './ProjectIcon';
import { projectsApi } from './api';

export type { Project, ProjectDetail } from './server';

/** Where a project's notes and saved commands live: with the main project, so its worktrees share them. */
export const sharedId = (p: Project) => p.parentId ?? p.id;

export { projectsApi } from './api';
export { ProjectIcon } from './ProjectIcon';
const api = projectsApi;

/**
 * Extension points this module offers:
 *  - `project.tab`      → tab on the project page. Props: `{ project: ProjectDetail; subpath: string }`
 *  - `project.overview` → card on the Overview tab. Props: `{ project: ProjectDetail }`
 */
export interface ProjectTabProps {
  project: ProjectDetail;
  /** The route below the tab, e.g. `/<noteId>`. */
  subpath: string;
}

const statusTone: Record<ProjectStatus, 'green' | 'accent' | 'muted'> = {
  active: 'green',
  paused: 'accent',
  archived: 'muted',
};

function useProjectEvents(reload: () => void) {
  useKaizenEvents((e) => {
    if (e.type.startsWith('project.')) reload();
  });
}

async function addProject(navigate: (p: string) => void, toast: (m: string, k?: 'info' | 'error') => void) {
  try {
    const path = await api.chooseFolder();
    if (!path) return;
    const p = await api.add({ path });
    toast(`Added ${p.name}`);
    navigate(`/projects/${p.id}`);
  } catch (err) {
    toast(errorMessage(err), 'error');
  }
}

// ── List ──────────────────────────────────────────────────────────────────────

function GitLine({ git }: { git: GitSummary | null | undefined }) {
  if (git === undefined) return <span className="text-muted">…</span>;
  if (git === null) return <span className="text-muted">Not a git repo</span>;
  return (
    <span className="flex min-w-0 items-center gap-3 text-muted">
      <span className="flex shrink-0 items-center gap-1">
        <GitBranch className="h-3.5 w-3.5" />
        <span className="font-mono text-fg/90">{git.branch ?? 'detached'}</span>
      </span>
      {git.changes > 0 && <span className="shrink-0 text-accent">{git.changes} changed</span>}
      {git.lastCommit && (
        <span className="truncate">
          {git.lastCommit.subject} · {relativeTime(git.lastCommit.date)}
        </span>
      )}
    </span>
  );
}

function ProjectCard({ p, git }: { p: Project; git: GitSummary | null | undefined }) {
  const { navigate } = useShell();
  return (
    <button
      onClick={() => navigate(`/projects/${p.id}`)}
      className="group flex flex-col gap-2 rounded-lg border border-border bg-panel p-4 text-left transition-colors hover:border-muted/50 hover:bg-raised/40"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-2">
          <ProjectIcon id={p.id} />
          <span className="truncate font-medium text-fg">{p.name}</span>
          {p.pinned && <Pin className="h-3 w-3 shrink-0 text-accent" />}
        </span>
        <span className="flex shrink-0 gap-1">
          {p.worktrees > 0 && <Badge tone="muted">{p.worktrees === 1 ? '1 worktree' : `${p.worktrees} worktrees`}</Badge>}
          {p.status !== 'active' && <Badge tone={statusTone[p.status]}>{p.status}</Badge>}
        </span>
      </div>
      <p className="truncate font-mono text-[11px] text-muted">{shortPath(p.path)}</p>
      {p.description && <p className="line-clamp-2 text-[13px] text-fg/80">{p.description}</p>}
      <div className="text-xs">
        <GitLine git={git} />
      </div>
      {p.tags.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {p.tags.map((t) => (
            <Badge key={t} tone="muted">
              {t}
            </Badge>
          ))}
        </div>
      )}
    </button>
  );
}

function useSummaries(projects: Project[] | undefined) {
  const [git, setGit] = useState<Record<string, GitSummary | null>>({});
  const key = projects?.map((p) => p.id).join(',') ?? '';
  useEffect(() => {
    if (!projects?.length) return;
    let alive = true;
    void api.summaries({ ids: projects.map((p) => p.id) }).then((s) => alive && setGit(s));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return git;
}

function ProjectList() {
  const { navigate, toast } = useShell();
  const [showArchived, setShowArchived] = useState(false);
  const list = useQuery(() => api.list({ includeArchived: showArchived }), [showArchived]);
  useProjectEvents(list.reload);
  const git = useSummaries(list.data);
  useCrumbs([]);

  return (
    <div className="mx-auto max-w-6xl p-8">
      <header className="mb-6 flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Projects</h1>
          <p className="mt-1 text-sm text-muted">The repos you're working on. Kaizen only reads them.</p>
        </div>
        <div className="flex items-center gap-3">
          <label className="flex items-center gap-1.5 text-xs text-muted">
            <input
              type="checkbox"
              checked={showArchived}
              onChange={(e) => setShowArchived(e.target.checked)}
              className="accent-accent"
            />
            Show archived
          </label>
          <Button variant="primary" icon={FolderPlus} onClick={() => void addProject(navigate, toast)}>
            Add project
          </Button>
        </div>
      </header>

      {list.loading && !list.data && <Spinner />}
      {list.error && <p className="text-sm text-red-400">{list.error}</p>}
      {list.data?.length === 0 && (
        <EmptyState
          icon={FolderGit2}
          title="No projects yet"
          action={
            <Button variant="primary" icon={FolderPlus} onClick={() => void addProject(navigate, toast)}>
              Add your first project
            </Button>
          }
        >
          Pick a repo folder. Kaizen shows its branch, recent commits and changes, and keeps your notes and
          architecture next to it. It never changes your files.
        </EmptyState>
      )}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
        {list.data?.map((p) => (
          <ProjectCard key={p.id} p={p} git={list.data && p.id in git ? git[p.id] : undefined} />
        ))}
      </div>
    </div>
  );
}

// ── Detail ────────────────────────────────────────────────────────────────────

function OverviewTab({ project, onChange }: { project: ProjectDetail; onChange(): void }) {
  const { toast, navigate } = useShell();
  const cards = useExtensions('project.overview');
  const [description, setDescription] = useState(project.description);
  const [tags, setTags] = useState(project.tags.join(', '));
  useEffect(() => setDescription(project.description), [project.description]);
  useEffect(() => setTags(project.tags.join(', ')), [project.tags]);

  async function update(patch: Parameters<typeof api.update>[0]) {
    try {
      await api.update(patch);
      onChange();
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  }

  async function remove() {
    if (!window.confirm(`Remove "${project.name}" from Kaizen?\n\nYour files stay exactly where they are.`)) return;
    await api.remove({ id: project.id });
    toast(`Removed ${project.name}`);
    navigate('/projects');
  }

  const g = project.git;
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
      <div className="space-y-4 lg:col-span-2">
        {!project.parentId && <Card title="About">
          <Textarea
            rows={3}
            value={description}
            placeholder="What is this project, and what are you trying to get better at with it?"
            onChange={(e) => setDescription(e.target.value)}
            onBlur={() => description !== project.description && void update({ id: project.id, description })}
            className="resize-y"
          />
          <div className="mt-3 grid grid-cols-2 gap-3">
            <label className="space-y-1 text-xs text-muted">
              <span>Status</span>
              <Select
                value={project.status}
                onChange={(e) => void update({ id: project.id, status: e.target.value as ProjectStatus })}
              >
                <option value="active">Active</option>
                <option value="paused">Paused</option>
                <option value="archived">Archived</option>
              </Select>
            </label>
            <label className="space-y-1 text-xs text-muted">
              <span>Tags (comma separated)</span>
              <Input
                value={tags}
                placeholder="backend, go, side-project"
                onChange={(e) => setTags(e.target.value)}
                onBlur={() =>
                  void update({
                    id: project.id,
                    tags: tags
                      .split(',')
                      .map((t) => t.trim())
                      .filter(Boolean),
                  })
                }
              />
            </label>
          </div>
        </Card>}
        {cards.map((c) => (
          <ErrorBoundary key={c.id} label={c.title}>
            <c.component project={project} />
          </ErrorBoundary>
        ))}
      </div>

      <div className="space-y-4">
        <Card title="Repository">
          {!project.exists ? (
            <p className="text-sm text-red-400">Folder not found. Was it moved or deleted?</p>
          ) : !g ? (
            <p className="text-sm text-muted">Not a git repository.</p>
          ) : (
            <dl className="space-y-2.5 text-[13px]">
              <Branches projectId={project.id} current={g.branch} changes={g.changes} onChanged={onChange} />
              <BranchUpdate projectId={project.id} onChanged={onChange} />
              <div className="flex justify-between gap-3">
                <dt className="text-muted">Working tree</dt>
                <dd className={g.changes ? 'text-accent' : 'text-emerald-400'}>
                  {g.changes ? `${g.changes} changed file${g.changes === 1 ? '' : 's'}` : 'clean'}
                </dd>
              </div>
              {g.lastCommit && (
                <div className="space-y-1 border-t border-border pt-2.5">
                  <dt className="flex items-center gap-1 text-muted">
                    <GitCommitHorizontal className="h-3.5 w-3.5" /> Last commit
                  </dt>
                  <dd className="text-fg">{g.lastCommit.subject}</dd>
                  <dd className="text-xs text-muted">
                    <span className="font-mono">{g.lastCommit.hash.slice(0, 7)}</span> · {g.lastCommit.author} ·{' '}
                    {relativeTime(g.lastCommit.date)}
                  </dd>
                </div>
              )}
              {g.remoteUrl && (
                <div className="space-y-1 border-t border-border pt-2.5">
                  <dt className="text-muted">Remote</dt>
                  <dd className="select-text break-all font-mono text-xs">{g.remoteUrl}</dd>
                </div>
              )}
            </dl>
          )}
        </Card>
        {!project.parentId && <Card title="Danger zone">
          <Button variant="danger" size="sm" onClick={() => void remove()}>
            Remove from Kaizen
          </Button>
          <p className="mt-2 text-xs text-muted">Only removes it from Kaizen. Nothing on disk changes.</p>
        </Card>}
      </div>
    </div>
  );
}

/** Where you were in each project before ⌘J took you to its terminal. */
const beforeTerminal = new Map<string, string>();

/** ⌘J: to the project's terminal, and back to where you were. */
function useTerminalToggle(id: string, tabId: string, rest: string, enabled: boolean) {
  const { navigate } = useShell();
  useEffect(() => {
    if (!enabled) return;
    if (tabId !== 'terminal') beforeTerminal.set(id, `/projects/${id}/${tabId}${rest}`);
    const onKey = (e: KeyboardEvent) => {
      if (!e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'j' || e.repeat) return;
      e.preventDefault();
      navigate(tabId === 'terminal' ? (beforeTerminal.get(id) ?? `/projects/${id}/ask`) : `/projects/${id}/terminal`);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [id, tabId, rest, enabled, navigate]);
}

function ProjectDetailView({ id, tabId, rest }: { id: string; tabId: string; rest: string }) {
  const { navigate, toast } = useShell();
  const q = useQuery(() => api.get({ id }), [id]);
  useKaizenEvents((e) => {
    if ((e.type === 'project.updated' || e.type.startsWith('project.branch.')) && (e.payload as { id: string }).id === id) q.reload();
  });
  const extensionTabs = useExtensions('project.tab');
  const tabs = [{ id: 'overview', title: 'Overview' }, ...extensionTabs.map((t) => ({ id: t.id, title: t.title }))];
  const active = tabs.some((t) => t.id === tabId) ? tabId : 'overview';
  const p = q.data;
  useTerminalToggle(id, active, rest, extensionTabs.some((t) => t.id === 'terminal'));
  useCrumbs(p ? [p.name, tabs.find((t) => t.id === active)!.title] : null);

  const act = (fn: () => Promise<unknown>) => () =>
    void fn().catch((err: unknown) => toast(errorMessage(err), 'error'));

  if (q.error) {
    return (
      <div className="p-8">
        <p className="text-sm text-red-400">{q.error}</p>
        <Button className="mt-3" icon={ArrowLeft} onClick={() => navigate('/projects')}>
          All projects
        </Button>
      </div>
    );
  }
  if (!p) return <div className="p-8"><Spinner /></div>;

  const Tab = extensionTabs.find((t) => t.id === active)?.component;
  return (
    <div className="mx-auto max-w-6xl p-8">
      <header className="mb-5 flex items-start justify-between gap-6">
        <div className="flex min-w-0 items-center gap-2.5">
          <EditableProjectIcon project={p} />
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="truncate text-2xl font-semibold tracking-tight">{p.projectName}</h1>
              {p.parentId ? p.status === 'archived' && <Badge tone="muted">folder removed</Badge> : <Badge tone={statusTone[p.status]}>{p.status}</Badge>}
              <WorktreeSwitcher project={p} tabId={active} />
            </div>
            <p className="mt-1 select-text truncate font-mono text-xs text-muted">{shortPath(p.path)}</p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {!p.parentId && <Button
            variant="ghost"
            size="sm"
            icon={p.pinned ? PinOff : Pin}
            title={p.pinned ? 'Unpin from Today' : 'Pin to Today'}
            onClick={act(async () => {
              await api.update({ id: p.id, pinned: !p.pinned });
              q.reload();
            })}
          >
            {p.pinned ? 'Unpin' : 'Pin'}
          </Button>}
          <Button size="sm" icon={FolderOpen} onClick={act(() => api.reveal({ id: p.id }))}>
            Finder
          </Button>
          <Button size="sm" icon={SquareTerminal} title="Open this folder in your own terminal app" onClick={act(() => api.openInTerminal({ id: p.id }))}>
            Terminal app
          </Button>
          {p.git?.webUrl && (
            <Button size="sm" icon={ExternalLink} onClick={act(() => api.openRemote({ id: p.id }))}>
              Remote
            </Button>
          )}
          <Button size="sm" variant="primary" icon={Code2} onClick={act(() => api.openInEditor({ id: p.id }))}>
            Open in editor
          </Button>
        </div>
      </header>

      <Tabs tabs={tabs} active={active} onSelect={(t) => navigate(`/projects/${p.id}/${t}`)} />
      <div className="pt-5">
        <ErrorBoundary label={tabs.find((t) => t.id === active)!.title} resetKey={`${active}${rest}`}>
          {Tab ? <Tab project={p} subpath={rest} /> : <OverviewTab project={p} onChange={q.reload} />}
        </ErrorBoundary>
      </div>
    </div>
  );
}

function ProjectsPage({ subpath }: PageProps) {
  const [, id, tabId = 'overview', ...rest] = subpath.split('/');
  if (!id) return <ProjectList />;
  // Keyed, so nothing carries over when you switch to another worktree on the same tab.
  return <ProjectDetailView key={id} id={id} tabId={tabId} rest={rest.length ? `/${rest.join('/')}` : ''} />;
}

// ── Widgets, settings, commands ──────────────────────────────────────────────

function PinnedProjectsWidget() {
  const { navigate, toast } = useShell();
  const list = useQuery(() => api.list({ includeArchived: false }), []);
  useProjectEvents(list.reload);
  const pinned = (list.data ?? []).filter((p) => p.pinned);
  const shown = pinned.length ? pinned : (list.data ?? []).slice(0, 4);
  const git = useSummaries(shown);

  if (list.data?.length === 0) {
    return (
      <div className="text-sm text-muted">
        No projects yet.{' '}
        <button className="text-accent hover:underline" onClick={() => void addProject(navigate, toast)}>
          Add one
        </button>
      </div>
    );
  }
  return (
    <ul className="space-y-1">
      {shown.map((p) => (
        <li key={p.id}>
          <button
            onClick={() => navigate(`/projects/${p.id}`)}
            className="flex w-full items-center justify-between gap-3 rounded-md px-2 py-1.5 text-left hover:bg-raised"
          >
            <span className="flex min-w-0 items-center gap-2 text-sm text-fg">
              <ProjectIcon id={p.id} />
              <span className="truncate">{p.name}</span>
            </span>
            <span className="flex shrink-0 items-center gap-2 text-xs text-muted">
              {git[p.id]?.branch && <span className="font-mono">{git[p.id]!.branch}</span>}
              {(git[p.id]?.changes ?? 0) > 0 && <span className="text-accent">●{git[p.id]!.changes}</span>}
            </span>
          </button>
        </li>
      ))}
      {!pinned.length && <li className="px-2 pt-1 text-[11px] text-muted">Pin projects to keep them here.</li>}
    </ul>
  );
}

function AppSetting({ label, hint, load, save }: { label: string; hint: string; load(): Promise<string>; save(app: string): Promise<string> }) {
  const { toast } = useShell();
  const [app, setApp] = useState('');
  const [saved, setSaved] = useState('');
  useEffect(() => {
    void load().then((v) => {
      setApp(v);
      setSaved(v);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function commit() {
    if (app.trim() === saved) return;
    try {
      const v = await save(app);
      setApp(v);
      setSaved(v);
      toast(`${label} saved`);
    } catch (err) {
      setApp(saved);
      toast(errorMessage(err), 'error');
    }
  }

  return (
    <div className="flex items-start justify-between gap-6 py-3">
      <div>
        <p className="text-sm text-muted">{label}</p>
        <p className="mt-0.5 text-xs text-muted/70">{hint}</p>
      </div>
      <Input className="max-w-56" aria-label={label} value={app} onChange={(e) => setApp(e.target.value)} onBlur={() => void commit()} />
    </div>
  );
}

function ProjectSettings() {
  return (
    <>
      <AppSetting
        label="Editor app"
        hint={'Used by "Open in editor", e.g. Visual Studio Code, Cursor, Zed.'}
        load={() => api.getEditorApp()}
        save={(app) => api.setEditorApp({ app })}
      />
      <AppSetting
        label="Terminal app"
        hint={'Used by the "Terminal app" button, e.g. Terminal, iTerm, Warp, Ghostty.'}
        load={() => api.getTerminalApp()}
        save={(app) => api.setTerminalApp({ app })}
      />
    </>
  );
}

export default defineClientModule({
  id: 'projects',
  title: 'Projects',
  icon: FolderGit2,
  nav: { order: 10, shortcut: 'p' },
  page: ProjectsPage,
  widgets: [{ id: 'projects.pinned', title: 'Projects', component: PinnedProjectsWidget, order: 2 }],
  extensions: [{ point: 'settings.section', id: 'projects.editor', title: 'Projects', component: ProjectSettings }],
  commands: [
    {
      id: 'projects.add',
      title: 'Add project…',
      keywords: ['new', 'repo', 'folder'],
      run: ({ navigate, toast }) => addProject(navigate, toast),
    },
  ],
  async dynamicCommands() {
    const projects = await api.list({ includeArchived: false, includeWorktrees: true });
    return projects.flatMap((p) => [
      {
        id: `projects.open.${p.id}`,
        title: `Open project: ${p.name}`,
        group: 'Projects',
        keywords: [p.name, ...p.tags],
        run: ({ navigate }) => navigate(`/projects/${p.id}`),
      },
      {
        id: `projects.editor.${p.id}`,
        title: `Open ${p.name} in editor`,
        group: 'Projects',
        keywords: [p.name, 'code', 'ide'],
        run: ({ toast }) => api.openInEditor({ id: p.id }).catch((err: unknown) => toast(errorMessage(err), 'error')),
      },
      {
        id: `projects.terminal.${p.id}`,
        title: `Open ${p.name} in terminal app`,
        group: 'Projects',
        keywords: [p.name, 'shell', 'cli', 'directory'],
        run: ({ toast }) => api.openInTerminal({ id: p.id }).catch((err: unknown) => toast(errorMessage(err), 'error')),
      },
    ]);
  },
});
