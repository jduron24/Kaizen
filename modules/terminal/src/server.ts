import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { spawn, type IPty } from 'node-pty';
import { defineServerModule } from '@kaizen/module-sdk';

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
}

const HISTORY = 500_000;
/** Output is sent in batches, and a program that prints faster than this is slowed down. */
const FLUSH_MS = 12;
const MAX_PENDING = 64_000;
/** A shell that fails this soon never worked, so its tab stays to show why. */
const FAILED_START_MS = 2000;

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
  setup(ctx) {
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
      // Claude Code's program file is named after its version, e.g. "2.1.3".
      return /^\d+(\.\d+)+$/.test(name) ? 'claude' : name;
    }

    const info = (s: Session): TerminalInfo => ({ id: s.id, projectId: s.projectId, number: s.number, title: s.title, running: running(s), exitCode: s.exitCode });
    const changed = (projectId: string) => ctx.events.broadcast('terminal.changed', { projectId });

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
    });
    ctx.onDispose(() => {
      closing = true;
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
        const s: Session = { id: randomUUID(), projectId, number, title: null, pty, shell: basename(shell), startedAt: Date.now(), exitCode: null, history: '', end: 0, pending: '', timer: null };
        sessions.set(s.id, s);

        pty.onData((data) => {
          if (!sessions.has(s.id)) return;
          s.pending += data;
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
