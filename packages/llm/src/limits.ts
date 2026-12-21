/**
 * Plan usage, read straight from each CLI. Neither call sends a prompt or uses any of the plan.
 *   Claude Code: the built-in `/usage` command. Its answer is text for people, so parsing is defensive.
 *   Codex:       `account/rateLimits/read` on its (experimental) app server.
 * Anything unexpected throws; callers keep the last known numbers instead of guessing.
 */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { binaryFor, cliEnv } from './providers';
import { PROVIDER_INFO, type LimitWindow, type ProviderId } from './types';

const TIMEOUT_MS = 20_000;

/** The CLI ran `/usage` as something other than its built-in command, so asking again could cost usage. */
export class UsageUnsupportedError extends Error {}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Minutes `tz` is ahead of UTC at `at`. */
function tzOffsetMinutes(tz: string, at: number): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
  }).formatToParts(at);
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return Math.round((Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute')) - at) / 60_000);
}

/** "resets Dec 21 at 12pm (America/Chicago)" / "resets 3:30pm" → ISO time, or null if unreadable. */
function parseReset(text: string, now: number): string | null {
  const m = /resets\s+(?:([a-z]{3})[a-z]*\s+(\d{1,2})(?:\s+at|,)?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?:\s*\(([^)]+)\))?/i.exec(text);
  if (!m) return null;
  const tz = m[6] || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const hour = (Number(m[3]) % 12) + (m[5]!.toLowerCase() === 'pm' ? 12 : 0);
  const minute = Number(m[4] ?? 0);
  try {
    // "Now" as wall-clock time in that zone.
    const local = new Date(now + tzOffsetMinutes(tz, now) * 60_000);
    const toUtc = (wall: number) => wall - tzOffsetMinutes(tz, wall - tzOffsetMinutes(tz, wall) * 60_000) * 60_000;
    if (!m[1]) {
      const today = toUtc(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), hour, minute));
      const next = toUtc(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + 1, hour, minute));
      return new Date(today > now ? today : next).toISOString();
    }
    const month = MONTHS.indexOf(m[1].toLowerCase());
    if (month < 0) return null;
    // No year is given: take the one closest to now (matters around New Year).
    const year = local.getUTCFullYear();
    const best = [year - 1, year, year + 1]
      .map((y) => toUtc(Date.UTC(y, month, Number(m[2]), hour, minute)))
      .sort((a, b) => Math.abs(a - now) - Math.abs(b - now))[0]!;
    return new Date(best).toISOString();
  } catch {
    return null; // unknown time zone
  }
}

export function parseClaudeUsage(text: string, now = Date.now()): LimitWindow[] {
  const windows: LimitWindow[] = [];
  for (const line of text.split('\n')) {
    const m = /^\s*Current (session|week)(?:\s*\(([^)]+)\))?:\s*(\d+(?:\.\d+)?)%\s+used(.*)$/i.exec(line);
    if (!m) continue;
    const scope = m[2] && !/^all models$/i.test(m[2]) ? ` (${m[2]})` : '';
    const utilization = Math.min(1, Number(m[3]) / 100);
    windows.push({
      name: (m[1]!.toLowerCase() === 'session' ? '5-hour' : '7-day') + scope,
      utilization,
      resetsAt: parseReset(m[4]!, now),
      status: utilization >= 1 ? 'rejected' : 'allowed',
    });
  }
  return windows;
}

function windowName(minutes: number | null): string {
  if (!minutes) return 'Plan';
  return minutes % 1440 === 0 ? `${minutes / 1440}-day` : `${Math.round(minutes / 60)}-hour`;
}

export function parseCodexLimits(result: unknown): LimitWindow[] {
  type Window = { usedPercent?: unknown; windowDurationMins?: unknown; resetsAt?: unknown } | null;
  const limits = (result as { rateLimits?: { primary?: Window; secondary?: Window } } | null)?.rateLimits;
  return [limits?.primary, limits?.secondary].flatMap((w) => {
    if (!w || typeof w.usedPercent !== 'number' || !Number.isFinite(w.usedPercent)) return [];
    const utilization = Math.max(0, Math.min(1, w.usedPercent / 100));
    return [
      {
        name: windowName(typeof w.windowDurationMins === 'number' ? w.windowDurationMins : null),
        utilization,
        resetsAt: typeof w.resetsAt === 'number' ? new Date(w.resetsAt * 1000).toISOString() : null,
        status: utilization >= 1 ? 'rejected' : 'allowed',
      },
    ];
  });
}

interface ReadOptions {
  cwd: string;
  binary?: string;
  signal?: AbortSignal;
}

/** Spawn a CLI and hand each stdout line to `onLine` until it calls `resolve`/`reject`, exits, or times out. */
function withCli<T>(
  provider: ProviderId,
  args: string[],
  { cwd, binary, signal }: ReadOptions,
  start: (io: { send(o: unknown): void; resolve(v: T): void; reject(e: Error): void }) => { onLine(line: string): void; onExit(): void },
  stdin: 'pipe' | 'ignore',
): Promise<T> {
  const bin = binaryFor(provider, binary);
  const name = PROVIDER_INFO[provider].name;
  if (!bin) return Promise.reject(new Error(`${name} is not installed`));
  if (signal?.aborted) return Promise.reject(new Error('Cancelled'));
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, env: cliEnv(provider), stdio: [stdin, 'pipe', 'ignore'] });
    const settle = (fn: () => void) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      child.kill('SIGTERM');
      fn();
    };
    const fail = (e: Error) => settle(() => reject(e));
    const timer = setTimeout(() => fail(new Error(`${name} took too long to report usage`)), TIMEOUT_MS);
    const onAbort = () => fail(new Error('Cancelled'));
    signal?.addEventListener('abort', onAbort);
    child.stdin?.on('error', () => {});
    const handler = start({
      send: (o) => child.stdin?.write(`${JSON.stringify(o)}\n`),
      resolve: (v) => settle(() => resolve(v)),
      reject: fail,
    });
    const lines = createInterface({ input: child.stdout! });
    lines.on('line', handler.onLine);
    lines.on('close', () => {
      handler.onExit();
      fail(new Error(`${name} didn't report its usage`)); // no-op if already settled
    });
    child.on('error', fail);
  });
}

function readClaude(opts: ReadOptions): Promise<LimitWindow[]> {
  let out = '';
  return withCli<LimitWindow[]>(
    'claude-code',
    // No tools and the smallest model: a CLI too old to know /usage would treat it as a prompt.
    ['-p', '/usage', '--output-format', 'json', '--safe-mode', '--no-session-persistence', '--tools', '', '--model', 'haiku'],
    opts,
    ({ resolve, reject }) => ({
      onLine: (line) => (out += `${line}\n`),
      onExit() {
        let j: { local_command?: unknown; result?: unknown };
        try {
          j = JSON.parse(out) as typeof j;
        } catch {
          return reject(new Error("Couldn't read Claude Code's usage"));
        }
        if (j.local_command !== 'usage') return reject(new UsageUnsupportedError("This version of Claude Code can't report usage"));
        const windows = parseClaudeUsage(String(j.result ?? ''));
        if (!windows.length) return reject(new Error("Couldn't read Claude Code's usage"));
        resolve(windows);
      },
    }),
    'ignore',
  );
}

function readCodex(opts: ReadOptions): Promise<LimitWindow[]> {
  return withCli<LimitWindow[]>(
    'codex',
    ['app-server'],
    opts,
    ({ send, resolve, reject }) => {
      send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'desktop-client', title: 'Desktop client', version: '1.0.0' } } });
      return {
        onLine(line) {
          let m: { id?: unknown; result?: unknown; error?: { message?: string } };
          try {
            m = JSON.parse(line) as typeof m;
          } catch {
            return;
          }
          if (m.id !== 1 && m.id !== 2) return;
          if (m.error) return reject(new Error(m.error.message || "Couldn't read Codex's usage"));
          if (m.id === 1) {
            send({ method: 'initialized' });
            send({ id: 2, method: 'account/rateLimits/read' });
            return;
          }
          const windows = parseCodexLimits(m.result);
          if (!windows.length) return reject(new Error("Couldn't read Codex's usage"));
          resolve(windows);
        },
        onExit() {},
      };
    },
    'pipe',
  );
}

export const readLimits = (provider: ProviderId, opts: ReadOptions): Promise<LimitWindow[]> =>
  provider === 'claude-code' ? readClaude(opts) : readCodex(opts);
