import { execFile } from 'node:child_process';

/**
 * Read-only git access. Only allow-listed subcommands run, and GIT_OPTIONAL_LOCKS=0
 * stops even `git status` from writing to the repo's index.
 */
const READ_ONLY = new Set(['rev-parse', 'symbolic-ref', 'log', 'status', 'remote']);

export function git(cwd: string, args: string[], timeoutMs = 4000): Promise<string> {
  const sub = args[0];
  if (!sub || !READ_ONLY.has(sub)) return Promise.reject(new Error(`git ${sub ?? ''} is not allowed`));
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-C', cwd, ...args],
      {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
      },
      (err, stdout) => (err ? reject(err) : resolve(stdout.trimEnd())),
    );
  });
}

async function tryGit(cwd: string, args: string[]): Promise<string | null> {
  try {
    return await git(cwd, args);
  } catch {
    return null;
  }
}

/** The repository's top-level folder, or null if `path` isn't inside a git work tree. */
export async function repoRoot(path: string): Promise<string | null> {
  return tryGit(path, ['rev-parse', '--show-toplevel']);
}

export interface GitCommit {
  hash: string;
  subject: string;
  author: string;
  date: string;
}

export interface GitSummary {
  /** Current branch, or null when HEAD is detached. */
  branch: string | null;
  lastCommit: GitCommit | null;
  /** Number of changed/untracked files. */
  changes: number;
  remoteUrl: string | null;
  webUrl: string | null;
}

export async function summarize(path: string): Promise<GitSummary | null> {
  if (!(await repoRoot(path))) return null;
  const [branch, log, status, remote] = await Promise.all([
    tryGit(path, ['symbolic-ref', '--short', '-q', 'HEAD']),
    tryGit(path, ['log', '-1', '--format=%H%x1f%s%x1f%an%x1f%aI']),
    tryGit(path, ['status', '--porcelain=v1']),
    tryGit(path, ['remote', 'get-url', 'origin']),
  ]);
  let lastCommit: GitCommit | null = null;
  if (log) {
    const [hash = '', subject = '', author = '', date = ''] = log.split('\x1f');
    lastCommit = { hash, subject, author, date };
  }
  return {
    branch: branch || null,
    lastCommit,
    changes: status ? status.split('\n').filter(Boolean).length : 0,
    remoteUrl: remote || null,
    webUrl: remote ? webUrl(remote) : null,
  };
}

/** Turn a git remote into a browsable https URL (GitHub, GitLab, Bitbucket, …). */
export function webUrl(remote: string): string | null {
  const r = remote.trim();
  let host: string | undefined;
  let repoPath: string | undefined;

  const scp = /^[\w.-]+@([\w.-]+):(.+)$/.exec(r); // git@github.com:owner/repo.git
  if (scp) {
    host = scp[1];
    repoPath = scp[2];
  } else {
    try {
      const u = new URL(r);
      if (!['https:', 'http:', 'ssh:', 'git:'].includes(u.protocol)) return null;
      host = u.hostname;
      repoPath = u.pathname;
    } catch {
      return null;
    }
  }
  if (!host || !repoPath) return null;
  const clean = repoPath.replace(/^\/+/, '').replace(/\.git$/, '').replace(/\/+$/, '');
  return clean ? `https://${host}/${clean}` : null;
}
