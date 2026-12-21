import { readFile, realpath, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { ExecError } from './exec';
import { assertHash, assertRef, assertRelPath, git, tryGit } from './git';
import { parseDiff, parseNumstat, untrackedDiff, type FileDiff } from './diff';
import { parseStatus, type WorkingTreeStatus } from './status';

const DIFF_FLAGS = ['--no-color', '--no-ext-diff', '--no-textconv', '-M', '--src-prefix=a/', '--dst-prefix=b/'];
const MAX_DIFF_BYTES = 12 * 1024 * 1024;

export async function status(cwd: string): Promise<WorkingTreeStatus> {
  return parseStatus(await git(cwd, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all']));
}

/** Run a diff; if it's too large, fall back to per-file stats. */
export async function diffOrStats(cwd: string, args: string[], env?: Record<string, string>): Promise<FileDiff[]> {
  try {
    return parseDiff(await git(cwd, [...args.slice(0, 1), ...DIFF_FLAGS, ...args.slice(1)], { maxBuffer: MAX_DIFF_BYTES, timeoutMs: 15_000, env }));
  } catch (err) {
    if (!(err instanceof ExecError && err.tooLarge)) throw err;
    const stat = await git(cwd, [args[0]!, '--numstat', '-z', '-M', ...args.slice(1)], { env });
    return parseNumstat(stat);
  }
}

/** Diff of one file (or all files) in the working tree. `staged` compares the index with HEAD. */
export async function workingDiff(cwd: string, opts: { path?: string; staged?: boolean } = {}): Promise<FileDiff[]> {
  const args = ['diff'];
  if (opts.staged) args.push('--cached');
  if (opts.path) args.push('--', assertRelPath(opts.path));
  return diffOrStats(cwd, args);
}

/** An untracked file shown as all-added. Refuses paths outside the repo (including via symlinks). */
export async function untrackedFileDiff(cwd: string, path: string): Promise<FileDiff> {
  const rel = assertRelPath(path);
  const root = await realpath(cwd);
  const full = await realpath(join(root, rel)).catch(() => null);
  if (!full || !full.startsWith(root + sep)) throw new Error('Invalid path');
  const st = await stat(full);
  if (!st.isFile()) throw new Error('Not a file');
  if (st.size > 2 * 1024 * 1024) {
    return { oldPath: null, newPath: rel, status: 'added', binary: false, additions: 0, deletions: 0, hunks: [], truncated: true };
  }
  return untrackedDiff(rel, await readFile(full));
}

export interface Commit {
  hash: string;
  parents: string[];
  author: string;
  email: string;
  date: string;
  /** Branch/tag names pointing at this commit. */
  refs: string[];
  subject: string;
  body: string;
}

const LOG_FORMAT = '--format=%H%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%D%x1f%s%x1f%b%x1e';

export function parseLog(text: string): Commit[] {
  return text
    .split('\x1e')
    .map((r) => r.replace(/^\n/, ''))
    .filter(Boolean)
    .map((r) => {
      const [hash = '', parents = '', author = '', email = '', date = '', refs = '', subject = '', body = ''] = r.split('\x1f');
      return {
        hash,
        parents: parents.split(' ').filter(Boolean),
        author,
        email,
        date,
        refs: refs
          .split(', ')
          .map((x) => x.replace(/^HEAD -> /, '').trim())
          .filter((x) => x && x !== 'HEAD'),
        subject,
        body: body.trim(),
      };
    });
}

export interface LogOptions {
  ref?: string;
  /** Every branch, remote and tag. */
  all?: boolean;
  limit?: number;
  skip?: number;
  path?: string;
  /** Local time, `YYYY-MM-DD HH:MM:SS`. */
  since?: string;
  author?: string;
  noMerges?: boolean;
}

export async function log(cwd: string, opts: LogOptions = {}): Promise<Commit[]> {
  const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 50)));
  const args = ['log', LOG_FORMAT, `--max-count=${limit}`, '--date-order'];
  if (opts.skip) args.push(`--skip=${Math.max(0, Math.floor(opts.skip))}`);
  if (opts.since) {
    if (!/^\d{4}-\d{2}-\d{2}( \d{2}:\d{2}(:\d{2})?)?$/.test(opts.since)) throw new Error('Invalid date');
    args.push(`--since=${opts.since}`);
  }
  if (opts.author) args.push('--fixed-strings', `--author=${opts.author.replace(/[\n\r]/g, '')}`);
  if (opts.noMerges) args.push('--no-merges');
  if (opts.all) args.push('--all');
  else if (opts.ref) args.push('--end-of-options', assertRef(opts.ref));
  if (opts.path) args.push('--', assertRelPath(opts.path));
  try {
    return parseLog(await git(cwd, args));
  } catch (err) {
    // A repo with no commits yet has no history.
    if (err instanceof ExecError && /does not have any commits|unknown revision|bad default revision/.test(err.stderr)) return [];
    throw err;
  }
}

export interface CommitDetail extends Commit {
  files: FileDiff[];
}

export async function commitDetail(cwd: string, hash: string): Promise<CommitDetail> {
  const h = assertHash(hash);
  const [commit] = parseLog(await git(cwd, ['log', LOG_FORMAT, '--max-count=1', '--end-of-options', h]));
  if (!commit) throw new Error('Commit not found');
  // Diff against the first parent (for merges, that's "what this merge brought in"); root commits show everything.
  const files = commit.parents[0]
    ? await diffOrStats(cwd, ['diff', commit.parents[0], commit.hash])
    : await diffOrStats(cwd, ['show', '--format=', commit.hash]);
  return { ...commit, files };
}

export interface Branch {
  name: string;
  remote: boolean;
  current: boolean;
  hash: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  /** The upstream branch no longer exists. */
  gone: boolean;
  date: string;
  subject: string;
}

export async function branches(cwd: string): Promise<Branch[]> {
  const out = await git(cwd, [
    'for-each-ref',
    '--sort=-committerdate',
    '--format=%(refname)%1f%(HEAD)%1f%(objectname)%1f%(upstream:short)%1f%(upstream:track)%1f%(committerdate:iso-strict)%1f%(subject)',
    'refs/heads',
    'refs/remotes',
  ]);
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [ref = '', head = '', hash = '', upstream = '', track = '', date = '', subject = ''] = line.split('\x1f');
      const remote = ref.startsWith('refs/remotes/');
      return {
        name: ref.replace(/^refs\/(heads|remotes)\//, ''),
        remote,
        current: head === '*',
        hash,
        upstream: upstream || null,
        ahead: Number(/ahead (\d+)/.exec(track)?.[1] ?? 0),
        behind: Number(/behind (\d+)/.exec(track)?.[1] ?? 0),
        gone: track.includes('gone'),
        date,
        subject,
      };
    })
    .filter((b) => !b.name.endsWith('/HEAD'));
}

/** The email git commits as in this repo (for "my commits today"). */
export async function userEmail(cwd: string): Promise<string | null> {
  return (await tryGit(cwd, ['config', '--get', 'user.email'])) || null;
}

/** Local midnight as `YYYY-MM-DD 00:00:00`, for `log --since`. */
export function localMidnight(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} 00:00:00`;
}
