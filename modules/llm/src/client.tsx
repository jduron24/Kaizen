import { useState } from 'react';
import { Copy, RefreshCw, Sparkles, TriangleAlert } from 'lucide-react';
import { defineClientModule, errorMessage, useCrumbs, useKaizenEvents, useShell, type PageProps } from '@kaizen/module-sdk/client';
import { Badge, Button, Card, Input, Select, Spinner, useQuery } from '@kaizen/ui';
import { projectsApi } from '@kaizen/projects/client';
import { PROVIDERS, PROVIDER_INFO, type PlanLimits, type ProviderId, type ProviderStatus } from '@kaizen/llm/types';
import type { Task } from './server';
import { AskComposer, AskTab } from './ask';
import { ActiveChats, chatPath } from './activeChats';
import { ProviderIcon } from './icons';
import { LimitBars, LimitsAge, UsageMeters, useLimits } from './limits';
import { RunList, RunView, formatTokens, llmApi as api, providerName } from './run';

export { llmApi } from './run';

// ── Hub page ─────────────────────────────────────────────────────────────────

function ProviderCard({ p, limits }: { p: ProviderStatus; limits?: PlanLimits }) {
  const { toast } = useShell();
  const info = PROVIDER_INFO[p.id];
  const ok = p.installed && p.auth.loggedIn && !p.auth.usingApiKey;
  const command = !p.installed ? info.installHint : !p.auth.loggedIn || p.auth.usingApiKey ? info.loginCommand : null;
  return (
    <Card
      title={
        <span className="flex items-center gap-2">
          <ProviderIcon id={p.id} />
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
        {ok && limits && limits.windows.length > 0 ? (
          <div>
            <LimitBars windows={limits.windows} />
            <LimitsAge limits={limits} />
          </div>
        ) : ok ? (
          <p className="text-[11px] text-muted">{limits?.error ?? 'Checking plan usage…'}</p>
        ) : null}
      </div>
    </Card>
  );
}

const TASK_INFO: Record<Task, { title: string; hint: string }> = {
  ask: { title: 'Ask', hint: 'Questions, explanations, commit messages' },
  review: { title: 'Review', hint: 'Code, commit and PR reviews' },
  agent: { title: 'Agents', hint: 'Agents run from Kaizen' },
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
  const limits = useLimits();
  const runs = useQuery(() => api.runs({ limit: 30 }), []);
  useKaizenEvents((e) => {
    if (e.type === 'llm.run.started' || e.type === 'llm.run.finished') runs.reload();
  });
  useCrumbs(runId ? ['Answer'] : null, 1);

  async function refresh() {
    setRefreshing(true);
    try {
      await api.providers({ refresh: true });
      providers.reload();
      await api.refreshLimits({ force: true });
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
          ? providers.data.map((p) => <ProviderCard key={p.id} p={p} limits={limits?.[p.id]} />)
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
        <AskComposer context={null} onStarted={({ runId }) => navigate(`/llm/runs/${runId}`)} />
        <p className="mt-2 text-xs text-muted">One-off questions that don't see any project. Use a project's Ask tab for chats that remember and can read its code.</p>
      </section>

      <section>
        <h2 className="mb-2 text-sm font-medium text-fg">Recent runs</h2>
        {runs.data ? (
          <RunList
            runs={runs.data}
            onOpen={(id) => {
              const r = runs.data!.find((x) => x.id === id);
              navigate(r?.projectId ? `/projects/${r.projectId}/ask/${r.chatId ? `chat/${r.chatId}` : `run/${id}`}` : `/llm/runs/${id}`);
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
  const limits = useLimits();
  if (!providers.data) return <Spinner />;
  return (
    <div className="space-y-3">
      {providers.data.map((p) => {
        const ok = p.installed && p.auth.loggedIn && !p.auth.usingApiKey;
        const l = limits?.[p.id];
        return (
          <div key={p.id}>
            <div className="mb-1 flex items-center justify-between text-[13px]">
              <span className="flex items-center gap-2 text-fg">
                <ProviderIcon id={p.id} className="h-3.5 w-3.5" />
                {providerName(p.id)}
              </span>
              {ok ? <Badge tone="green">{p.auth.plan ?? 'connected'}</Badge> : <Badge tone="muted">not connected</Badge>}
            </div>
            {ok && l && l.windows.length > 0 && <LimitBars windows={l.windows} />}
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
  extensions: [
    { point: 'project.tab', id: 'ask', title: 'Ask', order: 6, component: AskTab },
    { point: 'nav.list', id: 'llm.chats', title: 'Active chats', component: ActiveChats },
    { point: 'nav.footer', id: 'llm.usage', title: 'Plan usage', component: UsageMeters },
  ],
  commands: [
    { id: 'llm.hub', title: 'LLM Hub: subscriptions and usage', keywords: ['claude', 'codex', 'ai', 'limits'], run: ({ navigate }) => navigate('/llm') },
  ],
  async dynamicCommands() {
    const [projects, chats] = await Promise.all([projectsApi.list({ includeArchived: false, includeWorktrees: true }), api.recentChats()]);
    const open = chats.map((c) => ({
      id: `llm.chat.${c.id}`,
      title: `Chat: ${c.projectName} · ${c.title}`,
      group: 'Ask',
      keywords: ['recent', 'conversation'],
      run: ({ navigate }: { navigate(path: string): void }) => navigate(chatPath(c)),
    }));
    const about = projects.flatMap((p) => [
      {
        id: `llm.ask.${p.id}`,
        title: `Ask about ${p.name}`,
        group: 'Ask',
        keywords: [p.name, 'ai', 'claude', 'codex', 'question'],
        run: ({ navigate }: { navigate(path: string): void }) => navigate(`/projects/${p.id}/ask`),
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
    return [...open, ...about];
  },
});
