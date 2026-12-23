import { randomUUID } from 'node:crypto';
import { defineServerModule } from '@kaizen/module-sdk';

export type NoticeStatus = 'done' | 'failed' | 'attention';

export interface Notice {
  id: string;
  status: NoticeStatus;
  title: string;
  /** Who did it and what came of it, e.g. "executer · 3 files changed". */
  detail: string;
  projectId: string | null;
  projectName: string | null;
  /** The page that shows the result. */
  path: string;
  createdAt: string;
  read: boolean;
}

/** Something working right now. */
export interface Worker {
  id: string;
  title: string;
  detail: string;
  projectName: string | null;
  path: string;
}

export interface NotificationSettings {
  /** Also show a system notification while Kaizen is in the background. */
  system: boolean;
  /** Include commands and programs in Kaizen's terminals. */
  terminals: boolean;
}

interface Row {
  id: string;
  status: NoticeStatus;
  title: string;
  detail: string;
  project_id: string | null;
  project_name: string | null;
  path: string;
  created_at: string;
  read_at: string | null;
}

interface RunFinished {
  runId: string;
  status: 'done' | 'error' | 'cancelled';
  title: string;
  filesChanged: number | null;
  error?: string;
  projectId: string | null;
  chatId: string | null;
}

interface TerminalEvent {
  id: string;
  projectId: string;
  /** The tab's name. */
  label: string;
  /** What was running. */
  command: string;
  seconds?: number;
  message?: string | null;
}

/** The parts used here of what the LLM Hub and Terminal return. */
interface Run {
  id: string;
  title: string;
  status: string;
  agent: string | null;
  provider: string;
  projectId: string | null;
  chatId: string | null;
}
interface OpenTerminal {
  id: string;
  projectId: string;
  number: number;
  title: string | null;
  running: string | null;
}

const KEEP = 200;
const DEFAULTS: NotificationSettings = { system: true, terminals: true };

const toNotice = (r: Row): Notice => ({
  id: r.id,
  status: r.status,
  title: r.title,
  detail: r.detail,
  projectId: r.project_id,
  projectName: r.project_name,
  path: r.path,
  createdAt: r.created_at,
  read: r.read_at !== null,
});

function runPath(r: { runId: string; projectId: string | null; chatId: string | null }): string {
  if (!r.projectId) return `/llm/runs/${r.runId}`;
  return `/projects/${r.projectId}/ask/${r.chatId ? `chat/${r.chatId}` : `run/${r.runId}`}`;
}
const terminalPath = (projectId: string, id: string) => `/projects/${projectId}/terminal/${id}`;
const workerName = (r: Pick<Run, 'agent' | 'provider'>) => r.agent ?? (r.provider === 'codex' ? 'Codex' : 'Claude');

function duration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  return m < 60 ? `${m}m ${seconds % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

export default defineServerModule({
  id: 'notifications',
  name: 'Notifications',
  description: 'Tells you when a worker finishes, and takes you to it.',
  migrations: [
    {
      id: '001-notices',
      up: `
        CREATE TABLE notifications_notices (
          id           TEXT PRIMARY KEY,
          status       TEXT NOT NULL,
          title        TEXT NOT NULL,
          detail       TEXT NOT NULL,
          project_id   TEXT,
          project_name TEXT,
          path         TEXT NOT NULL,
          created_at   TEXT NOT NULL,
          read_at      TEXT
        );
        CREATE INDEX notifications_notices_path ON notifications_notices (path);
      `,
    },
  ],
  setup(ctx) {
    const { db } = ctx;
    /** The page on screen, or null while Kaizen isn't the app in use. */
    let viewing: string | null = null;
    let disposed = false;
    ctx.onDispose(() => void (disposed = true));

    const settings = (): NotificationSettings => ({ ...DEFAULTS, ...ctx.settings.get<Partial<NotificationSettings>>('options', {}) });
    const changed = () => ctx.events.broadcast('notifications.changed', {});
    /** The page itself or something below it, such as a chat with a commit attached. */
    const shows = (page: string | null, path: string) => page !== null && (page === path || page.startsWith(`${path}/`));

    const projectName = async (id: string | null): Promise<string | null> => {
      if (!id) return null;
      return ctx.invoke('projects', 'resolve', { id }).then(
        (p) => (p as { name: string }).name,
        () => null,
      );
    };

    async function add(n: Pick<Notice, 'status' | 'title' | 'detail' | 'projectId' | 'path'>) {
      const project = await projectName(n.projectId);
      if (disposed || shows(viewing, n.path)) return; // you're looking at it
      const notice: Notice = { ...n, id: randomUUID(), projectName: project, createdAt: new Date().toISOString(), read: false };
      // One unread notice per chat, run or terminal: the latest.
      db.prepare('DELETE FROM notifications_notices WHERE path = ? AND read_at IS NULL').run(n.path);
      db.prepare(
        'INSERT INTO notifications_notices (id, status, title, detail, project_id, project_name, path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(notice.id, n.status, n.title, n.detail, n.projectId, project, n.path, notice.createdAt);
      db.prepare('DELETE FROM notifications_notices WHERE id NOT IN (SELECT id FROM notifications_notices ORDER BY rowid DESC LIMIT ?)').run(KEEP);
      ctx.events.broadcast('notifications.added', notice);
      changed();
      if (viewing === null && settings().system) {
        await ctx.host
          .notify({ title: notice.title, body: [project, n.detail].filter(Boolean).join(' · '), path: n.path })
          .catch((err: unknown) => ctx.log.warn("Couldn't show a system notification", err));
      }
    }
    const addSafely = (n: Parameters<typeof add>[0]) => void add(n).catch((err: unknown) => ctx.log.error("Couldn't save a notification", err));

    ctx.events.on('llm.run.finished', (e) => {
      const r = e.payload as RunFinished;
      if (r.status === 'cancelled') return; // you stopped it yourself
      void ctx
        .invoke('llm', 'run', { id: r.runId })
        .then((run) => workerName(run as Run))
        .catch(() => 'Worker')
        .then((who) => {
          const files = r.filesChanged ? `${r.filesChanged} file${r.filesChanged === 1 ? '' : 's'} changed` : null;
          const outcome = r.status === 'error' ? `failed: ${(r.error ?? 'unknown error').split('\n')[0]!.slice(0, 160)}` : (files ?? 'finished');
          addSafely({ status: r.status === 'error' ? 'failed' : 'done', title: r.title, detail: `${who} · ${outcome}`, projectId: r.projectId, path: runPath(r) });
        });
    });
    ctx.events.on('terminal.finished', (e) => {
      if (!settings().terminals) return;
      const t = e.payload as TerminalEvent;
      // The terminal can't tell whether it worked, only that it ended.
      addSafely({ status: 'done', title: `${t.command} ended`, detail: `${t.label} · ran for ${duration(t.seconds ?? 0)}`, projectId: t.projectId, path: terminalPath(t.projectId, t.id) });
    });
    ctx.events.on('terminal.attention', (e) => {
      if (!settings().terminals) return;
      const t = e.payload as TerminalEvent;
      addSafely({ status: 'attention', title: t.message || `${t.command} wants your attention`, detail: t.label === t.command ? 'Terminal' : t.label, projectId: t.projectId, path: terminalPath(t.projectId, t.id) });
    });
    ctx.events.on('project.removed', (e) => {
      db.prepare('DELETE FROM notifications_notices WHERE project_id = ?').run((e.payload as { id: string }).id);
      changed();
    });

    const markRead = (where: string, ...args: string[]) => {
      const { changes } = db.prepare(`UPDATE notifications_notices SET read_at = ? WHERE read_at IS NULL ${where}`).run(new Date().toISOString(), ...args);
      if (changes) changed();
    };

    return {
      /** Newest first. */
      list({ limit = 50 }: { limit?: number } = {}): { notices: Notice[]; unread: number } {
        const rows = db.prepare('SELECT * FROM notifications_notices ORDER BY rowid DESC LIMIT ?').all(Math.min(KEEP, Math.max(1, Math.floor(limit)))) as unknown as Row[];
        const { n } = db.prepare('SELECT COUNT(*) AS n FROM notifications_notices WHERE read_at IS NULL').get() as { n: number };
        return { notices: rows.map(toNotice), unread: n };
      },

      /** Everything working right now, in the LLM Hub and in terminals. */
      async workers(): Promise<Worker[]> {
        const [runs, terminals] = await Promise.all([
          ctx.invoke('llm', 'runs', { limit: 50 }).catch(() => []) as Promise<Run[]>,
          ctx.invoke('terminal', 'list').catch(() => []) as Promise<OpenTerminal[]>,
        ]);
        const names = new Map<string, Promise<string | null>>();
        const nameOf = (id: string | null) => {
          if (!id) return null;
          if (!names.has(id)) names.set(id, projectName(id));
          return names.get(id)!;
        };
        return Promise.all([
          ...runs
            .filter((r) => r.status === 'running')
            .map(async (r) => ({ id: r.id, title: r.title, detail: workerName(r), projectName: await nameOf(r.projectId), path: runPath({ ...r, runId: r.id }) })),
          ...terminals
            .filter((t) => t.running)
            .map(async (t) => ({ id: t.id, title: t.running!, detail: t.title ?? `Terminal ${t.number}`, projectName: await nameOf(t.projectId), path: terminalPath(t.projectId, t.id) })),
        ]);
      },

      /** The window reports the page on screen, or null when Kaizen isn't in use. Seeing a result marks it read. */
      viewing({ path }: { path: string | null }): void {
        viewing = typeof path === 'string' ? path : null;
        if (viewing) markRead("AND (path = ? OR substr(?, 1, length(path) + 1) = path || '/')", viewing, viewing);
      },

      markRead: ({ id }: { id: string }): void => markRead('AND id = ?', id),
      markAllRead: (): void => markRead(''),

      settings,
      setSettings(input: Partial<NotificationSettings>): NotificationSettings {
        const next = settings();
        if (typeof input.system === 'boolean') next.system = input.system;
        if (typeof input.terminals === 'boolean') next.terminals = input.terminals;
        ctx.settings.set('options', next);
        return next;
      },
    };
  },
});
