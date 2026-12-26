/**
 * Stage, unstage, commit and push: what you do from Changes → Working tree.
 *
 * Callers name files and a message, never a git command, remote or target. It never forces a push, amends,
 * discards changes or skips hooks.
 */
import { ExecError } from './exec';
import { git, tryGit } from './git';
import { status } from './repo';
import type { StatusEntry } from './status';
import { currentBranch, exclusive, gitWrite, operationInProgress, resolveRef, rootOf } from './write';

export interface PushTarget {
  branch: string;
  remote: string;
  /** The remote already has this branch, as of the last fetch. */
  published: boolean;
  /** Commits here that the remote lacks. */
  ahead: number;
  /** Commits on the remote's copy of the branch that you don't have. */
  behind: number;
}

export interface CommitResult {
  hash: string;
  subject: string;
  branch: string;
  files: number;
}

const config = (root: string, key: string) => tryGit(root, ['config', '--get', key]);
const NO_BRANCH = "You're not on a branch. Switch to one first.";

/** Run a git command on many files, in batches the OS can take. Names are literal: `[id].tsx` is not a pattern. */
async function onFiles(root: string, args: string[], paths: string[]): Promise<void> {
  for (let i = 0; i < paths.length; i += 500) {
    await gitWrite(root, ['--literal-pathspecs', ...args, '--', ...paths.slice(i, i + 500)], 60_000);
  }
}

/** The changed files among `paths`. Anything git doesn't list as changed is ignored, so no other path gets through. */
async function changed(root: string, paths: unknown): Promise<StatusEntry[]> {
  if (!Array.isArray(paths)) throw new Error('Invalid files');
  const wanted = new Set(paths);
  return (await status(root)).entries.filter((e) => wanted.has(e.path));
}

export async function stageFiles(path: string, paths: string[]): Promise<void> {
  const root = await rootOf(path);
  await exclusive(root, async () => {
    const entries = await changed(root, paths);
    const conflict = entries.find((e) => e.conflicted);
    if (conflict) throw new Error(`${conflict.path} has conflicts. Resolve them in your editor first.`);
    const nested = entries.find((e) => e.untracked && e.path.endsWith('/'));
    if (nested) throw new Error(`${nested.path} is its own git repository, so it can't be added here.`);
    await onFiles(root, ['add', '-A'], entries.filter((e) => e.untracked || e.unstaged).map((e) => e.path));
  });
}

/** Take files out of the next commit. The files themselves don't change. */
export async function unstageFiles(path: string, paths: string[]): Promise<void> {
  const root = await rootOf(path);
  await exclusive(root, async () => {
    const entries = (await changed(root, paths)).filter((e) => e.staged);
    // A staged rename is two changes: the new name and the old one.
    await onFiles(root, ['reset', '-q'], entries.flatMap((e) => (e.staged === 'renamed' && e.origPath ? [e.path, e.origPath] : [e.path])));
  });
}

/** Commit what's staged, and only that. Your hooks run. */
export async function commitStaged(path: string, message: string): Promise<CommitResult> {
  if (typeof message !== 'string' || !message.trim()) throw new Error('Write a commit message first.');
  if (message.length > 20_000 || message.includes('\0')) throw new Error('That commit message is too long or has invalid characters.');
  const root = await rootOf(path);
  return exclusive(root, async () => {
    const op = await operationInProgress(root);
    if (op) throw new Error(op);
    const branch = await currentBranch(root);
    if (!branch) throw new Error(NO_BRANCH);
    const files = (await status(root)).entries.filter((e) => e.staged).length;
    if (!files) throw new Error('Nothing is staged. Stage the files you want to commit first.');
    // `whitespace` keeps lines that start with "#".
    await gitWrite(root, ['commit', '-q', '--cleanup=whitespace', '-m', message.trim()], 5 * 60_000);
    const [hash = '', subject = ''] = (await git(root, ['log', '-1', '--format=%H%x1f%s'])).trim().split('\x1f');
    return { hash, subject, branch, files };
  });
}

/**
 * Where a push would go: always the branch of the same name. A branch started from `origin/main` can be set to
 * track main, and following that would push your work straight to it.
 */
export async function pushTarget(path: string): Promise<PushTarget | null> {
  const root = await rootOf(path);
  const branch = await currentBranch(root);
  if (!branch || !(await resolveRef(root, 'HEAD'))) return null;
  const remotes = new Set(((await tryGit(root, ['remote', '-v'])) ?? '').split('\n').map((l) => l.split('\t')[0]!).filter(Boolean));
  const wanted = await Promise.all([config(root, `branch.${branch}.pushRemote`), config(root, 'remote.pushDefault'), config(root, `branch.${branch}.remote`)]);
  const remote = [...wanted, 'origin', ...(remotes.size === 1 ? remotes : [])].find((r) => r && remotes.has(r));
  if (!remote || remote.startsWith('-')) return null;

  const ref = `refs/remotes/${remote}/${branch}`;
  if (!(await resolveRef(root, ref))) {
    const own = Number(await tryGit(root, ['rev-list', '--count', 'HEAD', '--not', `--remotes=${remote}`])) || 0;
    return { branch, remote, published: false, ahead: own, behind: 0 };
  }
  const [ahead = 0, behind = 0] = ((await tryGit(root, ['rev-list', '--left-right', '--count', `HEAD...${ref}`])) ?? '').split('\t').map(Number);
  return { branch, remote, published: true, ahead, behind };
}

/** Push the current branch to the branch of the same name. The remote refuses if it has commits you don't. */
export async function pushBranch(path: string, expected: { branch: string; remote: string }): Promise<PushTarget> {
  const root = await rootOf(path);
  const target = await pushTarget(root);
  if (!target) throw new Error((await currentBranch(root)) ? 'This repository has no remote to push to.' : NO_BRANCH);
  const { branch, remote } = target;
  if (branch !== expected.branch || remote !== expected.remote) throw new Error(`You're now on ${branch}. Check it and push again.`);
  const track = !(await config(root, `branch.${branch}.merge`));
  try {
    await gitWrite(root, ['push', '--quiet', '--no-force', ...(track ? ['--set-upstream'] : []), remote, `refs/heads/${branch}:refs/heads/${branch}`], 5 * 60_000);
  } catch (err) {
    const why = err instanceof ExecError ? err.stderr.trim() || err.message : String(err);
    if (/\((fetch first|non-fast-forward)\)/.test(why)) {
      throw new Error(`${remote} has commits on ${branch} that you don't have, so nothing was pushed. Run \`git pull\` in the terminal, then push again.`);
    }
    if (/could not read (username|password)|authentication failed|permission denied|terminal prompts disabled/i.test(why)) {
      throw new Error(`${remote} didn't accept your login, so nothing was pushed. Run \`git push\` in the terminal once to sign in.\n${why.slice(-600)}`);
    }
    throw new Error(`The push failed.\n${why.slice(-3000)}`);
  }
  return target;
}
