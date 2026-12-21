import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Bot, Copy, MessageSquarePlus, RefreshCw, Send, Sparkles, TriangleAlert } from 'lucide-react';
import { defineClientModule, errorMessage, useCrumbs, useKaizenEvents, useShell, type PageProps } from '@kaizen/module-sdk/client';
import { Badge, Button, Card, EmptyState, Input, Select, Spinner, Textarea, relativeTime, useQuery } from '@kaizen/ui';
import { projectsApi, type ProjectTabProps } from '@kaizen/projects/client';
import { PROVIDERS, PROVIDER_INFO, type LimitWindow, type ProviderId, type ProviderStatus } from '@kaizen/llm/types';
import type { AskContext, Task } from './server';
import { RunList, RunView, formatTokens, llmApi as api, providerName } from './run';

export { llmApi } from './run';

// ── Asking ───────────────────────────────────────────────────────────────────

interface Suggestion {
  label: string;
  prompt: string;
  task: Task;
}

function suggestionsFor(context: AskContext | null): Suggestion[] {
  if (!context)
    return [
      { label: 'Explain the architecture', prompt: 'Explain the architecture of this project: the main parts, how they talk to each other, and where to start reading.', task: 'ask' },
      { label: 'What would you improve?', prompt: 'Look around this codebase. What are the three improvements with the best payoff, and why?', task: 'review' },
      { label: 'Teach me something', prompt: 'Pick one non-obvious pattern or technique used in this codebase and teach it to me, with an example from the code.', task: 'ask' },
    ];
  if (context.type === 'working')
    return [
      { label: 'Review my changes', prompt: 'Review my uncommitted changes. Lead with bugs and risks, then design, then nits.', task: 'review' },
      { label: 'Write a commit message', prompt: 'Write a clear conventional commit message for these changes (subject ≤ 72 chars, then a short body).', task: 'ask' },
      { label: 'What did I forget?', prompt: 'What might I have forgotten in these changes: tests, edge cases, docs, cleanup?', task: 'review' },
    ];
  if (context.type === 'commit')
    return [
      { label: 'Review this commit', prompt: 'Review this commit. Lead with bugs and risks, then design, then nits.', task: 'review' },
      { label: 'Explain it', prompt: 'Explain what this commit does and why, as if onboarding me to this code.', task: 'ask' },
      { label: 'What could break?', prompt: 'What could this commit break? Think about callers, edge cases and data.', task: 'review' },
    ];
  return [
    { label: 'Review this PR', prompt: 'Review this pull request. Lead with bugs and risks, then design, then nits. End with a verdict.', task: 'review' },
    { label: 'Summarize it', prompt: 'Summarize this pull request for a reviewer in five bullet points.', task: 'ask' },
    { label: 'Questions to ask', prompt: 'What questions should I ask the author before approving this PR?', task: 'review' },
  ];
}

/** The question box. Calls `onStarted` with the new run id. */
export function AskComposer({
  projectId,
  context,
  onStarted,
  autoFocus,
}: {
  projectId?: string;
  context: AskContext | null;
  onStarted(runId: string): void;
  autoFocus?: boolean;
}) {
  const { toast } = useShell();
  const [prompt, setPrompt] = useState('');
  const [provider, setProvider] = useState<ProviderId | ''>('');
  const [busy, setBusy] = useState(false);
  const providers = useQuery(() => api.providers(), []);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (autoFocus) ref.current?.focus();
  }, [autoFocus]);

  const connected = (providers.data ?? []).filter((p) => p.installed && p.auth.loggedIn);

  async function send(text: string, task: Task) {
    if (!text.trim() || busy) return;
    setBusy(true);
    try {
      const { runId } = await api.ask({ projectId, prompt: text, context: context ?? undefined, task, provider: provider || undefined });
      setPrompt('');
      onStarted(runId);
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy(false);
    }
  }

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void send(prompt, 'ask');
    }
  };

  if (providers.data && connected.length === 0) {
    return (
      <EmptyState icon={Bot} title="No subscription connected" action={<HubLink />}>
        Log in to Claude Code or Codex in a terminal, then refresh the LLM Hub.
      </EmptyState>
    );
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-1.5">
        {suggestionsFor(context).map((s) => (
          <button
            key={s.label}
            disabled={busy}
            onClick={() => void send(s.prompt, s.task)}
            className="rounded-full border border-border px-2.5 py-1 text-xs text-muted hover:border-accent/50 hover:text-fg disabled:opacity-50"
          >
            {s.label}
          </button>
        ))}
      </div>
      <div className="rounded-lg border border-border bg-panel p-2 focus-within:border-accent/50">
        <Textarea
          ref={ref}
          rows={3}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={onKey}
          placeholder={context ? 'Ask about this…' : projectId ? 'Ask about this project…' : 'Ask anything…'}
          className="resize-none border-0 bg-transparent focus:border-0"
        />
        <div className="flex items-center gap-2 px-1">
          <Select value={provider} onChange={(e) => setProvider(e.target.value as ProviderId | '')} className="h-7 w-44 text-xs" title="Which subscription answers">
            <option value="">Profile default</option>
            {connected.map((p) => (
              <option key={p.id} value={p.id}>
                {providerName(p.id)}
              </option>
            ))}
          </Select>
          <span className="text-[11px] text-muted" title="Claude Code is limited to the project folder. Codex's sandbox blocks writes and network, but not reads elsewhere, so it is told to stay in the project.">
            {projectId ? 'Can read the project; never edits it.' : ''}
          </span>
          <span className="ml-auto text-[11px] text-muted">⌘↵</span>
          <Button size="sm" variant="primary" icon={busy ? undefined : Send} disabled={busy || !prompt.trim()} onClick={() => void send(prompt, 'ask')}>
            {busy ? 'Starting…' : 'Ask'}
          </Button>
        </div>
      </div>
    </div>
  );
}

function HubLink() {
  const { navigate } = useShell();
  return (
    <Button size="sm" icon={Sparkles} onClick={() => navigate('/llm')}>
      Open LLM Hub
    </Button>
  );
}

/** Reads `/commit/<hash>`, `/pr/<n>`, `/working[/<kind>/<path>]` into a context. */
export function parseContext(parts: string[]): AskContext | null {
  const [type, a, ...rest] = parts;
  if (type === 'commit' && a && /^[0-9a-f]{4,40}$/i.test(a)) return { type: 'commit', hash: a };
  if (type === 'pr' && a && /^\d+$/.test(a)) return { type: 'pr', number: Number(a) };
  if (type === 'working') {
    if ((a === 'staged' || a === 'unstaged' || a === 'untracked') && rest.length) return { type: 'working', kind: a, path: decodeURIComponent(rest.join('/')) };
    return { type: 'working' };
  }
  return null;
}

function contextLabel(c: AskContext): string {
  if (c.type === 'commit') return `Commit ${c.hash.slice(0, 7)}`;
  if (c.type === 'pr') return `Pull request #${c.number}`;
  return c.path ? `Changes in ${c.path}` : 'Uncommitted changes';
}

/** Project tab. Routes: / · /run/<id> · /commit/<hash> · /pr/<n> · /working */
function AskTab({ project, subpath }: ProjectTabProps) {
  const { navigate } = useShell();
  const parts = subpath.split('/').filter(Boolean);
  const base = `/projects/${project.id}/ask`;
  const runId = parts[0] === 'run' ? parts[1] : undefined;
  const context = runId ? null : parseContext(parts);
  const runs = useQuery(() => api.runs({ projectId: project.id, limit: 50 }), [project.id]);
  useKaizenEvents((e) => {
    if ((e.type === 'llm.run.started' || e.type === 'llm.run.finished') && (e.payload as { projectId?: string }).projectId === project.id) runs.reload();
  });
  useCrumbs(runId ? [project.name, 'Ask', 'Answer'] : context ? [project.name, 'Ask', contextLabel(context)] : null, 2);

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_18rem]">
      <div className="min-w-0 space-y-4">
        {runId ? (
          <>
            <RunView runId={runId} projectId={project.id} />
            <div className="border-t border-border pt-4">
              <p className="mb-2 text-xs font-medium uppercase tracking-wide text-muted">Ask a follow-up</p>
              <AskComposer projectId={project.id} context={null} onStarted={(id) => navigate(`${base}/run/${id}`)} />
            </div>
          </>
        ) : (
          <>
            {context && (
              <div className="flex items-center gap-2 text-sm">
                <Badge tone="blue">{contextLabel(context)}</Badge>
                <span className="text-muted">is included with your question.</span>
                <button className="ml-auto text-xs text-muted hover:text-fg" onClick={() => navigate(base)}>
                  Remove
                </button>
              </div>
            )}
            <AskComposer projectId={project.id} context={context} autoFocus onStarted={(id) => navigate(`${base}/run/${id}`)} />
            {!context && (
              <div className="flex flex-wrap gap-2 text-xs text-muted">
                Include:
                {project.isGit && (
                  <button className="text-accent hover:underline" onClick={() => navigate(`${base}/working`)}>
                    uncommitted changes
                  </button>
                )}
                <span>· or use “Ask AI” on a commit or pull request in Changes.</span>
              </div>
            )}
          </>
        )}
      </div>
      <aside className="min-w-0">
        <div className="mb-2 flex items-center justify-between">
          <p className="text-xs font-medium uppercase tracking-wide text-muted">History</p>
          {runId && (
            <Button size="sm" variant="ghost" icon={MessageSquarePlus} onClick={() => navigate(base)}>
              New
            </Button>
          )}
        </div>
        {runs.data ? <RunList runs={runs.data} activeId={runId} onOpen={(id) => navigate(`${base}/run/${id}`)} /> : <Spinner />}
      </aside>
    </div>
  );
}

// ── Hub page ─────────────────────────────────────────────────────────────────

function LimitBars({ windows }: { windows: LimitWindow[] }) {
  return (
    <div className="space-y-1.5">
      {windows.map((w) => {
        const pct = Math.round(w.utilization * 100);
        const tone = pct >= 90 ? 'bg-red-400' : pct >= 70 ? 'bg-amber-400' : 'bg-accent';
        return (
          <div key={w.name} title={w.resetsAt ? `Resets ${new Date(w.resetsAt).toLocaleString()}` : undefined}>
            <div className="flex justify-between text-[11px] text-muted">
              <span>{w.name} limit</span>
              <span>
                {pct}% used{w.resetsAt ? ` · resets ${resetIn(w.resetsAt)}` : ''}
              </span>
            </div>
            <div className="mt-0.5 h-1.5 overflow-hidden rounded-full bg-raised">
              <div className={`h-full ${tone}`} style={{ width: `${Math.max(2, pct)}%` }} />
            </div>
          </div>
        );
      })}
    </div>
  );
}

function resetIn(iso: string): string {
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 0) return 'now';
  const h = Math.floor(ms / 3_600_000);
  const m = Math.round((ms % 3_600_000) / 60_000);
  return h >= 24 ? `in ${Math.round(h / 24)}d` : h > 0 ? `in ${h}h ${m}m` : `in ${m}m`;
}

function ProviderCard({ p, limits }: { p: ProviderStatus; limits?: { windows: LimitWindow[]; at: string } }) {
  const { toast } = useShell();
  const info = PROVIDER_INFO[p.id];
  const ok = p.installed && p.auth.loggedIn && !p.auth.usingApiKey;
  const command = !p.installed ? info.installHint : !p.auth.loggedIn || p.auth.usingApiKey ? info.loginCommand : null;
  return (
    <Card
      title={
        <span className="flex items-center gap-2">
          {info.name}
          {ok ? <Badge tone="green">connected</Badge> : p.installed ? <Badge tone="accent">needs login</Badge> : <Badge tone="muted">not installed</Badge>}
        </span>
      }
      actions={p.version ? <span className="text-xs text-muted">v{p.version}</span> : undefined}
    >
      <div className="space-y-3 text-[13px]">
        <p className="text-muted">
          {ok
            ? `Using your ${info.subscription} subscription${p.auth.plan ? ` (${p.auth.plan})` : ''} via ${p.auth.method ?? 'login'}.`
            : (p.auth.detail ?? `Connect your ${info.subscription} subscription.`)}
        </p>
        {p.auth.usingApiKey && (
          <p className="flex items-center gap-1.5 text-xs text-amber-400">
            <TriangleAlert className="h-3.5 w-3.5" /> Kaizen won't use API-key logins: they bill per token.
          </p>
        )}
        {command && (
          <button
            className="flex w-full items-center justify-between rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg hover:border-accent/50"
            title="Copy, then run it in a terminal"
            onClick={() => void navigator.clipboard.writeText(command).then(() => toast('Copied. Run it in a terminal, then refresh.'))}
          >
            {command} <Copy className="h-3 w-3 text-muted" />
          </button>
        )}
        {limits && limits.windows.length > 0 ? (
          <div>
            <LimitBars windows={limits.windows} />
            <p className="mt-1 text-[11px] text-muted">As of your last run, {relativeTime(limits.at)}.</p>
          </div>
        ) : ok ? (
          <p className="text-[11px] text-muted">{p.id === 'claude-code' ? 'Plan limits show up after your first run.' : 'Codex does not report plan limits to other apps.'}</p>
        ) : null}
      </div>
    </Card>
  );
}

const TASK_INFO: Record<Task, { title: string; hint: string }> = {
  ask: { title: 'Ask', hint: 'Questions, explanations, commit messages' },
  review: { title: 'Review', hint: 'Code, commit and PR reviews' },
  agent: { title: 'Agents', hint: 'Coming in Phase 4' },
};

function ProfilesCard({ providers }: { providers: ProviderStatus[] }) {
  const { toast } = useShell();
  const q = useQuery(() => api.profiles(), []);
  const [draft, setDraft] = useState<Record<string, string>>({});
  if (!q.data) return <Card title="Model profiles"><Spinner /></Card>;

  async function save(task: Task, provider: ProviderId | null, model: string) {
    try {
      await api.setProfile({ task, provider, model });
      q.reload();
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  }

  return (
    <Card title="Model profiles">
      <p className="mb-3 text-xs text-muted">Which subscription and model handles each kind of work. "Auto" uses the first connected one.</p>
      <div className="space-y-2">
        {(Object.keys(TASK_INFO) as Task[]).map((task) => {
          const prof = q.data![task];
          const models = prof.provider ? PROVIDER_INFO[prof.provider].models : ['default'];
          const listId = `models-${task}`;
          return (
            <div key={task} className="grid grid-cols-[7rem_1fr_9rem] items-center gap-2">
              <div>
                <p className="text-[13px] text-fg">{TASK_INFO[task].title}</p>
                <p className="text-[11px] text-muted">{TASK_INFO[task].hint}</p>
              </div>
              <Select value={prof.provider ?? ''} onChange={(e) => void save(task, (e.target.value || null) as ProviderId | null, 'default')} className="h-7 text-xs">
                <option value="">Auto</option>
                {PROVIDERS.map((p) => (
                  <option key={p} value={p} disabled={!providers.find((s) => s.id === p)?.auth.loggedIn}>
                    {providerName(p)}
                  </option>
                ))}
              </Select>
              <>
                <Input
                  list={listId}
                  value={draft[task] ?? prof.model}
                  onChange={(e) => setDraft({ ...draft, [task]: e.target.value })}
                  onBlur={(e) => {
                    const v = e.target.value.trim() || 'default';
                    setDraft(({ [task]: _, ...rest }) => rest);
                    if (v !== prof.model) void save(task, prof.provider, v);
                  }}
                  className="h-7 text-xs"
                  placeholder="default"
                  title="Model alias or full name"
                />
                <datalist id={listId}>
                  {models.map((m) => (
                    <option key={m} value={m} />
                  ))}
                </datalist>
              </>
            </div>
          );
        })}
      </div>
    </Card>
  );
}

function UsageCard() {
  const q = useQuery(() => api.usage(), []);
  useKaizenEvents((e) => e.type === 'llm.run.finished' && q.reload());
  const rows = q.data ?? [];
  return (
    <Card title="Usage">
      {rows.length === 0 ? (
        <p className="text-sm text-muted">No runs in the last 7 days.</p>
      ) : (
        <table className="w-full text-[13px]">
          <thead>
            <tr className="text-left text-[11px] uppercase tracking-wide text-muted">
              <th className="pb-1 font-medium" />
              <th className="pb-1 font-medium">Runs</th>
              <th className="pb-1 font-medium">Tokens in</th>
              <th className="pb-1 font-medium">Tokens out</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={`${r.provider}-${r.window}`} className="border-t border-border">
                <td className="py-1.5 text-fg">
                  {providerName(r.provider)} <span className="text-muted">· {r.window === 'today' ? 'today' : '7 days'}</span>
                </td>
                <td>
                  {r.runs}
                  {r.failed > 0 && <span className="text-red-400"> ({r.failed} failed)</span>}
                </td>
                <td>{formatTokens(r.inputTokens)}</td>
                <td>{formatTokens(r.outputTokens)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="mt-2 text-[11px] text-muted">Runs from Kaizen only. Your plan's limits above include everything else you do with these subscriptions.</p>
    </Card>
  );
}

function HubPage({ subpath }: PageProps) {
  const { navigate } = useShell();
  const parts = subpath.split('/').filter(Boolean);
  const runId = parts[0] === 'runs' ? parts[1] : undefined;
  const [refreshing, setRefreshing] = useState(false);
  const providers = useQuery(() => api.providers(), []);
  const limits = useQuery(() => api.limits(), []);
  const runs = useQuery(() => api.runs({ limit: 30 }), []);
  useKaizenEvents((e) => {
    if (e.type === 'llm.limits') limits.reload();
    if (e.type === 'llm.run.started' || e.type === 'llm.run.finished') runs.reload();
  });
  useCrumbs(runId ? ['Answer'] : null, 1);

  async function refresh() {
    setRefreshing(true);
    try {
      await api.providers({ refresh: true });
      providers.reload();
    } finally {
      setRefreshing(false);
    }
  }

  if (runId) {
    return (
      <div className="mx-auto max-w-3xl p-6">
        <button className="mb-4 text-xs text-muted hover:text-fg" onClick={() => navigate('/llm')}>
          ← LLM Hub
        </button>
        <RunView runId={runId} />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-5xl space-y-6 p-6">
      <header className="flex items-end justify-between">
        <div>
          <h1 className="text-xl font-semibold text-fg">LLM Hub</h1>
          <p className="text-sm text-muted">Your subscriptions, through the official Claude Code and Codex CLIs. No API keys, no tokens stored.</p>
        </div>
        <Button size="sm" icon={RefreshCw} disabled={refreshing} onClick={() => void refresh()}>
          {refreshing ? 'Checking…' : 'Refresh'}
        </Button>
      </header>

      {providers.error && <p className="text-sm text-red-400">{providers.error}</p>}
      <div className="grid gap-4 md:grid-cols-2">
        {providers.data
          ? providers.data.map((p) => <ProviderCard key={p.id} p={p} limits={limits.data?.[p.id]} />)
          : PROVIDERS.map((p) => (
              <Card key={p} title={PROVIDER_INFO[p].name}>
                <Spinner />
              </Card>
            ))}
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <ProfilesCard providers={providers.data ?? []} />
        <UsageCard />
      </div>

      <section>
        <h2 className="mb-2 text-sm font-medium text-fg">Ask</h2>
        <AskComposer context={null} onStarted={(id) => navigate(`/llm/runs/${id}`)} />
        <p className="mt-2 text-xs text-muted">Questions here don't see any project. Use a project's Ask tab to let the model read its code.</p>
      </section>

      <section>
        <h2 className="mb-2 text-sm font-medium text-fg">Recent runs</h2>
        {runs.data ? (
          <RunList
            runs={runs.data}
            onOpen={(id) => {
              const r = runs.data!.find((x) => x.id === id);
              navigate(r?.projectId ? `/projects/${r.projectId}/ask/run/${id}` : `/llm/runs/${id}`);
            }}
          />
        ) : (
          <Spinner />
        )}
      </section>
    </div>
  );
}

// ── Today widget ─────────────────────────────────────────────────────────────

function SubscriptionsWidget() {
  const { navigate } = useShell();
  const providers = useQuery(() => api.providers(), []);
  const limits = useQuery(() => api.limits(), []);
  useKaizenEvents((e) => e.type === 'llm.limits' && limits.reload());
  if (!providers.data) return <Spinner />;
  return (
    <div className="space-y-3">
      {providers.data.map((p) => {
        const ok = p.installed && p.auth.loggedIn && !p.auth.usingApiKey;
        const l = limits.data?.[p.id];
        return (
          <div key={p.id}>
            <div className="mb-1 flex items-center justify-between text-[13px]">
              <span className="text-fg">{providerName(p.id)}</span>
              {ok ? <Badge tone="green">{p.auth.plan ?? 'connected'}</Badge> : <Badge tone="muted">not connected</Badge>}
            </div>
            {ok && l && <LimitBars windows={l.windows} />}
          </div>
        );
      })}
      <button className="text-xs text-accent hover:underline" onClick={() => navigate('/llm')}>
        Open LLM Hub →
      </button>
    </div>
  );
}

export default defineClientModule({
  id: 'llm',
  title: 'LLM Hub',
  icon: Sparkles,
  nav: { order: 30, shortcut: 'l' },
  page: HubPage,
  widgets: [{ id: 'llm.subscriptions', title: 'Subscriptions', component: SubscriptionsWidget, order: 3 }],
  extensions: [{ point: 'project.tab', id: 'ask', title: 'Ask', order: 6, component: AskTab }],
  commands: [
    { id: 'llm.hub', title: 'LLM Hub: subscriptions and usage', keywords: ['claude', 'codex', 'ai', 'limits'], run: ({ navigate }) => navigate('/llm') },
  ],
  async dynamicCommands() {
    const projects = await projectsApi.list({ includeArchived: false });
    return projects.flatMap((p) => [
      {
        id: `llm.ask.${p.id}`,
        title: `Ask about ${p.name}`,
        group: 'Ask',
        keywords: [p.name, 'ai', 'claude', 'codex', 'question'],
        run: ({ navigate }) => navigate(`/projects/${p.id}/ask`),
      },
      ...(p.isGit
        ? [
            {
              id: `llm.review.${p.id}`,
              title: `Review my changes: ${p.name}`,
              group: 'Ask',
              keywords: [p.name, 'ai', 'review', 'diff'],
              run: ({ navigate }: { navigate(path: string): void }) => navigate(`/projects/${p.id}/ask/working`),
            },
          ]
        : []),
    ]);
  },
});
