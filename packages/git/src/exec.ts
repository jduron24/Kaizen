import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';

/**
 * GUI apps on macOS don't inherit your shell's PATH, so add the usual install locations
 * (Homebrew, /usr/local) when spawning CLIs like git and gh.
 */
const EXTRA_PATHS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];
export const spawnPath = [...(process.env['PATH'] ?? '').split(delimiter), ...EXTRA_PATHS]
  .filter((p, i, all) => p && all.indexOf(p) === i)
  .join(delimiter);

const found = new Map<string, string | null>();

/** Absolute path of a CLI, or null if it isn't installed. */
export function findBinary(name: string): string | null {
  if (!found.has(name)) {
    const hit = spawnPath.split(delimiter).map((dir) => join(dir, name)).find((p) => existsSync(p));
    found.set(name, hit ?? null);
  }
  return found.get(name)!;
}

export class ExecError extends Error {
  constructor(
    message: string,
    readonly code: number | string | null,
    readonly stderr: string,
    readonly tooLarge = false,
  ) {
    super(message);
  }
}

export interface RunOptions {
  cwd?: string;
  timeoutMs?: number;
  maxBuffer?: number;
  env?: Record<string, string>;
  /** Exit codes that still count as success (e.g. `git diff --no-index` exits 1 when files differ). */
  okCodes?: number[];
}

export function run(binary: string, args: string[], opts: RunOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      binary,
      args,
      {
        cwd: opts.cwd,
        timeout: opts.timeoutMs ?? 10_000,
        maxBuffer: opts.maxBuffer ?? 8 * 1024 * 1024,
        env: { ...process.env, PATH: spawnPath, ...opts.env },
      },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        const code = (err as NodeJS.ErrnoException & { code?: number | string }).code ?? null;
        if (typeof code === 'number' && opts.okCodes?.includes(code)) return resolve(stdout);
        const tooLarge = /maxBuffer/i.test(err.message);
        reject(new ExecError(stderr.trim() || err.message, code, stderr, tooLarge));
      },
    );
  });
}
