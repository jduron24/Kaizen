import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { AlertTriangle, Bot, Download, Play, Plus, RotateCcw, Save, Trash2, Upload } from 'lucide-react';
import { defineClientModule, errorMessage, moduleClient, useCrumbs, useKaizenEvents, useShell, type PageProps } from '@kaizen/module-sdk/client';
import { Badge, Button, Card, EmptyState, Input, Select, Spinner, Textarea, useQuery } from '@kaizen/ui';
import { projectsApi, sharedId, type ProjectDetail } from '@kaizen/projects/client';
import { PROVIDER_INFO } from '@kaizen/llm/types';
import type server from './server';
import type { AgentInput, AgentWithSync, Engine, SyncState } from './server';

export const agentsApi = moduleClient<typeof server>('agents');
const api = agentsApi;

const ENGINES: Engine[] = ['claude-code', 'codex'];
const engineName = (e: Engine) => PROVIDER_INFO[e].name;
const FORMAT: Record<Engine, string> = { 'claude-code': 'subagent', codex: 'skill' };

const stateInfo: Record<SyncState, { label: string; tone: 'green' | 'accent' | 'red' | 'muted' }> = {
  off: { label: 'not synced', tone: 'muted' },
  synced: { label: 'synced', tone: 'green' },
  modified: { label: 'edited outside Kaizen', tone: 'accent' },
  missing: { label: 'file missing', tone: 'red' },
  conflict: { label: 'name taken', tone: 'red' },
};

const EMPTY: AgentInput = {
  name: '',
  description: '',
  instructions: '',
  access: 'read',
  engine: 'claude-code',
  models: { 'claude-code': 'default', codex: 'default' },
  projectIds: [],
};

const toInput = (a: AgentWithSync): AgentInput => ({
  name: a.name,
  description: a.description,
  instructions: a.instructions,
  access: a.access,
  engine: a.engine,
  models: a.models,
  projectIds: a.projectIds,
});

// ── Pieces ───────────────────────────────────────────────────────────────────

function SyncDots({ a }: { a: AgentWithSync }) {
  return (
    <span className="flex gap-1">
      {ENGINES.map((e) => {
        const s = a.files[e].state;
        if (s === 'off') return null;
        return (
          <span
            key={e}
            title={`${engineName(e)}: ${stateInfo[s].label}`}
            className={`rounded px-1 text-[10px] font-medium ${s === 'synced' ? 'bg-emerald-500/15 text-emerald-400' : 'bg-amber-500/15 text-amber-400'}`}
          >
            {e === 'claude-code' ? 'Claude' : 'Codex'}
          </span>
        );
      })}
    </span>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs font-medium text-fg">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-[11px] text-muted">{hint}</span>}
    </label>
  );
}

function ProjectPicker({ value, onChange, projects }: { value: string[]; onChange(ids: string[]): void; projects: { id: string; name: string }[] }) {
  const all = value.length === 0;
  return (
    <div className="space-y-1.5">
      <div className="flex gap-3 text-[13px]">
        <label className="flex items-center gap-1.5">
          <input type="radio" checked={all} onChange={() => onChange([])} /> All projects
        </label>
        <label className="flex items-center gap-1.5">
          <input type="radio" checked={!all} onChange={() => projects[0] && onChange([projects[0].id])} disabled={projects.length === 0} /> Specific projects
        </label>
      </div>
      {!all && (
        <div className="flex flex-wrap gap-1.5">
          {projects.map((p) => {
            const on = value.includes(p.id);
            return (
              <button
                key={p.id}
                type="button"
                onClick={() => onChange(on ? value.filter((x) => x !== p.id) : [...value, p.id])}
                className={`rounded-full border px-2.5 py-0.5 text-xs ${on ? 'border-accent/60 bg-accent/10 text-fg' : 'border-border text-muted hover:text-fg'}`}
              >
                {p.name}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ── Editor ───────────────────────────────────────────────────────────────────

function AgentEditor({ agent, onSaved }: { agent: AgentWithSync | null; onSaved(a: AgentWithSync): void }) {
  const { toast, navigate } = useShell();
  const [form, setForm] = useState<AgentInput>(agent ? toInput(agent) : EMPTY);
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<'edit' | Engine>('edit');
  const projects = useQuery(() => projectsApi.list({ includeArchived: false }), []);
  useEffect(() => setForm(agent ? toInput(agent) : EMPTY), [agent?.id, agent?.updatedAt]);

  const dirty = useMemo(() => JSON.stringify(form) !== JSON.stringify(agent ? toInput(agent) : EMPTY), [form, agent]);
  const set = <K extends keyof AgentInput>(k: K, v: AgentInput[K]) => setForm((f) => ({ ...f, [k]: v }));

  const preview = useQuery(
    () => (view === 'edit' ? Promise.resolve(null) : api.preview(form).catch((e: unknown) => ({ error: errorMessage(e) }))),
    [view, JSON.stringify(form)],
  );

  async function save() {
    setBusy(true);
    try {
      if (agent) {
        const { agent: a, problems } = await api.update({ id: agent.id, ...form });
        problems.forEach((p) => toast(p, 'error'));
        toast(a.sync['claude-code'] || a.sync.codex ? 'Saved and synced' : 'Saved');
        onSaved(a);
      } else {
        const a = await api.create(form);
        toast('Agent created');
        navigate(`/agents/${a.id}`);
      }
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-5">
      <div className="flex items-center gap-2">
        <div className="flex rounded-md border border-border p-0.5">
          {(['edit', ...ENGINES] as const).map((v) => (
            <button
              key={v}
              onClick={() => setView(v)}
              className={`rounded px-2.5 py-1 text-xs ${view === v ? 'bg-raised text-fg' : 'text-muted hover:text-fg'}`}
            >
              {v === 'edit' ? 'Edit' : `${engineName(v)} file`}
            </button>
          ))}
        </div>
        <span className="ml-auto" />
        {dirty && agent && (
          <Button size="sm" variant="ghost" icon={RotateCcw} onClick={() => setForm(toInput(agent))}>
            Discard
          </Button>
        )}
        <Button size="sm" variant="primary" icon={Save} disabled={busy || (!dirty && Boolean(agent))} onClick={() => void save()}>
          {agent ? 'Save' : 'Create agent'}
        </Button>
      </div>

      {view !== 'edit' ? (
        preview.data && 'error' in preview.data ? (
          <p className="text-sm text-red-400">{preview.data.error as string}</p>
        ) : preview.data ? (
          <div>
            <p className="mb-2 text-xs text-muted">
              What Kaizen writes as a {engineName(view)} {FORMAT[view]}
              {agent ? <> to <span className="font-mono">{agent.files[view].path}</span></> : null}.
            </p>
            <pre className="select-text overflow-auto rounded-lg border border-border bg-panel p-4 font-mono text-xs leading-relaxed text-fg/90">
              {(preview.data as Record<Engine, string>)[view]}
            </pre>
          </div>
        ) : (
          <Spinner />
        )
      ) : (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-4">
            <Field label="Name" hint="Lowercase and hyphens. You'll call it by this name, e.g. “use the code-reviewer”.">
              <Input value={form.name} onChange={(e) => set('name', e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-'))} placeholder="code-reviewer" />
            </Field>
            <Field label="Access" hint="Applies in Kaizen and in your coding tools. Agents never commit when Kaizen runs them.">
              <Select value={form.access} onChange={(e) => set('access', e.target.value as AgentInput['access'])}>
                <option value="read">Read only: looks and reports</option>
                <option value="edit">Can edit: may change files</option>
              </Select>
            </Field>
          </div>
          <Field label="When to use it" hint="Claude Code and Codex read this to decide when to bring the agent in. Be specific.">
            <Textarea rows={2} value={form.description} onChange={(e) => set('description', e.target.value)} placeholder="Reviews code changes for bugs and security issues. Use after changing code, before committing." />
          </Field>
          <Field label="Instructions" hint="How it should think and work. Plain language; Markdown is fine.">
            <Textarea rows={14} value={form.instructions} onChange={(e) => set('instructions', e.target.value)} className="font-mono text-xs leading-relaxed" />
          </Field>
          <div className="grid grid-cols-3 gap-4">
            <Field label="Runs on" hint="When Kaizen runs it. Falls back to the other subscription if this one is unavailable or near its limit.">
              <Select value={form.engine} onChange={(e) => set('engine', e.target.value as Engine)}>
                {ENGINES.map((e) => (
                  <option key={e} value={e}>
                    {engineName(e)}
                  </option>
                ))}
              </Select>
            </Field>
            {ENGINES.map((e) => (
              <Field key={e} label={`${engineName(e)} model`} hint={e === 'claude-code' ? '“default” uses the session’s model.' : '“default” uses your Codex config.'}>
                <Input
                  list={`agent-models-${e}`}
                  value={form.models[e]}
                  onChange={(ev) => set('models', { ...form.models, [e]: ev.target.value })}
                  onBlur={(ev) => !ev.target.value.trim() && set('models', { ...form.models, [e]: 'default' })}
                />
                <datalist id={`agent-models-${e}`}>
                  {PROVIDER_INFO[e].models.map((m) => (
                    <option key={m} value={m} />
                  ))}
                </datalist>
              </Field>
            ))}
          </div>
          <Field label="Projects">
            <ProjectPicker value={form.projectIds} onChange={(ids) => set('projectIds', ids)} projects={projects.data ?? []} />
          </Field>
        </div>
      )}
    </div>
  );
}

// ── Sync panel ───────────────────────────────────────────────────────────────

function SyncPanel({ agent, onChange }: { agent: AgentWithSync; onChange(a: AgentWithSync): void }) {
  const { toast } = useShell();
  const [busy, setBusy] = useState<Engine | null>(null);

  async function act(engine: Engine, fn: () => Promise<AgentWithSync | { agent: AgentWithSync; note?: string; problems?: string[] }>) {
    setBusy(engine);
    try {
      const r = await fn();
      if ('files' in r) onChange(r);
      else {
        onChange(r.agent);
        if (r.note) toast(r.note);
        r.problems?.forEach((p) => toast(p, 'error'));
      }
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card title="Use while coding">
      <p className="mb-3 text-xs text-muted">Sync writes this agent into your coding tools so it's there in every session. Kaizen only ever touches the files it wrote.</p>
      <div className="space-y-3">
        {ENGINES.map((e) => {
          const f = agent.files[e];
          const on = agent.sync[e];
          return (
            <div key={e} className="rounded-md border border-border p-3">
              <div className="flex items-center gap-2">
                <span className="text-[13px] font-medium text-fg">{engineName(e)}</span>
                <span className="text-[11px] text-muted">as a {FORMAT[e]}</span>
                <Badge tone={stateInfo[f.state].tone}>{stateInfo[f.state].label}</Badge>
                <label className="ml-auto flex items-center gap-1.5 text-xs text-muted">
                  <input
                    type="checkbox"
                    checked={on}
                    disabled={busy === e || (f.state === 'conflict' && !on)}
                    onChange={(ev) => void act(e, () => api.setSync({ id: agent.id, engine: e, enabled: ev.target.checked }))}
                  />
                  Sync
                </label>
              </div>
              <p className="mt-1 truncate font-mono text-[11px] text-muted" title={f.path}>
                {f.path}
              </p>
              {f.state === 'modified' && (
                <div className="mt-2 flex items-center gap-2">
                  <span className="text-[11px] text-amber-400">Changed outside Kaizen.</span>
                  <Button size="sm" icon={Download} disabled={busy === e} onClick={() => void act(e, () => api.importChanges({ id: agent.id, engine: e }))}>
                    Import changes
                  </Button>
                  <Button size="sm" variant="ghost" icon={Upload} disabled={busy === e} onClick={() => void act(e, () => api.overwrite({ id: agent.id, engine: e }))}>
                    Overwrite
                  </Button>
                </div>
              )}
              {f.state === 'missing' && (
                <Button className="mt-2" size="sm" icon={Upload} disabled={busy === e} onClick={() => void act(e, () => api.overwrite({ id: agent.id, engine: e }))}>
                  Write it again
                </Button>
              )}
              {f.state === 'conflict' && (
                <p className="mt-2 flex items-center gap-1.5 text-[11px] text-red-400">
                  <AlertTriangle className="h-3 w-3" /> A file with this name already exists and isn't Kaizen's. Rename the agent to sync it.
                </p>
              )}
              {on && f.state === 'synced' && (
                <p className="mt-2 text-[11px] text-muted">
                  {e === 'claude-code' ? (
                    <>
                      In Claude Code: <span className="font-mono text-fg/80">“use the {agent.name} agent to …”</span>, or it's picked automatically when relevant. New
                      sessions see it.
                    </>
                  ) : (
                    <>
                      In Codex: <span className="font-mono text-fg/80">“use the {agent.name} skill to …”</span>, or it's picked automatically when relevant. New sessions
                      see it.
                    </>
                  )}
                </p>
              )}
            </div>
          );
        })}
      </div>
    </Card>
  );
}

// ── Try it ───────────────────────────────────────────────────────────────────

function TryPanel({ agent, fixedProject }: { agent: AgentWithSync; fixedProject?: ProjectDetail }) {
  const { toast, navigate, modules } = useShell();
  const projects = useQuery(() => projectsApi.list({ includeArchived: false }), []);
  const allowed = (projects.data ?? []).filter((p) => agent.projectIds.length === 0 || agent.projectIds.includes(p.id));
  const [projectId, setProjectId] = useState(fixedProject?.id ?? '');
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!projectId && allowed[0]) setProjectId(allowed[0].id);
  }, [allowed, projectId]);

  if (!modules.some((m) => m.id === 'llm')) return null;

  async function run() {
    if (!projectId || !prompt.trim()) return;
    setBusy(true);
    try {
      const r = await api.run({ id: agent.id, projectId, prompt });
      if (r.fellBack) toast(`${engineName(agent.engine)} wasn't available, so ${engineName(r.provider)} is running it.`);
      navigate(`/projects/${projectId}/ask/run/${r.runId}`);
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Try it here">
      <p className="mb-3 text-xs text-muted">
        {agent.access === 'read'
          ? 'Run it once on a project in Kaizen. It can read the code but never changes it.'
          : 'Run it once on a project in Kaizen. It edits files directly in the project folder. You can review and undo the run, and nothing is committed.'}
      </p>
      <div className="space-y-2">
        {!fixedProject && (
          <Select value={projectId} onChange={(e) => setProjectId(e.target.value)} className="h-7 text-xs">
            {allowed.length === 0 && <option value="">No matching projects</option>}
            {allowed.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
        )}
        <Textarea
          rows={3}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void run();
          }}
          placeholder={agent.access === 'read' ? 'e.g. Review my uncommitted changes' : 'e.g. Add tests for src/auth'}
        />
        <Button size="sm" variant="primary" icon={Play} disabled={busy || !projectId || !prompt.trim()} onClick={() => void run()}>
          {busy ? 'Starting…' : `Run ${agent.name}`}
        </Button>
      </div>
    </Card>
  );
}

// ── Pages ────────────────────────────────────────────────────────────────────

function Starters({ onCreated }: { onCreated(a: AgentWithSync): void }) {
  const { toast } = useShell();
  const starters = useQuery(() => api.starters(), []);
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {starters.data?.map((s) => (
        <button
          key={s.id}
          onClick={() =>
            void api
              .createFromStarter({ starterId: s.id })
              .then(onCreated)
              .catch((e: unknown) => toast(errorMessage(e), 'error'))
          }
          className="rounded-lg border border-border bg-panel p-3 text-left hover:border-accent/50"
        >
          <span className="flex items-center gap-2 text-[13px] font-medium text-fg">
            {s.title} <Badge tone={s.access === 'read' ? 'muted' : 'accent'}>{s.access === 'read' ? 'read only' : 'can edit'}</Badge>
          </span>
          <span className="mt-1 block text-xs text-muted">{s.description}</span>
        </button>
      ))}
    </div>
  );
}

function AgentsPage({ subpath }: PageProps) {
  const { navigate, toast } = useShell();
  const id = subpath.split('/').filter(Boolean)[0];
  const list = useQuery(() => api.list(), []);
  useKaizenEvents((e) => e.type.startsWith('agent.') && list.reload());
  const selected = id && id !== 'new' ? list.data?.find((a) => a.id === id) ?? null : null;
  useCrumbs(id === 'new' ? ['New agent'] : selected ? [selected.name] : null, 1);

  const replace = () => list.reload();

  async function remove(a: AgentWithSync) {
    const synced = ENGINES.filter((e) => a.sync[e]).map(engineName);
    if (!window.confirm(`Delete ${a.name}?${synced.length ? ` Its ${synced.join(' and ')} file${synced.length > 1 ? 's' : ''} will be removed too.` : ''}`)) return;
    try {
      const { kept } = await api.remove({ id: a.id });
      if (kept.length) toast(`Kept ${kept.join(', ')} because it was edited outside Kaizen.`);
      navigate('/agents');
      list.reload();
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  }

  return (
    <div className="flex h-full">
      <aside className="w-64 shrink-0 overflow-y-auto border-r border-border p-3">
        <div className="mb-3 flex items-center justify-between">
          <h1 className="text-sm font-semibold text-fg">Agents</h1>
          <Button size="sm" icon={Plus} onClick={() => navigate('/agents/new')}>
            New
          </Button>
        </div>
        {!list.data ? (
          <Spinner />
        ) : list.data.length === 0 ? (
          <p className="text-xs text-muted">No agents yet.</p>
        ) : (
          <ul className="space-y-0.5">
            {list.data.map((a) => (
              <li key={a.id}>
                <button
                  onClick={() => navigate(`/agents/${a.id}`)}
                  className={`w-full rounded-md px-2 py-1.5 text-left hover:bg-raised ${a.id === id ? 'bg-raised' : ''}`}
                >
                  <span className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-[13px] text-fg">{a.name}</span>
                    <SyncDots a={a} />
                  </span>
                  <span className="block truncate text-[11px] text-muted">{a.description}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </aside>

      <main className="min-w-0 flex-1 overflow-y-auto p-6">
        {id === 'new' ? (
          <div className="mx-auto max-w-3xl space-y-6">
            <section>
              <h2 className="mb-1 text-base font-semibold text-fg">Start from a template</h2>
              <p className="mb-3 text-sm text-muted">Each one is a solid starting point you can make your own.</p>
              <Starters onCreated={(a) => navigate(`/agents/${a.id}`)} />
            </section>
            <section>
              <h2 className="mb-3 text-base font-semibold text-fg">Or from scratch</h2>
              <AgentEditor agent={null} onSaved={replace} />
            </section>
          </div>
        ) : selected ? (
          <div className="mx-auto grid max-w-6xl gap-6 xl:grid-cols-[minmax(0,1fr)_22rem]">
            <div className="min-w-0">
              <div className="mb-4 flex items-center gap-2">
                <Bot className="h-5 w-5 text-muted" />
                <h1 className="text-lg font-semibold text-fg">{selected.name}</h1>
                <Badge tone={selected.access === 'read' ? 'muted' : 'accent'}>{selected.access === 'read' ? 'read only' : 'can edit'}</Badge>
                <Button className="ml-auto" size="sm" variant="ghost" icon={Trash2} onClick={() => void remove(selected)}>
                  Delete
                </Button>
              </div>
              <AgentEditor agent={selected} onSaved={replace} />
            </div>
            <div className="space-y-4">
              <SyncPanel agent={selected} onChange={replace} />
              <TryPanel agent={selected} />
            </div>
          </div>
        ) : id ? (
          list.data ? (
            <EmptyState icon={Bot} title="Agent not found" />
          ) : (
            <Spinner />
          )
        ) : (
          <div className="mx-auto max-w-3xl space-y-6">
            <div>
              <h1 className="text-xl font-semibold text-fg">Agents</h1>
              <p className="mt-1 text-sm text-muted">
                Define an agent once, then sync it into Claude Code (as a subagent) and Codex (as a skill) so it's there whenever you're programming. Kaizen can
                also run it for you on either subscription.
              </p>
            </div>
            <Starters onCreated={(a) => navigate(`/agents/${a.id}`)} />
            <Button icon={Plus} onClick={() => navigate('/agents/new')}>
              Write one from scratch
            </Button>
          </div>
        )}
      </main>
    </div>
  );
}

/** Overview card on each project: the agents that apply here. */
function ProjectAgentsCard({ project }: { project: ProjectDetail }) {
  const { navigate } = useShell();
  const list = useQuery(() => api.list(), []);
  const mine = (list.data ?? []).filter((a) => a.projectIds.length === 0 || a.projectIds.includes(sharedId(project)));
  return (
    <Card
      title="Agents"
      actions={
        <button className="text-xs text-muted hover:text-fg" onClick={() => navigate('/agents')}>
          Manage
        </button>
      }
    >
      {!list.data ? (
        <Spinner />
      ) : mine.length === 0 ? (
        <p className="text-sm text-muted">
          No agents yet.{' '}
          <button className="text-accent hover:underline" onClick={() => navigate('/agents/new')}>
            Create one
          </button>
        </p>
      ) : (
        <ul className="space-y-1.5">
          {mine.map((a) => (
            <li key={a.id} className="flex items-center gap-2">
              <button className="min-w-0 flex-1 truncate text-left text-[13px] text-fg hover:underline" onClick={() => navigate(`/agents/${a.id}`)}>
                {a.name}
              </button>
              {a.projectIds.length > 0 && <Badge tone="blue">this project</Badge>}
              <SyncDots a={a} />
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

export default defineClientModule({
  id: 'agents',
  title: 'Agents',
  icon: Bot,
  nav: { order: 28, shortcut: 'a' },
  page: AgentsPage,
  extensions: [{ point: 'project.overview', id: 'agents.project', title: 'Agents', order: 5, component: ProjectAgentsCard }],
  commands: [
    { id: 'agents.new', title: 'New agent', keywords: ['create', 'subagent', 'skill'], run: ({ navigate }) => navigate('/agents/new') },
  ],
  async dynamicCommands() {
    const list = await api.list();
    return list.map((a) => ({
      id: `agents.open.${a.id}`,
      title: `Agent: ${a.name}`,
      group: 'Agents',
      keywords: [a.name, a.description],
      run: ({ navigate }) => navigate(`/agents/${a.id}`),
    }));
  },
});
