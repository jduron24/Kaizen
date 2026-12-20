import { git, tryGit } from './git';

/** The repository's top-level folder, or null if `path` isn't inside a git work tree. */
export async function repoRoot(path: string): Promise<string | null> {
  return tryGit(path, ['rev-parse', '--show-toplevel']);
}

export interface GitCommitBrief {
  hash: string;
  subject: string;
  author: string;
  date: string;
}

export interface GitSummary {
  /** Current branch, or null when HEAD is detached. */
  branch: string | null;
  lastCommit: GitCommitBrief | null;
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
  let lastCommit: GitCommitBrief | null = null;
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

export { git };
