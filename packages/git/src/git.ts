import { run, type RunOptions } from './exec';

/**
 * Read-only git. Only allow-listed subcommands run; flags that could write or execute are
 * refused, and GIT_OPTIONAL_LOCKS=0 keeps even `git status` from touching the index.
 */
const READ_ONLY = new Set([
  'rev-parse',
  'symbolic-ref',
  'log',
  'status',
  'remote',
  'diff',
  'show',
  'rev-list',
  'for-each-ref',
  'config',
  'cat-file',
  'worktree',
]);
const FORBIDDEN_FLAGS = /^--(output|ext-diff|textconv|exec|upload-pack|receive-pack|add|unset|replace-all|edit|global|system)\b/;

export function git(cwd: string, args: string[], opts: Omit<RunOptions, 'cwd'> = {}): Promise<string> {
  const sub = args[0];
  if (!sub || !READ_ONLY.has(sub)) return Promise.reject(new Error(`git ${sub ?? ''} is not allowed`));
  if (sub === 'config' && args[1] !== '--get') return Promise.reject(new Error('Only `git config --get` is allowed'));
  if (sub === 'remote' && !['get-url', '-v'].includes(args[1] ?? '')) {
    return Promise.reject(new Error('Only `git remote get-url` is allowed'));
  }
  if (sub === 'worktree' && args[1] !== 'list') return Promise.reject(new Error('Only `git worktree list` is allowed'));
  const bad = args.find((a) => FORBIDDEN_FLAGS.test(a));
  if (bad) return Promise.reject(new Error(`git flag ${bad} is not allowed`));

  return run(
    'git',
    [
      // Neutralise user config that changes output or runs programs.
      '-c', 'core.quotepath=off',
      '-c', 'color.ui=never',
      '-c', 'diff.external=',
      '-c', 'core.fsmonitor=false',
      '-C', cwd,
      ...args,
    ],
    {
      timeoutMs: 8000,
      ...opts,
      env: { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', GIT_PAGER: 'cat', ...opts.env },
    },
  ).then((out) => out);
}

export async function tryGit(cwd: string, args: string[]): Promise<string | null> {
  try {
    return (await git(cwd, args)).trimEnd();
  } catch {
    return null;
  }
}

const HASH = /^[0-9a-f]{4,64}$/i;
/** A commit hash. */
export function assertHash(hash: unknown): string {
  if (typeof hash !== 'string' || !HASH.test(hash)) throw new Error('Invalid commit hash');
  return hash;
}

/** A branch/tag/ref name: no leading dash (option injection), no spaces or control chars. */
export function assertRef(ref: unknown): string {
  if (typeof ref !== 'string' || !ref || ref.startsWith('-') || ref.length > 250 || /[\s\0-\x1f\x7f~^:?*[\\]|\.\.|@\{/.test(ref)) {
    throw new Error('Invalid ref');
  }
  return ref;
}

/** A repo-relative path: no absolute paths, no escaping the repo. */
export function assertRelPath(path: unknown): string {
  if (typeof path !== 'string' || !path || path.startsWith('/') || path.includes('\0') || path.split('/').includes('..')) {
    throw new Error('Invalid path');
  }
  return path;
}
