/**
 * Shared by the few operations that change a repository: update.ts (merge main in), branch.ts (create, switch)
 * and commit.ts (stage, commit, push) and worktree.ts (add a worktree).
 * Everything else goes through the read-only `git()` in git.ts.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { run } from './exec';
import { assertRef, tryGit } from './git';
import { repoRoot } from './summary';

export interface Base {
  name: string;
  ref: string;
  remote: boolean;
}

export const ENV = {
  GIT_TERMINAL_PROMPT: '0',
  SSH_ASKPASS_REQUIRE: 'never',
  GIT_EDITOR: 'true',
  GIT_MERGE_AUTOEDIT: 'no',
  LC_ALL: 'C',
};

/** Not exported from the package: other packages get the operations in those files, never raw git. */
export function gitWrite(cwd: string, args: string[], timeoutMs: number): Promise<string> {
  return run('git', ['-c', 'core.quotepath=off', '-c', 'color.ui=never', '-C', cwd, ...args], { timeoutMs, env: ENV });
}

export async function rootOf(path: string): Promise<string> {
  const root = await repoRoot(path);
  if (!root) throw new Error('Not a git repository');
  return root;
}

export const currentBranch = async (root: string) => (await tryGit(root, ['symbolic-ref', '--short', '-q', 'HEAD'])) || null;
export const resolveRef = async (root: string, ref: string) => (await tryGit(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])) || null;

/** The main branch: what origin calls its default, else main/master on origin, else a local main/master. */
export async function findBase(root: string): Promise<Base | null> {
  const originHead = await tryGit(root, ['symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD']);
  const names = [originHead?.replace(/^origin\//, ''), 'main', 'master'].filter((n): n is string => Boolean(n));
  for (const name of names) {
    const ref = `refs/remotes/origin/${assertRef(name)}`;
    if (await resolveRef(root, ref)) return { name, ref, remote: true };
  }
  for (const name of ['main', 'master']) {
    const ref = `refs/heads/${name}`;
    if (await resolveRef(root, ref)) return { name, ref, remote: false };
  }
  return null;
}

/** Get the latest version of one remote branch. Only moves the remote-tracking ref. */
export async function fetchBranch(root: string, remote: string, name: string): Promise<void> {
  try {
    await gitWrite(
      root,
      ['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--no-auto-maintenance', assertRef(remote), `+refs/heads/${assertRef(name)}:refs/remotes/${remote}/${name}`],
      60_000,
    );
  } catch (err) {
    const why = err instanceof Error ? err.message.split('\n').filter(Boolean).at(-1) : '';
    throw new Error(`Couldn't get the latest ${name} from ${remote}. Check your connection and git login.${why ? ` (${why.slice(0, 200)})` : ''}`);
  }
}

/** A merge, rebase or similar that was started and not finished. */
export async function operationInProgress(root: string): Promise<string | null> {
  const gitDir = await tryGit(root, ['rev-parse', '--absolute-git-dir']);
  if (gitDir) {
    const busy: [string, string][] = [
      ['MERGE_HEAD', 'merge'],
      ['rebase-merge', 'rebase'],
      ['rebase-apply', 'rebase'],
      ['CHERRY_PICK_HEAD', 'cherry-pick'],
      ['REVERT_HEAD', 'revert'],
      ['BISECT_LOG', 'bisect'],
    ];
    const op = busy.find(([file]) => existsSync(join(gitDir, file)));
    if (op) return `A ${op[1]} is in progress. Finish it in your editor or terminal first.`;
  }
  return null;
}

/** Repositories being changed right now, by an agent or a git action. */
const busy = new Set<string>();

/** Claim a repository while changing its files or branch. Throws if something else has it. */
export function lockRepo(root: string): () => void {
  if (busy.has(root)) throw new Error('Something else is changing this project (an agent or a git action). Wait for it to finish.');
  busy.add(root);
  return () => busy.delete(root);
}

export async function exclusive<T>(root: string, fn: () => Promise<T>): Promise<T> {
  const unlock = lockRepo(root);
  try {
    return await fn();
  } finally {
    unlock();
  }
}
