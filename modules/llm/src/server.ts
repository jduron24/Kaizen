import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { defineServerModule } from '@kaizen/module-sdk';
import {
  PROVIDERS,
  SessionNotFoundError,
  UsageUnsupportedError,
  providerStatus,
  readLimits,
  runPrompt,
  type LimitWindow,
  type PlanLimits,
  type ProviderId,
  type ProviderStatus,
  type Usage,
} from '@kaizen/llm';
import {
  countChanges,
  formatDiff,
  lockRepo,
  repoRoot,
  snapshotDiff,
  startSnapshot,
  takeTree,
  undoChanges,
  type CommitDetail,
  type FileDiff,
  type PullRequestDetail,
  type Snapshot,
  type UndoResult,
  type WorkingTreeStatus,
} from '@kaizen/git';

/** What a model profile is used for. */
export type Task = 'ask' | 'review' | 'agent';
export const TASKS: Task[] = ['ask', 'review', 'agent'];

export interface Profile {
  provider: ProviderId | null;
  model: string;
}

/** Extra material for a question, resolved on the server so big diffs never cross IPC twice. */
export type AskContext =
  | { type: 'commit'; hash: string }
  | { type: 'pr'; number: number }
  | {
      type: 'working';
      path?: string;
      kind?: 'staged' | 'unstaged' | 'untracked';
    };

export type RunStatus = 'running' | 'done' | 'error' | 'cancelled';

/** One conversation about a project. Its messages are runs; it never sees other chats. */
export interface ChatSummary {
  id: string;
  projectId: string;
  title: string;
  /** Who answers, unless a message picks someone else. Agents use their own engine and don't change this. */
  provider: ProviderId;
  messages: number;
  running: boolean;
  updatedAt: string;
}

/** A chat to jump back to. */
export interface RecentChat {
  id: string;
  title: string;
  projectId: string;
  projectName: string;
  running: boolean;
}

/** A chat you're working in, with a number that stays the same while it's on the bar. */
export interface ActiveChat extends RecentChat {
  /** 1–5. */
  slot: number;
}

export interface ChatDetail extends ChatSummary {
  /** Oldest first. */
  runIds: string[];
  /** An agent changed files in this chat and it hasn't been undone. */
  hasEdits: boolean;
}

export interface RunSummary {
  id: string;
  /** The chat this is a message of; null for standalone agent runs and one-off questions. */
  chatId: string | null;
  /** Name of the agent that answered; null for plain Claude or Codex. */
  agent: string | null;
  task: Task;
  provider: ProviderId;
  model: string | null;
  projectId: string | null;
  title: string;
  status: RunStatus;
  inputTokens: number;
  outputTokens: number;
  durationMs: number | null;
  createdAt: string;
  /** The run was allowed to edit the project's files. */
  write: boolean;
  /** Files that changed during the run; null if unknown (still running, or Kaizen was closed mid-run). */
  filesChanged: number | null;
  undoneAt: string | null;
}

/** What changed in the project while a run was editing it. */
export interface RunChanges {
  files: FileDiff[];
  /** Kaizen was closed mid-run, so this is everything since the run started, your own edits included. */
  sinceStart: boolean;
}

export interface RunDetail extends RunSummary {
  prompt: string;
  contextLabel: string | null;
  result: string;
  error: string | null;
  tools: { name: string; detail: string }[];
  costUsd: number | null;
}

interface ChatRow {
  id: string;
  project_id: string;
  title: string;
  provider: ProviderId;
  updated_at: string;
}

/** A chat's session in one CLI. No row: that CLI needs the whole transcript next time. */
interface SessionRow {
  session_id: string;
  /** Codex only: the session's running token totals, to work out what one message used. */
  usage: string | null;
  /** rowid of the last message it has seen; later ones (answered by the other CLI) are sent along. */
  seen: number;
}

interface Row {
  id: string;
  chat_id: string | null;
  agent: string | null;
  task: Task;
  provider: ProviderId;
  model: string | null;
  project_id: string | null;
  title: string;
  prompt: string;
  context_label: string | null;
  status: RunStatus;
  result: string;
  error: string | null;
  tools: string;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  cost_usd: number | null;
  duration_ms: number | null;
  created_at: string;
  write_root: string | null;
  before_tree: string | null;
  after_tree: string | null;
  files_changed: number | null;
  undone_at: string | null;
}

const toSummary = (r: Row): RunSummary => ({
  id: r.id,
  chatId: r.chat_id,
  agent: r.agent,
  task: r.task,
  provider: r.provider,
  model: r.model,
  projectId: r.project_id,
  title: r.title,
  status: r.status,
  inputTokens: r.input_tokens,
  outputTokens: r.output_tokens,
  durationMs: r.duration_ms,
  createdAt: r.created_at,
  write: r.write_root !== null,
  filesChanged: r.files_changed,
  undoneAt: r.undone_at,
});

const SYSTEM = [
  'You are a senior software engineer helping the user inside Kaizen, a workbench where they review code, plan and learn.',
  'They write code elsewhere; your job is to explain, review and teach, not to edit.',
  'Answer concisely and concretely in Markdown. Point to specific files, functions and lines.',
  'When reviewing, lead with real risks (bugs, security, data loss), then design, then nits.',
  'You may read files in the project when that helps; you cannot change anything.',
].join(' ');

const SYSTEM_WRITE = [
  "You are a senior software engineer working on the user's project inside Kaizen. The user reviews your changes and decides what to commit.",
  'Edit the files directly to do what is asked, and nothing more. Match the style of the code around you.',
  "The project may contain the user's own uncommitted work: build on it, and never revert or tidy up changes you didn't make.",
  'Never commit, stage, stash, switch branches or change git settings.',
  'Finish with a short Markdown summary: what you changed and why, and what the user should check. Say plainly if you could not run or test something.',
].join(' ');

const MAX_CONCURRENT = 3;
const WRITE_TIMEOUT_MS = 30 * 60_000;
const KEEP_SNAPSHOTS_DAYS = 14;
/** How many chats the left bar holds, one per ⌘ number. */
const ACTIVE_CHATS = 5;
/** How long a chat stays there after your last message. */
const ACTIVE_MS = 30 * 60_000;
/** How many opened chats to remember for ⌘E and ⌘K. */
const RECENT_CHATS = 10;

/** How much of a chat is resent when its CLI session can't be resumed. */
const TRANSCRIPT_CHARS = 80_000;
const TRANSCRIPT_ANSWER_CHARS = 20_000;
const NO_USAGE: Usage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };

/** `binaries` is a test hook: run fake CLIs instead of the installed ones. */
export function createLlmModule({ binaries = {} }: { binaries?: Partial<Record<ProviderId, string>> } = {}) {
  return defineServerModule({
    id: 'llm',
    name: 'LLM Hub',
    description: 'Your Claude and ChatGPT subscriptions, through their official CLIs.',
    migrations: [
      {
        id: '001-runs',
        up: `
        CREATE TABLE llm_runs (
          id            TEXT PRIMARY KEY,
          task          TEXT NOT NULL,
          provider      TEXT NOT NULL,
          model         TEXT,
          project_id    TEXT,
          title         TEXT NOT NULL,
          prompt        TEXT NOT NULL,
          context_label TEXT,
          status        TEXT NOT NULL,
          result        TEXT NOT NULL DEFAULT '',
          error         TEXT,
          tools         TEXT NOT NULL DEFAULT '[]',
          input_tokens  INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cached_tokens INTEGER NOT NULL DEFAULT 0,
          cost_usd      REAL,
          duration_ms   INTEGER,
          created_at    TEXT NOT NULL,
          finished_at   TEXT
        );
        CREATE INDEX llm_runs_created ON llm_runs (created_at);
        CREATE INDEX llm_runs_project ON llm_runs (project_id, created_at);
      `,
      },
      {
        id: '002-write-runs',
        up: `
        ALTER TABLE llm_runs ADD COLUMN write_root TEXT;
        ALTER TABLE llm_runs ADD COLUMN before_tree TEXT;
        ALTER TABLE llm_runs ADD COLUMN after_tree TEXT;
        ALTER TABLE llm_runs ADD COLUMN files_changed INTEGER;
        ALTER TABLE llm_runs ADD COLUMN undone_at TEXT;
      `,
      },
      {
        // Questions asked before chats existed keep chat_id NULL: they stay one-off runs.
        id: '003-chats',
        up: `
        CREATE TABLE llm_chats (
          id            TEXT PRIMARY KEY,
          project_id    TEXT NOT NULL,
          title         TEXT NOT NULL,
          provider      TEXT NOT NULL,
          session_id    TEXT,
          session_usage TEXT,
          updated_at    TEXT NOT NULL
        );
        CREATE INDEX llm_chats_project ON llm_chats (project_id, updated_at);
        ALTER TABLE llm_runs ADD COLUMN chat_id TEXT;
        CREATE INDEX llm_runs_chat ON llm_runs (chat_id);
      `,
      },
      {
        id: '004-chat-agents',
        up: `
        ALTER TABLE llm_runs ADD COLUMN agent TEXT;
        CREATE TABLE llm_chat_sessions (
          chat_id    TEXT NOT NULL,
          provider   TEXT NOT NULL,
          session_id TEXT NOT NULL,
          usage      TEXT,
          seen       INTEGER NOT NULL,
          PRIMARY KEY (chat_id, provider)
        );
        INSERT INTO llm_chat_sessions (chat_id, provider, session_id, usage, seen)
          SELECT c.id, c.provider, c.session_id, c.session_usage, (SELECT MAX(r.rowid) FROM llm_runs r WHERE r.chat_id = c.id)
          FROM llm_chats c WHERE c.session_id IS NOT NULL AND EXISTS (SELECT 1 FROM llm_runs r WHERE r.chat_id = c.id);
        ALTER TABLE llm_chats DROP COLUMN session_id;
        ALTER TABLE llm_chats DROP COLUMN session_usage;
      `,
      },
      {
        id: '005-chat-notes',
        up: `ALTER TABLE llm_chats ADD COLUMN notes TEXT NOT NULL DEFAULT '';`,
      },
    ],
    async setup(ctx) {
      const { db } = ctx;
      const scratch = join(ctx.dataDir, 'llm-scratch');
      await mkdir(scratch, { recursive: true });
      // Runs can't survive a restart; close out any left over from the last session.
      db.prepare(`UPDATE llm_runs SET status = 'error', error = 'Interrupted (Kaizen was closed during this run)' WHERE status = 'running'`).run();

      const running = new Map<string, AbortController>();
      /** Runs that haven't finished saving yet. */
      const pending = new Set<Promise<void>>();

      const snapshots = join(ctx.dataDir, 'run-snapshots');
      const snapshotOf = (r: Pick<Row, 'id' | 'write_root'>): Snapshot => ({ root: r.write_root!, dir: join(snapshots, r.id) });
      const dropSnapshot = (id: string) => rm(join(snapshots, id), { recursive: true, force: true }).catch(() => {});
      await mkdir(snapshots, { recursive: true });
      const cutoff = new Date(Date.now() - KEEP_SNAPSHOTS_DAYS * 86_400_000).toISOString();
      for (const id of await readdir(snapshots)) {
        const row = db.prepare('SELECT created_at FROM llm_runs WHERE id = ?').get(id) as { created_at: string } | undefined;
        if (!row || row.created_at < cutoff) await dropSnapshot(id);
      }

      async function assertSnapshot(s: Snapshot) {
        if (!(await readdir(s.dir).catch(() => null))) throw new Error(`The saved copy for this run is gone (kept for ${KEEP_SNAPSHOTS_DAYS} days).`);
      }

      function findRun(id: string): Row {
        const r = db.prepare('SELECT * FROM llm_runs WHERE id = ?').get(id) as Row | undefined;
        if (!r) throw new Error('Run not found');
        return r;
      }

      function findChat(id: string): ChatRow {
        const c = db.prepare('SELECT * FROM llm_chats WHERE id = ?').get(id) as ChatRow | undefined;
        if (!c) throw new Error('Chat not found');
        return c;
      }

      const chatRunning = (id: string) => Boolean(db.prepare(`SELECT 1 FROM llm_runs WHERE chat_id = ? AND status = 'running'`).get(id));

      function chatSummary(c: ChatRow): ChatSummary {
        const { n } = db.prepare('SELECT COUNT(*) AS n FROM llm_runs WHERE chat_id = ?').get(c.id) as { n: number };
        return { id: c.id, projectId: c.project_id, title: c.title, provider: c.provider, messages: n, running: chatRunning(c.id), updatedAt: c.updated_at };
      }

      const chatsChanged = () => ctx.events.broadcast('llm.chats', {});

      async function withProject(c: ChatRow): Promise<RecentChat | null> {
        const project = (await ctx.invoke('projects', 'resolve', { id: c.project_id }).catch(() => null)) as { name: string } | null;
        return project && { id: c.id, title: c.title, projectId: c.project_id, projectName: project.name, running: chatRunning(c.id) }; // null: removed from Kaizen
      }

      function cleanChatTitle(title: unknown): string {
        const t = String(title ?? '').replace(/\s+/g, ' ').trim().slice(0, 100);
        if (!t) throw new Error('Give the chat a name');
        return t;
      }

      /** The chat's messages after `since` as text, newest kept if it's too long. Empty if there are none. */
      function transcript(chatId: string, since = 0): string {
        const rows = db.prepare('SELECT * FROM llm_runs WHERE chat_id = ? AND rowid > ? ORDER BY rowid DESC').all(chatId, since) as unknown as Row[];
        const parts: string[] = [];
        let size = 0;
        for (const r of rows) {
          const answer = r.result.length > TRANSCRIPT_ANSWER_CHARS ? `${r.result.slice(0, TRANSCRIPT_ANSWER_CHARS)}\n[answer shortened]` : r.result;
          const part = [
            `User: ${r.prompt}`,
            r.context_label ? `[Attached then, not repeated here: ${r.context_label}]` : '',
            `${r.agent ? `Agent "${r.agent}"` : 'Assistant'}: ${answer || '[no answer]'}${answer && r.status !== 'done' ? '\n[answer was cut off]' : ''}`,
            r.files_changed ? `[This changed ${r.files_changed} file(s) in the project${r.undone_at ? '; the user undid those changes' : ''}]` : '',
          ]
            .filter(Boolean)
            .join('\n\n');
          if (parts.length && size + part.length > TRANSCRIPT_CHARS) break;
          parts.unshift(part);
          size += part.length;
        }
        if (!parts.length) return '';
        const omitted = rows.length - parts.length;
        return [
          since ? '<messages_since_your_last_one>' : '<conversation_so_far>',
          ...(omitted ? [`[${omitted} earlier messages left out]`] : []),
          ...parts,
          since ? '</messages_since_your_last_one>' : '</conversation_so_far>',
          "Continue this conversation. The user's new message:",
        ].join('\n\n');
      }

      /** Record what a run changed. Never throws: the answer still gets saved if this fails. */
      async function recordChanges(id: string, s: Snapshot, before: string): Promise<number | null> {
        try {
          const after = await takeTree(s);
          const n = await countChanges(s, before, after);
          db.prepare('UPDATE llm_runs SET after_tree = ?, files_changed = ? WHERE id = ?').run(after, n, id);
          if (n === 0) await dropSnapshot(id);
          return n;
        } catch (err) {
          ctx.log.error('Could not record what a run changed', err);
          return null;
        }
      }

      /** Text and tool calls of runs still in progress, so a reopened view can catch up. */
      const live = new Map<string, { text: string; tools: { name: string; detail: string }[] }>();
      let statusCache: { at: number; list: ProviderStatus[] } | null = null;

      async function providers(refresh = false): Promise<ProviderStatus[]> {
        if (!refresh && statusCache && Date.now() - statusCache.at < 60_000) return statusCache.list;
        const list = await Promise.all(PROVIDERS.map((p) => providerStatus(p, binaries[p])));
        statusCache = { at: Date.now(), list };
        return list;
      }

      function profile(task: Task): Profile {
        return ctx.settings.get<Profile>(`profile.${task}`, {
          provider: null,
          model: 'default',
        });
      }

      /** True when a provider's last-seen plan limit is nearly used up. */
      function nearLimit(p: ProviderId): boolean {
        const l = ctx.settings.get<{ windows: LimitWindow[] } | null>(`limits.${p}`, null);
        const now = Date.now();
        return Boolean(
          l?.windows.some((w) => (w.utilization >= 0.95 || w.status === 'rejected') && (!w.resetsAt || new Date(w.resetsAt).getTime() > now)),
        );
      }

      async function resolveProvider(task: Task, override?: ProviderId, fallback = false): Promise<{ provider: ProviderId; fellBack: boolean }> {
        const wanted = override ?? profile(task).provider;
        const list = await providers();
        const usable = (p: ProviderStatus) => p.installed && p.auth.loggedIn && !p.auth.usingApiKey;
        if (wanted && fallback) {
          const s = list.find((p) => p.id === wanted);
          if (s && usable(s) && !nearLimit(wanted)) return { provider: wanted, fellBack: false };
          const other = list.find((p) => p.id !== wanted && usable(p) && !nearLimit(p.id));
          if (other) return { provider: other.id, fellBack: true };
          if (s && usable(s)) return { provider: wanted, fellBack: false }; // near its limit, but nothing better
        }
        if (wanted) {
          const s = list.find((p) => p.id === wanted);
          if (!s?.installed) throw new Error(`${wanted} is not installed`);
          if (!s.auth.loggedIn) throw new Error(`${wanted} is not logged in. ${s.auth.detail ?? ''}`.trim());
          return { provider: wanted, fellBack: false };
        }
        const first = list.find((p) => usable(p) && !nearLimit(p.id)) ?? list.find(usable);
        if (!first) throw new Error('No subscription is connected. Open the LLM Hub to connect Claude Code or Codex.');
        return { provider: first.id, fellBack: false };
      }

      async function project(projectId: string) {
        return (await ctx.invoke('projects', 'resolve', { id: projectId })) as {
          id: string;
          name: string;
          path: string;
        };
      }

      async function resolveContext(projectId: string, c: AskContext): Promise<{ label: string; text: string }> {
        if (c.type === 'commit') {
          const d = (await ctx.invoke('changes', 'commit', {
            projectId,
            hash: c.hash,
          })) as CommitDetail;
          const { text } = formatDiff(d.files);
          return {
            label: `Commit ${d.hash.slice(0, 7)}: ${d.subject}`,
            text: `Commit ${d.hash}\nAuthor: ${d.author} <${d.email}>\nDate: ${d.date}\n\n${d.subject}\n\n${d.body}\n\n${text}`,
          };
        }
        if (c.type === 'pr') {
          const pr = (await ctx.invoke('changes', 'pullRequest', {
            projectId,
            number: c.number,
          })) as PullRequestDetail;
          const { text } = formatDiff(pr.files);
          return {
            label: `PR #${pr.number}: ${pr.title}`,
            text: `Pull request #${pr.number}: ${pr.title}\nAuthor: ${pr.author}\n${pr.headRefName} → ${pr.baseRefName}\n\n${pr.body}\n\n${text}`,
          };
        }
        if (c.path) {
          const f = (await ctx.invoke('changes', 'fileDiff', {
            projectId,
            path: c.path,
            kind: c.kind ?? 'unstaged',
          })) as FileDiff | null;
          return {
            label: `${c.kind ?? 'unstaged'} changes in ${c.path}`,
            text: f ? formatDiff([f]).text : '(no changes)',
          };
        }
        const st = (await ctx.invoke('changes', 'status', {
          projectId,
        })) as WorkingTreeStatus;
        const files: FileDiff[] = [];
        for (const e of st.entries.slice(0, 60)) {
          const kind = e.untracked ? 'untracked' : e.staged && !e.unstaged ? 'staged' : 'unstaged';
          const f = (await ctx.invoke('changes', 'fileDiff', { projectId, path: e.path, kind }).catch(() => null)) as FileDiff | null;
          if (f) files.push(f);
        }
        return {
          label: `Uncommitted changes (${st.entries.length} files)`,
          text: `Branch: ${st.branch ?? 'detached'}\n${st.entries.length > 60 ? `(first 60 of ${st.entries.length} files)\n` : ''}\n${formatDiff(files).text}`,
        };
      }

      type StoredLimits = { windows: LimitWindow[]; at: string };
      const disposing = new AbortController();
      const limitChecks = new Map<ProviderId, { at: number; error: string | null; connected: boolean }>();
      const checking = new Map<ProviderId, Promise<void>>();
      const unsupported = new Set<ProviderId>();

      function planLimits(p: ProviderId): PlanLimits {
        const stored = ctx.settings.get<StoredLimits | null>(`limits.${p}`, null);
        const check = limitChecks.get(p);
        return { windows: stored?.windows ?? [], at: stored?.at ?? null, error: check?.error ?? null, connected: check?.connected ?? null };
      }

      const announceLimits = (provider: ProviderId) => ctx.events.broadcast('llm.limits', { provider, ...planLimits(provider) });

      function saveLimits(provider: ProviderId, windows: LimitWindow[]) {
        ctx.settings.set(`limits.${provider}`, { windows, at: new Date().toISOString() } satisfies StoredLimits);
        limitChecks.set(provider, { at: Date.now(), error: null, connected: true });
        announceLimits(provider);
      }

      /** Ask the CLI for current plan usage. Free, but at most once a minute unless forced. Never throws. */
      function checkLimits(provider: ProviderId, force = false): Promise<void> {
        const pending = checking.get(provider);
        if (pending) return pending;
        const last = limitChecks.get(provider);
        if (!force && last && Date.now() - last.at < 60_000) return Promise.resolve();
        const work = (async () => {
          let connected = true;
          try {
            const s = (await providers()).find((p) => p.id === provider);
            connected = Boolean(s?.installed && s.auth.loggedIn && !s.auth.usingApiKey);
            if (!connected) throw new Error('Not connected');
            if (unsupported.has(provider)) throw new Error("This version can't report usage");
            const windows = await readLimits(provider, { cwd: scratch, binary: binaries[provider], signal: disposing.signal });
            if (!disposing.signal.aborted) saveLimits(provider, windows);
          } catch (err) {
            if (disposing.signal.aborted) return;
            if (err instanceof UsageUnsupportedError) unsupported.add(provider);
            limitChecks.set(provider, { at: Date.now(), error: (err as Error).message, connected });
            announceLimits(provider);
          }
        })().finally(() => checking.delete(provider));
        checking.set(provider, work);
        return work;
      }

      const allLimits = () => Object.fromEntries(PROVIDERS.map((p) => [p, planLimits(p)])) as Record<ProviderId, PlanLimits>;

      ctx.onDispose(async () => {
        disposing.abort();
        for (const ac of running.values()) ac.abort();
        await Promise.allSettled(pending); // let stopped runs record what they changed
      });

      return {
        providers: ({ refresh = false }: { refresh?: boolean } = {}) => providers(refresh),

        /** Last known plan usage. */
        limits: () => allLimits(),

        /** Read plan usage from the CLIs now. */
        async refreshLimits({ force = false }: { force?: boolean } = {}): Promise<Record<ProviderId, PlanLimits>> {
          await Promise.all(PROVIDERS.map((p) => checkLimits(p, force)));
          return allLimits();
        },

        profiles(): Record<Task, Profile> {
          return Object.fromEntries(TASKS.map((t) => [t, profile(t)])) as Record<Task, Profile>;
        },

        setProfile({ task, provider, model }: { task: Task; provider: ProviderId | null; model: string }): Profile {
          if (!TASKS.includes(task)) throw new Error('Invalid task');
          if (provider !== null && !PROVIDERS.includes(provider)) throw new Error('Invalid provider');
          const m = String(model || 'default').trim();
          if (!/^[A-Za-z0-9][A-Za-z0-9._:\-[\]]{0,79}$/.test(m)) throw new Error('Invalid model name');
          const p = { provider, model: m };
          ctx.settings.set(`profile.${task}`, p);
          return p;
        },

        /**
         * Ask a question (optionally about a project, commit, PR or working tree). Returns at once;
         * the answer streams as `llm.run.delta` events and ends with `llm.run.finished`.
         * With `chatId` or `newChat` it is a message in a chat and sees that chat's earlier messages; otherwise it's a one-off.
         */
        async ask({
          task = 'ask',
          projectId,
          prompt,
          context,
          provider: providerOverride,
          model: modelOverride,
          models,
          fallback = false,
          instructions,
          label,
          write = false,
          chatId,
          newChat,
        }: {
          task?: Task;
          /** Continue this chat. */
          chatId?: string;
          /** Start a chat with this message. Named after the question unless you give a title. */
          newChat?: { title?: string };
          projectId?: string;
          prompt: string;
          context?: AskContext;
          provider?: ProviderId;
          model?: string;
          /** Model per provider; wins over `model` (useful with `fallback`). */
          models?: Partial<Record<ProviderId, string>>;
          /** Use the other subscription if this one isn't connected or is near its plan limit. */
          fallback?: boolean;
          /** Extra system instructions (e.g. an agent's). */
          instructions?: string;
          /** Shown before the title, e.g. the agent's name. */
          label?: string;
          /** Let an agent edit files in the project folder. The project is snapshotted first. */
          write?: boolean;
        }): Promise<{ runId: string; chatId: string | null; provider: ProviderId; fellBack: boolean }> {
          if (instructions !== undefined && (typeof instructions !== 'string' || instructions.length > 40_000)) throw new Error('Instructions are too long');
          if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('Ask something first');
          if (prompt.length > 20_000) throw new Error('Question is too long');
          if (running.size >= MAX_CONCURRENT) throw new Error(`Only ${MAX_CONCURRENT} runs at a time. Wait for one to finish.`);
          if (context && !projectId) throw new Error('Context needs a project');
          if (write && (task !== 'agent' || !projectId)) throw new Error('Only agents can edit files, and only in a project');
          const inChat = Boolean(chatId || newChat);
          if (inChat && !projectId) throw new Error('Chats need a project');
          const existing = chatId ? findChat(chatId) : null;
          if (existing && existing.project_id !== projectId) throw new Error('That chat belongs to another project');
          const stillAnswering = 'This chat is still answering. Wait for it to finish, or stop it.';
          if (existing && chatRunning(existing.id)) throw new Error(stillAnswering);

          const { provider, fellBack } = await resolveProvider(task, providerOverride ?? existing?.provider, fallback);
          // The profile's model belongs to the profile's provider; a chat may be with the other one.
          const prof = profile(task);
          const model = models?.[provider] || modelOverride || (prof.provider && prof.provider !== provider ? 'default' : prof.model);
          const proj = projectId ? await project(projectId) : null;
          const ctxBlock = proj && context ? await resolveContext(proj.id, context) : null;

          const id = randomUUID();
          let snap: { snapshot: Snapshot; tree: string } | null = null;
          let unlock = () => {};
          if (proj && write) {
            const root = await repoRoot(proj.path);
            if (!root) throw new Error(`${proj.name} isn't a git repository. Agents can only edit files in one, so their changes can be reviewed and undone.`);
            unlock = lockRepo(root);
            try {
              snap = await startSnapshot(root, join(snapshots, id));
              if (disposing.signal.aborted) throw new Error('Kaizen is closing');
            } catch (err) {
              unlock();
              await dropSnapshot(id);
              throw new Error(`Couldn't save a snapshot of the project, so nothing was started. ${(err as Error).message}`);
            }
          }
          const title = ((label ? `${label}: ` : '') + (ctxBlock ? `${prompt.trim().split('\n')[0]!.slice(0, 60)} · ${ctxBlock.label}` : prompt.trim().split('\n')[0]!)).slice(
            0,
            140,
          );
          const question = [
            proj ? `Project: ${proj.name} (you are in its root folder).` : '',
            ctxBlock ? `<context label="${ctxBlock.label.replace(/"/g, "'")}">\n${ctxBlock.text}\n</context>` : '',
            prompt.trim(),
          ]
            .filter(Boolean)
            .join('\n\n');

          // No awaits from here until the run is saved, so two messages can't both start in one chat.
          const now = new Date().toISOString();
          let chat: string | null = null;
          let history = '';
          let missed = '';
          let resume: string | null = null;
          let usageBefore = NO_USAGE;
          if (existing) {
            // The chat may have changed while we waited.
            const gone = !db.prepare('SELECT 1 FROM llm_chats WHERE id = ?').get(existing.id);
            if (gone || chatRunning(existing.id)) {
              unlock();
              if (snap) await dropSnapshot(id);
              throw new Error(gone ? 'Chat not found' : stillAnswering);
            }
            chat = existing.id;
            history = transcript(chat);
            const s = db.prepare('SELECT session_id, usage, seen FROM llm_chat_sessions WHERE chat_id = ? AND provider = ?').get(chat, provider) as SessionRow | undefined;
            if (s) {
              resume = s.session_id;
              missed = transcript(chat, s.seen);
              if (s.usage) usageBefore = JSON.parse(s.usage) as Usage;
            }
            // The session is only trusted again once this message succeeds: a stopped or failed one may be half-saved.
            db.prepare('DELETE FROM llm_chat_sessions WHERE chat_id = ? AND provider = ?').run(chat, provider);
            db.prepare('UPDATE llm_chats SET provider = ?, updated_at = ? WHERE id = ?').run(task === 'agent' ? existing.provider : provider, now, chat);
          } else if (newChat) {
            chat = randomUUID();
            db.prepare('INSERT INTO llm_chats (id, project_id, title, provider, updated_at) VALUES (?, ?, ?, ?, ?)').run(
              chat,
              projectId!,
              cleanChatTitle(newChat.title?.trim() || title),
              provider,
              now,
            );
          }

          db.prepare(
            `INSERT INTO llm_runs (id, task, provider, model, project_id, title, prompt, context_label, status, created_at, write_root, before_tree, chat_id, agent)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)`,
          ).run(
            id,
            task,
            provider,
            model === 'default' ? null : model,
            proj?.id ?? null,
            title,
            prompt.trim(),
            ctxBlock?.label ?? null,
            now,
            snap?.snapshot.root ?? null,
            snap?.tree ?? null,
            chat,
            task === 'agent' ? (label ?? null) : null,
          );
          ctx.events.emit('llm.run.started', {
            runId: id,
            title,
            provider,
            projectId: proj?.id ?? null,
            chatId: chat,
          });

          const ac = new AbortController();
          running.set(id, ac);
          const buf = { text: '', tools: [] as { name: string; detail: string }[] };
          live.set(id, buf);

          let filesChanged: number | null = null;
          const system = write ? SYSTEM_WRITE : SYSTEM;
          let session: string | null = null;
          const start = (resumeId: string | null) => {
            const earlier = resumeId ? missed : history;
            return runPrompt(
              provider,
              {
                prompt: earlier ? `${earlier}\n\n${question}` : question,
                session: chat ? { resume: resumeId } : undefined,
                system: instructions?.trim() ? `${system}\n\n# Your role\n\n${instructions.trim()}` : system,
                model,
                cwd: proj?.path ?? scratch,
                tools: write ? 'write' : proj ? 'read' : 'none',
                timeoutMs: write ? WRITE_TIMEOUT_MS : undefined,
                signal: ac.signal,
                binary: binaries[provider],
              },
              (e) => {
                if (e.type === 'text') {
                  // `offset` lets a viewer that joined late (or got a delta twice) stitch the text exactly.
                  ctx.events.broadcast('llm.run.delta', { runId: id, offset: buf.text.length, text: e.text });
                  buf.text += e.text;
                } else if (e.type === 'tool') {
                  buf.tools.push({ name: e.name, detail: e.detail });
                  ctx.events.broadcast('llm.run.tool', {
                    runId: id,
                    name: e.name,
                    detail: e.detail,
                  });
                } else if (e.type === 'limits') {
                  saveLimits(provider, e.windows);
                } else if (e.type === 'session') {
                  session = e.id;
                }
              },
            );
          };
          const work = start(resume)
            .catch((err: Error) => {
              if (!(err instanceof SessionNotFoundError) || ac.signal.aborted) throw err;
              usageBefore = NO_USAGE;
              return start(null); // the CLI cleaned its session up: carry on from Kaizen's own copy
            })
            .finally(async () => {
              if (snap) filesChanged = await recordChanges(id, snap.snapshot, snap.tree);
              unlock();
            })
            .then((done) => {
              // Codex reports totals for the whole session, Claude Code for this message only.
              const total = done.usage;
              const used = (k: keyof Usage) => (provider === 'codex' ? Math.max(0, total[k] - usageBefore[k]) : total[k]);
              if (chat && session)
                db.prepare(
                  `INSERT OR REPLACE INTO llm_chat_sessions (chat_id, provider, session_id, usage, seen) VALUES (?, ?, ?, ?, (SELECT rowid FROM llm_runs WHERE id = ?))`,
                ).run(chat, provider, session, provider === 'codex' ? JSON.stringify(total) : null, id);
              db.prepare(
                `UPDATE llm_runs SET status = 'done', result = ?, tools = ?, model = COALESCE(?, model), input_tokens = ?, output_tokens = ?,
               cached_tokens = ?, cost_usd = ?, duration_ms = ?, finished_at = ? WHERE id = ?`,
              ).run(
                buf.text || done.result,
                JSON.stringify(buf.tools),
                done.model,
                used('inputTokens'),
                used('outputTokens'),
                used('cachedTokens'),
                done.costUsd,
                done.durationMs,
                new Date().toISOString(),
                id,
              );
              ctx.events.emit('llm.run.finished', {
                runId: id,
                status: 'done',
                title,
                filesChanged,
                projectId: proj?.id ?? null,
                chatId: chat,
              });
            })
            .catch((err: Error) => {
              const status: RunStatus = err.message === 'Cancelled' ? 'cancelled' : 'error';
              db.prepare(`UPDATE llm_runs SET status = ?, result = ?, tools = ?, error = ?, finished_at = ? WHERE id = ?`).run(
                status,
                buf.text,
                JSON.stringify(buf.tools),
                err.message,
                new Date().toISOString(),
                id,
              );
              ctx.events.emit('llm.run.finished', {
                runId: id,
                status,
                title,
                filesChanged,
                error: err.message,
                projectId: proj?.id ?? null,
                chatId: chat,
              });
            })
            .finally(() => {
              running.delete(id);
              // Claude reports usage during the run; Codex has to be asked afterwards.
              if (provider === 'codex' && !disposing.signal.aborted) void checkLimits(provider, true);
              live.delete(id);
              pending.delete(work);
            });
          pending.add(work);

          return { runId: id, chatId: chat, provider, fellBack };
        },

        cancel({ runId }: { runId: string }): boolean {
          const ac = running.get(runId);
          ac?.abort();
          return Boolean(ac);
        },

        /** A project's chats, most recently used first. */
        chats({ projectId }: { projectId: string }): ChatSummary[] {
          return (db.prepare('SELECT * FROM llm_chats WHERE project_id = ? ORDER BY updated_at DESC').all(projectId) as unknown as ChatRow[]).map(chatSummary);
        },

        chat({ id }: { id: string }): ChatDetail {
          const c = findChat(id);
          const runs = db.prepare('SELECT id FROM llm_runs WHERE chat_id = ? ORDER BY rowid').all(id) as { id: string }[];
          const hasEdits = Boolean(db.prepare('SELECT 1 FROM llm_runs WHERE chat_id = ? AND files_changed > 0 AND undone_at IS NULL').get(id));
          return { ...chatSummary(c), runIds: runs.map((r) => r.id), hasEdits };
        },

        renameChat({ id, title }: { id: string; title: string }): ChatSummary {
          findChat(id);
          db.prepare('UPDATE llm_chats SET title = ? WHERE id = ?').run(cleanChatTitle(title), id);
          chatsChanged();
          return chatSummary(findChat(id));
        },

        /** The chats on the left bar, by number: ones you messaged in the last 30 minutes, or that are still answering. */
        async activeChats(): Promise<ActiveChat[]> {
          // `updated_at` is when you last sent a message.
          const rows = db
            .prepare(
              `SELECT c.*, EXISTS (SELECT 1 FROM llm_runs r WHERE r.chat_id = c.id AND r.status = 'running') AS busy
               FROM llm_chats c WHERE c.updated_at >= ? OR busy ORDER BY busy DESC, c.updated_at DESC`,
            )
            .all(new Date(Date.now() - ACTIVE_MS).toISOString()) as unknown as ChatRow[];
          const dropped = ctx.settings.get<Record<string, string>>('droppedChats', {});
          const found = (await Promise.all(rows.filter((c) => dropped[c.id] !== c.updated_at).map(withProject))).filter((c) => c !== null).slice(0, ACTIVE_CHATS);

          // Chats keep their number; new ones take the free numbers, in the order you started on them.
          const before = ctx.settings.get<(string | null)[]>('chatSlots', []);
          const slots = Array.from({ length: ACTIVE_CHATS }, (_, i) => (found.some((c) => c.id === before[i]) ? before[i]! : null));
          for (const c of [...found].reverse()) if (!slots.includes(c.id)) slots[slots.indexOf(null)] = c.id;
          if (slots.some((id, i) => id !== (before[i] ?? null))) ctx.settings.set('chatSlots', slots);
          return found.map((c) => ({ ...c, slot: slots.indexOf(c.id) + 1 })).sort((a, b) => a.slot - b.slot);
        },

        /** Chats you had open, latest first, however long ago. */
        async recentChats(): Promise<RecentChat[]> {
          const opened = ctx.settings.get<string[]>('openedChats', []);
          const latest = (db.prepare('SELECT id FROM llm_chats ORDER BY updated_at DESC LIMIT ?').all(RECENT_CHATS) as { id: string }[]).map((c) => c.id);
          const byId = db.prepare('SELECT * FROM llm_chats WHERE id = ?');
          const rows = [...new Set([...opened, ...latest])].map((id) => byId.get(id) as ChatRow | undefined).filter((c) => c !== undefined);
          return (await Promise.all(rows.map(withProject))).filter((c) => c !== null).slice(0, RECENT_CHATS);
        },

        openedChat({ id }: { id: string }): void {
          findChat(id);
          ctx.settings.set('openedChats', [id, ...ctx.settings.get<string[]>('openedChats', []).filter((x) => x !== id)].slice(0, RECENT_CHATS));
        },

        /** Takes a chat off the bar until you message it again. */
        dropActiveChat({ id }: { id: string }): void {
          const c = findChat(id);
          const cutoff = new Date(Date.now() - ACTIVE_MS).toISOString();
          const dropped = Object.entries(ctx.settings.get<Record<string, string>>('droppedChats', {})).filter(([, at]) => at >= cutoff);
          ctx.settings.set('droppedChats', { ...Object.fromEntries(dropped), [id]: c.updated_at });
          chatsChanged();
        },

        /** Your own notes on a chat. They are never sent to Claude or Codex. */
        chatNotes({ id }: { id: string }): string {
          findChat(id);
          return (db.prepare('SELECT notes FROM llm_chats WHERE id = ?').get(id) as { notes: string }).notes;
        },

        /** Doesn't count as using the chat, so the list keeps its order. */
        saveChatNotes({ id, notes }: { id: string; notes: string }): void {
          findChat(id);
          if (typeof notes !== 'string') throw new Error('Notes must be text');
          db.prepare('UPDATE llm_chats SET notes = ? WHERE id = ?').run(notes, id);
        },

        /** Deletes the chat, its messages and its notes from Kaizen. The CLI's own session file is left to the CLI. */
        async deleteChat({ id }: { id: string }): Promise<void> {
          findChat(id);
          if (chatRunning(id)) throw new Error('This chat is still answering. Stop it first.');
          const edited = db.prepare('SELECT id FROM llm_runs WHERE chat_id = ? AND write_root IS NOT NULL').all(id) as { id: string }[];
          db.prepare('DELETE FROM llm_runs WHERE chat_id = ?').run(id);
          db.prepare('DELETE FROM llm_chat_sessions WHERE chat_id = ?').run(id);
          db.prepare('DELETE FROM llm_chats WHERE id = ?').run(id);
          chatsChanged();
          for (const r of edited) await dropSnapshot(r.id);
        },

        /** `standalone` leaves out messages in chats. */
        runs({ projectId, task, standalone = false, limit = 30 }: { projectId?: string; task?: Task; standalone?: boolean; limit?: number } = {}): RunSummary[] {
          const n = Math.max(1, Math.min(200, Math.floor(limit)));
          const rows = db
            .prepare('SELECT * FROM llm_runs WHERE (?1 IS NULL OR project_id = ?1) AND (?2 IS NULL OR task = ?2) AND (?3 = 0 OR chat_id IS NULL) ORDER BY created_at DESC LIMIT ?4')
            .all(projectId ?? null, task ?? null, standalone ? 1 : 0, n) as unknown as Row[];
          return rows.map(toSummary);
        },

        run({ id }: { id: string }): RunDetail {
          const r = findRun(id);
          const inProgress = r.status === 'running' ? live.get(id) : undefined;
          const orphaned = r.status === 'running' && !inProgress;
          return {
            ...toSummary(r),
            status: orphaned ? 'error' : r.status,
            prompt: r.prompt,
            contextLabel: r.context_label,
            result: inProgress?.text ?? r.result,
            error: orphaned ? 'Interrupted' : r.error,
            tools: inProgress?.tools ?? (JSON.parse(r.tools) as { name: string; detail: string }[]),
            costUsd: r.cost_usd,
          };
        },

        /** What changed in the project's files during a run. */
        async changes({ id }: { id: string }): Promise<RunChanges> {
          const r = findRun(id);
          if (!r.write_root || !r.before_tree) throw new Error("This run couldn't edit files");
          if (running.has(id)) throw new Error('Still running');
          if (r.files_changed === 0) return { files: [], sinceStart: false };
          const s = snapshotOf(r);
          await assertSnapshot(s);
          if (r.after_tree) return { files: await snapshotDiff(s, r.before_tree, r.after_tree), sinceStart: false };
          const unlock = lockRepo(r.write_root);
          try {
            return { files: await snapshotDiff(s, r.before_tree, await takeTree(s)), sinceStart: true };
          } finally {
            unlock();
          }
        },

        /** Put the files a run changed back. Refuses, touching nothing, if any of them changed again since. */
        async undo({ id }: { id: string }): Promise<UndoResult> {
          const r = findRun(id);
          if (running.has(id)) throw new Error('Still running');
          if (r.undone_at) throw new Error('This run was already undone');
          if (!r.write_root || !r.before_tree || !r.after_tree || !r.files_changed) throw new Error('There is nothing to undo');
          const s = snapshotOf(r);
          await assertSnapshot(s);
          const unlock = lockRepo(r.write_root);
          try {
            const result = await undoChanges(s, r.before_tree, r.after_tree);
            if (result.state === 'undone') {
              db.prepare('UPDATE llm_runs SET undone_at = ? WHERE id = ?').run(new Date().toISOString(), id);
              // Saved sessions still believe the edits are there. The transcript says they were undone.
              if (r.chat_id) db.prepare('DELETE FROM llm_chat_sessions WHERE chat_id = ?').run(r.chat_id);
              ctx.events.emit('llm.run.undone', { runId: id, title: r.title, projectId: r.project_id });
            }
            return result;
          } finally {
            unlock();
          }
        },

        /** Runs and tokens per provider: today and the last 7 days. */
        usage(): {
          provider: ProviderId;
          window: 'today' | 'week';
          runs: number;
          inputTokens: number;
          outputTokens: number;
          failed: number;
        }[] {
          const midnight = new Date();
          midnight.setHours(0, 0, 0, 0);
          const week = new Date(Date.now() - 7 * 86_400_000);
          const q = db.prepare(
            `SELECT provider, COUNT(*) AS runs, COALESCE(SUM(input_tokens), 0) AS inputTokens, COALESCE(SUM(output_tokens), 0) AS outputTokens,
             SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS failed
           FROM llm_runs WHERE created_at >= ? GROUP BY provider`,
          );
          const rows = (since: Date, window: 'today' | 'week') =>
            (
              q.all(since.toISOString()) as {
                provider: ProviderId;
                runs: number;
                inputTokens: number;
                outputTokens: number;
                failed: number;
              }[]
            ).map((r) => ({
              ...r,
              window,
            }));
          return [...rows(midnight, 'today'), ...rows(week, 'week')];
        },
      };
    },
  });
}

export default createLlmModule();
