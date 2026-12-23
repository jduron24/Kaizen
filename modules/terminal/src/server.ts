import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { spawn, type IPty } from 'node-pty';
import { defineServerModule } from '@kaizen/module-sdk';
import { createBellReader } from './bell';

export interface TerminalInfo {
  id: string;
  projectId: string;
  /** 1, 2, 3… within the project. */
  number: number;
  /** The name you gave it, if any. */
  title: string | null;
  /** What's running in it right now; null at the prompt. */
  running: string | null;
  /** Set if the shell failed to start. Shells that end normally are removed. */
  exitCode: number | null;
}

/** A command you keep at hand in a project. */
export interface SavedCommand {
  id: string;
  command: string;
  /** What it does; may be empty. */
  note: string;
}

/** Live-only: new output. `end` counts every character so far, to line it up with `attach`. */
export interface TerminalData {
  id: string;
  data: string;
  end: number;
}

interface Session {
  id: string;
  projectId: string;
  number: number;
  title: string | null;
  pty: IPty;
  shell: string;
  startedAt: number;
  exitCode: number | null;
  /** Recent output, replayed when the window reloads. */
  history: string;
  end: number;
  /** Output not sent to the window yet. */
  pending: string;
  timer: NodeJS.Timeout | null;
  /** What has been running, and since when. */
  busy: { command: string; since: number } | null;
  readBell: ReturnType<typeof createBellReader>;
  bellAt: number;
}

/** Live-only: a command that took a while ended (`terminal.finished`), or a program wants you (`terminal.attention`). */
export interface TerminalSignal {
  id: string;
  projectId: string;
  /** The tab's name. */
  label: string;
  command: string;
  seconds?: number;
  message?: string | null;
}

const HISTORY = 500_000;
/** Output is sent in batches, and a program that prints faster than this is slowed down. */
const FLUSH_MS = 12;
const MAX_PENDING = 64_000;
/** A shell that fails this soon never worked, so its tab stays to show why. */
const FAILED_START_MS = 2000;
const WATCH_MS = 2000;
/** Shorter commands end while you're still watching. */
const LONG_COMMAND_MS = 30_000;
/** A program that keeps ringing is only passed on this often. */
const BELL_GAP_MS = 10_000;

/** The environment for a new shell, without what leaks in from however Kaizen itself was started. */
export function shellEnv(from: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(from)) {
    if (value === undefined) continue;
    if (/^(npm_|KAIZEN_|ELECTRON_|ITERM_)/.test(key)) continue;
    if (['INIT_CWD', 'PNPM_SCRIPT_SRC_DIR', 'NODE_ENV', 'NODE_ENV_ELECTRON_VITE', 'TERM_SESSION_ID', 'TERM_PROGRAM_VERSION'].includes(key)) continue;
    env[key] = value;
  }
  env['TERM'] = 'xterm-256color';
  env['COLORTERM'] = 'truecolor';
  env['TERM_PROGRAM'] = 'Kaizen';
  if (!env['LANG'] && !env['LC_ALL']) env['LANG'] = 'en_US.UTF-8'; // unset when opened from Finder
  return env;
}

/** node-pty's macOS helper can be installed without its execute permission, and then no shell starts. */
function fixSpawnHelper() {
  if (process.platform !== 'darwin') return;
  const root = join(dirname(createRequire(import.meta.url).resolve('node-pty')), '..');
  const helper = join(root, 'prebuilds', `darwin-${process.arch}`, 'spawn-helper');
  if (existsSync(helper) && !(statSync(helper).mode & 0o100)) chmodSync(helper, 0o755);
}

const size = (n: unknown, fallback: number) => (Number.isFinite(n) ? Math.min(1000, Math.max(2, Math.floor(n as number))) : fallback);

export default defineServerModule({
  id: 'terminal',
  name: 'Terminal',
  description: 'Terminal tabs inside each project.',
  migrations: [
    {
      id: '001-commands',
      up: `
        CREATE TABLE terminal_commands (
          id         TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          command    TEXT NOT NULL,
          note       TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX terminal_commands_project ON terminal_commands (project_id);
      `,
    },
  ],
  setup(ctx) {
    const { db } = ctx;
    try {
      fixSpawnHelper();
    } catch (err) {
      ctx.log.warn("Couldn't check node-pty's helper", err);
    }

    const sessions = new Map<string, Session>();
    let closing = false;

    function find(id: string): Session {
      const s = sessions.get(id);
      if (!s) throw new Error('That terminal is closed');
      return s;
    }

    function running(s: Session): string | null {
      if (s.exitCode !== null) return null;
      const name = basename(s.pty.process).replace(/^-/, '');
      if (!name || name === s.shell || name === 'spawn-helper') return null;
      if (s.shell === 'sh' && (name === 'bash' || name === 'dash')) return null; // what /bin/sh really is
      // Claude Code's program file is named after its version, e.g. "2.1.3".
      return /^\d+(\.\d+)+$/.test(name) ? 'claude' : name;
    }

    const info = (s: Session): TerminalInfo => ({ id: s.id, projectId: s.projectId, number: s.number, title: s.title, running: running(s), exitCode: s.exitCode });
    const changed = (projectId: string) => ctx.events.broadcast('terminal.changed', { projectId });

    const signal = (s: Session, command: string, more: Partial<TerminalSignal>): TerminalSignal => ({ id: s.id, projectId: s.projectId, label: s.title ?? `Terminal ${s.number}`, command, ...more });

    // Nothing announces that a command ended, so look at what each terminal is running.
    const watch = setInterval(() => {
      for (const s of sessions.values()) {
        const command = running(s);
        if (command) s.busy ??= { command, since: Date.now() };
        else if (s.busy) {
          const { command: ended, since } = s.busy;
          s.busy = null;
          const ms = Date.now() - since;
          if (ms >= LONG_COMMAND_MS) ctx.events.broadcast('terminal.finished', signal(s, ended, { seconds: Math.round(ms / 1000) }));
        }
      }
    }, WATCH_MS);

    function heed(s: Session, data: string) {
      const bell = s.readBell(data);
      if (!bell || Date.now() - s.bellAt < BELL_GAP_MS) return;
      const command = running(s);
      if (!command) return; // the shell beeps at typing mistakes
      s.bellAt = Date.now();
      ctx.events.broadcast('terminal.attention', signal(s, command, { message: bell.message }));
    }

    function flush(s: Session) {
      if (s.timer) clearTimeout(s.timer);
      s.timer = null;
      if (!s.pending) return;
      const data = s.pending;
      s.pending = '';
      s.end += data.length;
      s.history += data;
      if (s.history.length > HISTORY * 1.5) {
        const cut = s.history.length - HISTORY;
        const line = s.history.indexOf('\n', cut); // start on a whole line
        s.history = s.history.slice(line === -1 ? cut : line + 1);
      }
      ctx.events.broadcast('terminal.data', { id: s.id, data, end: s.end } satisfies TerminalData);
      s.pty.resume();
    }

    function end(s: Session) {
      if (!sessions.delete(s.id)) return;
      if (s.timer) clearTimeout(s.timer);
      if (s.exitCode === null) {
        try {
          s.pty.kill(); // hangs up, like closing a terminal window
        } catch {
          // already gone
        }
      }
    }

    ctx.events.on('project.removed', (e) => {
      const { id } = e.payload as { id: string };
      for (const s of [...sessions.values()]) if (s.projectId === id) end(s);
      db.prepare('DELETE FROM terminal_commands WHERE project_id = ?').run(id);
    });
    ctx.onDispose(() => {
      closing = true;
      clearInterval(watch);
      for (const s of [...sessions.values()]) end(s);
    });

    return {
      /** Open terminals, oldest first. */
      list({ projectId }: { projectId?: string } = {}): TerminalInfo[] {
        return [...sessions.values()].filter((s) => !projectId || s.projectId === projectId).map(info);
      },

      /** Start your login shell in the project's folder. */
      async create({ projectId, cols, rows }: { projectId: string; cols?: number; rows?: number }): Promise<TerminalInfo> {
        const project = (await ctx.invoke('projects', 'resolve', { id: projectId })) as { path: string };
        if (!existsSync(project.path)) throw new Error(`The project's folder is missing: ${project.path}`);
        const shell = process.env['SHELL'] || '/bin/zsh';
        const pty = spawn(shell, ['-l'], { name: 'xterm-256color', cwd: project.path, env: shellEnv(process.env), cols: size(cols, 80), rows: size(rows, 24) });
        const taken = new Set([...sessions.values()].filter((s) => s.projectId === projectId).map((s) => s.number));
        let number = 1;
        while (taken.has(number)) number++;
        const s: Session = { id: randomUUID(), projectId, number, title: null, pty, shell: basename(shell), startedAt: Date.now(), exitCode: null, history: '', end: 0, pending: '', timer: null, busy: null, readBell: createBellReader(), bellAt: 0 };
        sessions.set(s.id, s);

        pty.onData((data) => {
          if (!sessions.has(s.id)) return;
          s.pending += data;
          heed(s, data);
          if (s.pending.length > MAX_PENDING) pty.pause();
          s.timer ??= setTimeout(() => flush(s), FLUSH_MS);
        });
        pty.onExit(({ exitCode }) => {
          if (closing || !sessions.has(s.id)) return;
          flush(s);
          s.exitCode = exitCode;
          if (exitCode === 0 || Date.now() - s.startedAt > FAILED_START_MS) end(s);
          changed(projectId);
        });
        changed(projectId);
        return info(s);
      },

      /** Everything printed so far. Later `terminal.data` events carry on from `end`. */
      attach({ id }: { id: string }): { history: string; end: number } {
        const s = find(id);
        flush(s);
        return { history: s.history, end: s.end };
      },

      write({ id, data }: { id: string; data: string }): void {
        const s = find(id);
        if (typeof data !== 'string') throw new Error('Terminal input must be text');
        if (s.exitCode === null) s.pty.write(data);
      },

      resize({ id, cols, rows }: { id: string; cols: number; rows: number }): void {
        const s = find(id);
        if (s.exitCode === null) s.pty.resize(size(cols, 80), size(rows, 24));
      },

      /** An empty title goes back to the automatic name. */
      rename({ id, title }: { id: string; title: string }): TerminalInfo {
        const s = find(id);
        s.title = String(title).replace(/\s+/g, ' ').trim().slice(0, 60) || null;
        changed(s.projectId);
        return info(s);
      },

      /** The project's saved commands, oldest first. */
      commands({ projectId }: { projectId: string }): SavedCommand[] {
        return db.prepare('SELECT id, command, note FROM terminal_commands WHERE project_id = ? ORDER BY rowid').all(projectId) as unknown as SavedCommand[];
      },

      /** Adds a command, or changes the one with `id`. One line, so pasting it never runs anything by itself. */
      async saveCommand({ id, projectId, command, note = '' }: { id?: string; projectId: string; command: string; note?: string }): Promise<SavedCommand> {
        const line = String(command).trim();
        if (!line) throw new Error('Type a command first');
        if (/[\r\n]/.test(line)) throw new Error('Keep each command on one line');
        if (line.length > 2000) throw new Error('That command is too long');
        const saved = { id: id ?? randomUUID(), command: line, note: String(note).replace(/\s+/g, ' ').trim().slice(0, 200) };
        if (id) {
          const { changes } = db.prepare('UPDATE terminal_commands SET command = ?, note = ? WHERE id = ? AND project_id = ?').run(saved.command, saved.note, id, projectId);
          if (!changes) throw new Error('That command was deleted');
        } else {
          await ctx.invoke('projects', 'resolve', { id: projectId }); // throws if there's no such project
          db.prepare('INSERT INTO terminal_commands (id, project_id, command, note) VALUES (?, ?, ?, ?)').run(saved.id, projectId, saved.command, saved.note);
        }
        ctx.events.broadcast('terminal.commands', { projectId });
        return saved;
      },

      removeCommand({ id }: { id: string }): void {
        const row = db.prepare('SELECT project_id FROM terminal_commands WHERE id = ?').get(id) as { project_id: string } | undefined;
        if (!row) return;
        db.prepare('DELETE FROM terminal_commands WHERE id = ?').run(id);
        ctx.events.broadcast('terminal.commands', { projectId: row.project_id });
      },

      /** Closes the tab and hangs up whatever is running in it. */
      close({ id }: { id: string }): void {
        const s = sessions.get(id);
        if (!s) return;
        end(s);
        changed(s.projectId);
      },
    };
  },
});
