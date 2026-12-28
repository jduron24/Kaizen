import { useState } from 'react';
import { ArrowLeft, FilePlus2, FolderOpen, Landmark, NotebookPen, RefreshCw, Search, Workflow } from 'lucide-react';
import {
  defineClientModule,
  errorMessage,
  useCrumbs,
  useKaizenEvents,
  useShell,
  type PageProps,
} from '@kaizen/module-sdk/client';
import { Badge, Button, Card, EmptyState, Input, Select, Spinner, relativeTime, useQuery } from '@kaizen/ui';
import { projectsApi, sharedId, type ProjectDetail, type ProjectTabProps } from '@kaizen/projects/client';
import type { NoteSummary, NoteType } from './server';
import { notesApi as api } from './api';
import { NoteEditor, adrLabel, typeLabel } from './editor';
import { Mermaid, firstMermaid } from './markdown';

function useNotesEvents(reload: () => void) {
  useKaizenEvents((e) => {
    if (e.type.startsWith('note.') || e.type === 'notes.changed') reload();
  });
}

async function createNote(
  input: { projectId?: string | null; type?: NoteType },
  open: (id: string) => void,
  toast: (m: string, k?: 'info' | 'error') => void,
) {
  try {
    const n = await api.create(input);
    open(n.id);
  } catch (err) {
    toast(errorMessage(err), 'error');
  }
}

function Snippet({ text }: { text: string }) {
  // «match» markers come from the search index.
  const parts = text.split(/(«[^»]*»)/g);
  return (
    <span>
      {parts.map((p, i) =>
        p.startsWith('«') ? (
          <mark key={i} className="rounded-sm bg-accent/20 px-0.5 text-fg">
            {p.slice(1, -1)}
          </mark>
        ) : (
          <span key={i}>{p}</span>
        ),
      )}
    </span>
  );
}

function NoteRow({ n, projectName, onOpen }: { n: NoteSummary; projectName?: string; onOpen(): void }) {
  return (
    <li>
      <button onClick={onOpen} className="flex w-full flex-col gap-1 rounded-md px-3 py-2.5 text-left hover:bg-raised">
        <span className="flex items-center gap-2">
          {n.type !== 'note' && (
            <Badge tone={n.type === 'adr' ? 'blue' : 'accent'}>{n.type === 'adr' ? adrLabel(n) : typeLabel[n.type]}</Badge>
          )}
          <span className="truncate text-sm text-fg">{n.title}</span>
          {n.type === 'adr' && n.status && n.status !== 'accepted' && <Badge tone="muted">{n.status}</Badge>}
          <span className="ml-auto shrink-0 text-xs text-muted">{relativeTime(n.updatedAt)}</span>
        </span>
        {(n.snippet || projectName) && (
          <span className="truncate text-xs text-muted">
            {projectName && <span className="mr-2 text-fg/70">{projectName}</span>}
            {n.snippet && <Snippet text={n.snippet} />}
          </span>
        )}
      </button>
    </li>
  );
}

// ── /notes ───────────────────────────────────────────────────────────────────

function NotesHome() {
  const { navigate, toast } = useShell();
  const [query, setQuery] = useState('');
  const [type, setType] = useState<NoteType | ''>('');
  const [project, setProject] = useState<string>('all');
  const projects = useQuery(() => projectsApi.list({ includeArchived: true }), []);
  const list = useQuery(
    () =>
      api.list({
        query: query.trim() || undefined,
        type: type || undefined,
        projectId: project === 'all' ? undefined : project === 'inbox' ? null : project,
      }),
    [query, type, project],
  );
  useNotesEvents(list.reload);
  useCrumbs([]);
  const names = new Map((projects.data ?? []).map((p) => [p.id, p.name]));

  return (
    <div className="mx-auto max-w-4xl p-8">
      <header className="mb-6 flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Notes</h1>
          <p className="mt-1 text-sm text-muted">Notes, decisions and diagrams, saved as markdown files you own.</p>
        </div>
        <div className="flex gap-2">
          <Button variant="ghost" size="sm" icon={FolderOpen} title="Show notes folder" onClick={() => void api.revealFolder({})} />
          <Button
            variant="ghost"
            size="sm"
            icon={RefreshCw}
            title="Rescan notes folder"
            onClick={() => void api.reindex().then((n) => toast(n ? `${n} note(s) updated` : 'Up to date'))}
          />
          <Button variant="primary" icon={FilePlus2} onClick={() => void createNote({}, (id) => navigate(`/notes/${id}`), toast)}>
            New note
          </Button>
        </div>
      </header>

      <div className="mb-4 flex gap-2">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-muted" />
          <Input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search all notes…"
            className="pl-8"
          />
        </div>
        <Select className="w-36" value={type} onChange={(e) => setType(e.target.value as NoteType | '')}>
          <option value="">All types</option>
          <option value="note">Notes</option>
          <option value="adr">ADRs</option>
          <option value="diagram">Diagrams</option>
        </Select>
        <Select className="w-44" value={project} onChange={(e) => setProject(e.target.value)}>
          <option value="all">All projects</option>
          <option value="inbox">Inbox</option>
          {projects.data?.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </Select>
      </div>

      {list.loading && !list.data && <Spinner />}
      {list.data?.length === 0 &&
        (query || type || project !== 'all' ? (
          <p className="px-3 py-6 text-sm text-muted">No matching notes.</p>
        ) : (
          <EmptyState icon={NotebookPen} title="No notes yet">
            Capture what you learn, why you decided things, and how your systems fit together.
          </EmptyState>
        ))}
      <ul className="divide-y divide-border/60">
        {list.data?.map((n) => (
          <NoteRow
            key={n.id}
            n={n}
            projectName={n.projectId ? (names.get(n.projectId) ?? 'Removed project') : undefined}
            onOpen={() => navigate(`/notes/${n.id}`)}
          />
        ))}
      </ul>
    </div>
  );
}

function NotesPage({ subpath }: PageProps) {
  const { navigate } = useShell();
  const id = subpath.split('/')[1];
  if (!id) return <NotesHome />;
  return (
    <div className="mx-auto max-w-7xl p-8 pt-5">
      <Button variant="ghost" size="sm" icon={ArrowLeft} className="mb-3 -ml-2" onClick={() => navigate('/notes')}>
        All notes
      </Button>
      <NoteEditor id={id} crumbs={[]} onDeleted={() => navigate('/notes')} />
    </div>
  );
}

// ── Project tabs ─────────────────────────────────────────────────────────────

function BackTo({ label, to }: { label: string; to: string }) {
  const { navigate } = useShell();
  return (
    <Button variant="ghost" size="sm" icon={ArrowLeft} className="mb-3 -ml-2" onClick={() => navigate(to)}>
      {label}
    </Button>
  );
}

function ProjectNotesTab({ project, subpath }: ProjectTabProps) {
  const { navigate, toast } = useShell();
  const base = `/projects/${project.id}/notes`;
  const noteId = subpath.split('/')[1];
  const list = useQuery(() => api.list({ projectId: sharedId(project), type: 'note' }), [project.id]);
  useNotesEvents(list.reload);

  if (noteId) {
    return (
      <>
        <BackTo label="All notes" to={base} />
        <NoteEditor id={noteId} crumbs={[project.name, 'Notes']} onDeleted={() => navigate(base)} />
      </>
    );
  }
  return (
    <div>
      <div className="mb-3 flex justify-end">
        <Button
          variant="primary"
          size="sm"
          icon={FilePlus2}
          onClick={() => void createNote({ projectId: sharedId(project) }, (id) => navigate(`${base}/${id}`), toast)}
        >
          New note
        </Button>
      </div>
      {list.data?.length === 0 && (
        <EmptyState icon={NotebookPen} title="No notes for this project">
          Onboarding steps, gotchas, things you learned: anything you'd want to remember next time you open this repo.
        </EmptyState>
      )}
      <ul className="divide-y divide-border/60">
        {list.data?.map((n) => (
          <NoteRow key={n.id} n={n} onOpen={() => navigate(`${base}/${n.id}`)} />
        ))}
      </ul>
    </div>
  );
}

function DiagramCard({ n, onOpen }: { n: NoteSummary; onOpen(): void }) {
  const q = useQuery(() => api.get({ id: n.id }), [n.id, n.updatedAt]);
  const code = q.data ? firstMermaid(q.data.body) : null;
  return (
    <button
      onClick={onOpen}
      className="flex flex-col overflow-hidden rounded-lg border border-border bg-panel text-left transition-colors hover:border-muted/50"
    >
      <div className="pointer-events-none flex h-56 items-center justify-center overflow-hidden border-b border-border bg-bg/40">
        {code ? <Mermaid code={code} className="h-full w-full bg-transparent" /> : <span className="text-xs text-muted">No diagram yet</span>}
      </div>
      <div className="flex items-center justify-between px-3 py-2.5">
        <span className="truncate text-sm text-fg">{n.title}</span>
        <span className="text-xs text-muted">{relativeTime(n.updatedAt)}</span>
      </div>
    </button>
  );
}

const statusTone = { proposed: 'accent', accepted: 'green', superseded: 'muted', deprecated: 'red' } as const;

function ArchitectureTab({ project, subpath }: ProjectTabProps) {
  const { navigate, toast } = useShell();
  const base = `/projects/${project.id}/architecture`;
  const noteId = subpath.split('/')[1];
  const adrs = useQuery(() => api.list({ projectId: sharedId(project), type: 'adr' }), [project.id]);
  const diagrams = useQuery(() => api.list({ projectId: sharedId(project), type: 'diagram' }), [project.id]);
  useNotesEvents(() => {
    adrs.reload();
    diagrams.reload();
  });

  if (noteId) {
    return (
      <>
        <BackTo label="Architecture" to={base} />
        <NoteEditor id={noteId} crumbs={[project.name, 'Architecture']} onDeleted={() => navigate(base)} />
      </>
    );
  }

  const open = (id: string) => navigate(`${base}/${id}`);
  return (
    <div className="space-y-8">
      <section>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="flex items-center gap-2 text-sm font-medium text-fg">
            <Workflow className="h-4 w-4 text-muted" /> Diagrams
          </h2>
          <Button size="sm" icon={FilePlus2} onClick={() => void createNote({ projectId: sharedId(project), type: 'diagram' }, open, toast)}>
            New diagram
          </Button>
        </div>
        {diagrams.data?.length === 0 ? (
          <EmptyState icon={Workflow} title="No diagrams yet">
            Sketch the system with Mermaid: services, data flow, sequences. It renders live as you type.
          </EmptyState>
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {diagrams.data?.map((n) => <DiagramCard key={n.id} n={n} onOpen={() => open(n.id)} />)}
          </div>
        )}
      </section>

      <section>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="flex items-center gap-2 text-sm font-medium text-fg">
            <Landmark className="h-4 w-4 text-muted" /> Decisions (ADRs)
          </h2>
          <Button size="sm" icon={FilePlus2} onClick={() => void createNote({ projectId: sharedId(project), type: 'adr' }, open, toast)}>
            New decision
          </Button>
        </div>
        {adrs.data?.length === 0 ? (
          <EmptyState icon={Landmark} title="No decisions recorded">
            An Architecture Decision Record captures why you chose something: the context, the options, the trade-offs.
            Future you will thank you.
          </EmptyState>
        ) : (
          <div className="overflow-hidden rounded-lg border border-border">
            <table className="w-full text-left text-[13px]">
              <thead className="bg-panel text-xs text-muted">
                <tr>
                  <th className="px-3 py-2 font-medium">#</th>
                  <th className="px-3 py-2 font-medium">Decision</th>
                  <th className="px-3 py-2 font-medium">Status</th>
                  <th className="px-3 py-2 text-right font-medium">Updated</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {adrs.data?.map((n) => (
                  <tr key={n.id} onClick={() => open(n.id)} className="cursor-default hover:bg-raised">
                    <td className="px-3 py-2 font-mono text-xs text-muted">{adrLabel(n)}</td>
                    <td className="px-3 py-2 text-fg">{n.title}</td>
                    <td className="px-3 py-2">
                      <Badge tone={statusTone[n.status ?? 'proposed']}>{n.status ?? 'proposed'}</Badge>
                    </td>
                    <td className="px-3 py-2 text-right text-xs text-muted">{relativeTime(n.updatedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function ProjectNotesCard({ project }: { project: ProjectDetail }) {
  const { navigate } = useShell();
  const counts = useQuery(() => api.counts({ projectId: sharedId(project) }), [project.id]);
  const recent = useQuery(() => api.list({ projectId: sharedId(project), limit: 5 }), [project.id]);
  const c = counts.data;
  return (
    <Card title="Knowledge">
      <div className="mb-3 grid grid-cols-3 gap-2 text-center">
        {(
          [
            ['notes', 'Notes', c?.note],
            ['architecture', 'Decisions', c?.adr],
            ['architecture', 'Diagrams', c?.diagram],
          ] as const
        ).map(([tab, label, n]) => (
          <button
            key={label}
            onClick={() => navigate(`/projects/${project.id}/${tab}`)}
            className="rounded-md border border-border py-2 hover:bg-raised"
          >
            <div className="text-lg font-semibold text-fg">{n ?? '–'}</div>
            <div className="text-[11px] text-muted">{label}</div>
          </button>
        ))}
      </div>
      {recent.data && recent.data.length > 0 && (
        <ul className="-mx-3">
          {recent.data.map((n) => (
            <NoteRow
              key={n.id}
              n={n}
              onOpen={() => navigate(`/projects/${project.id}/${n.type === 'note' ? 'notes' : 'architecture'}/${n.id}`)}
            />
          ))}
        </ul>
      )}
    </Card>
  );
}

function RecentNotesWidget() {
  const { navigate } = useShell();
  const list = useQuery(() => api.list({ limit: 6 }), []);
  useNotesEvents(list.reload);
  if (list.data?.length === 0) {
    return <p className="text-sm text-muted">No notes yet. Press ⌘K → "New note".</p>;
  }
  return (
    <ul className="-mx-3">
      {list.data?.map((n) => <NoteRow key={n.id} n={n} onOpen={() => navigate(`/notes/${n.id}`)} />)}
    </ul>
  );
}

export default defineClientModule({
  id: 'notes',
  title: 'Notes',
  icon: NotebookPen,
  nav: { order: 20, shortcut: 'n' },
  page: NotesPage,
  widgets: [{ id: 'notes.recent', title: 'Recent notes', component: RecentNotesWidget, span: 2, order: 3 }],
  extensions: [
    { point: 'project.tab', id: 'notes', title: 'Notes', order: 10, component: ProjectNotesTab },
    { point: 'project.tab', id: 'architecture', title: 'Architecture', order: 20, component: ArchitectureTab },
    { point: 'project.overview', id: 'notes.knowledge', title: 'Knowledge', component: ProjectNotesCard },
  ],
  commands: [
    {
      id: 'notes.new',
      title: 'New note',
      keywords: ['create', 'write', 'capture'],
      run: ({ navigate, toast }) => createNote({}, (id) => navigate(`/notes/${id}`), toast),
    },
    {
      id: 'notes.search',
      title: 'Search notes',
      keywords: ['find'],
      run: ({ navigate }) => navigate('/notes'),
    },
  ],
  async dynamicCommands() {
    const notes = await api.list({ limit: 100 });
    return notes.map((n) => ({
      id: `notes.open.${n.id}`,
      title: `Open note: ${n.title}`,
      group: 'Notes',
      keywords: [n.title, n.type],
      run: ({ navigate }) => navigate(`/notes/${n.id}`),
    }));
  },
});
