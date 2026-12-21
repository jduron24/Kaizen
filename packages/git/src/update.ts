/**
 * The one place Kaizen changes a repository: bring the main branch into the branch you're on, and undo that.
 * Everything else goes through the read-only `git()` in git.ts.
 *
 * Nothing here takes a git command or a target from the caller. It never pushes, never rebases, and never
 * leaves a half-finished merge: conflicts are found in memory (`merge-tree`) before any file is touched.
 */
import { existsSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { ExecError, run } from './exec';
import { assertHash, assertRef, git, tryGit } from './git';
import { repoRoot } from './summary';

export interface UpdateStatus {
  /** Current branch; null when HEAD is detached. */
  branch: string | null;
  /** Main branch name ("main", "master", …); null if none was found. */
  base: string | null;
  onBase: boolean;
  /** Commits on the main branch that this branch lacks, as of the last fetch. */
  behind: number;
  /** Why updating isn't possible right now. */
  blocked: string | null;
}

export type UpdatePlan =
  | { state: 'up-to-date'; branch: string; base: string }
  | { state: 'conflicts'; branch: string; base: string; commits: number; files: string[] }
  /** Safe to merge. `head` and `target` pin exactly what was checked. */
  | { state: 'ready'; branch: string; base: string; commits: number; head: string; target: string };

/** Enough to undo an update later. */
export interface AppliedUpdate {
  branch: string;
  base: string;
  before: string;
  after: string;
}

interface Base {
  name: string;
  ref: string;
  remote: boolean;
}

const ENV = {
  GIT_TERMINAL_PROMPT: '0',
  SSH_ASKPASS_REQUIRE: 'never',
  GIT_EDITOR: 'true',
  GIT_MERGE_AUTOEDIT: 'no',
  LC_ALL: 'C',
};

/** Private on purpose: callers get the operations below, never raw git. */
function gitWrite(cwd: string, args: string[], timeoutMs: number): Promise<string> {
  return run('git', ['-c', 'core.quotepath=off', '-c', 'color.ui=never', '-C', cwd, ...args], { timeoutMs, env: ENV });
}

async function rootOf(path: string): Promise<string> {
  const root = await repoRoot(path);
  if (!root) throw new Error('Not a git repository');
  return root;
}

const currentBranch = async (root: string) => (await tryGit(root, ['symbolic-ref', '--short', '-q', 'HEAD'])) || null;
const resolveRef = async (root: string, ref: string) => (await tryGit(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])) || null;

/** The main branch: what origin calls its default, else main/master on origin, else a local main/master. */
async function findBase(root: string): Promise<Base | null> {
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

const countBehind = async (root: string, target: string) => Number(await tryGit(root, ['rev-list', '--count', `HEAD..${target}`])) || 0;

async function blockedReason(root: string): Promise<string | null> {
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
  // Untracked files don't block: git never overwrites them.
  const changed = await git(root, ['status', '--porcelain=v1', '--untracked-files=no']);
  return changed.trim() ? 'Commit or stash your changes first.' : null;
}

/** Quick and local: no network, changes nothing. */
export async function updateStatus(path: string): Promise<UpdateStatus | null> {
  const root = await repoRoot(path);
  if (!root) return null;
  const [branch, base] = await Promise.all([currentBranch(root), findBase(root)]);
  const onBase = Boolean(base && branch === base.name);
  if (!base || !branch || onBase || !(await resolveRef(root, 'HEAD'))) {
    return { branch, base: base?.name ?? null, onBase, behind: 0, blocked: null };
  }
  const [behind, blocked] = await Promise.all([countBehind(root, base.ref), blockedReason(root)]);
  return { branch, base: base.name, onBase, behind, blocked };
}

async function readyBranch(root: string): Promise<{ branch: string; base: Base; head: string }> {
  const [branch, base, head] = await Promise.all([currentBranch(root), findBase(root), resolveRef(root, 'HEAD')]);
  if (!branch) throw new Error("You're not on a branch. Switch to one first.");
  if (!base) throw new Error("Couldn't find a main or master branch.");
  if (!head) throw new Error('This branch has no commits yet.');
  if (branch === base.name) throw new Error(`You're already on ${base.name}.`);
  const blocked = await blockedReason(root);
  if (blocked) throw new Error(blocked);
  return { branch, base, head };
}

/** Merge in memory. Returns the merged tree, or the files that conflict. */
async function trialMerge(root: string, head: string, target: string): Promise<{ tree: string } | { files: string[] }> {
  const args = ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', head, target];
  let clean = true;
  const out = await gitWrite(root, args, 60_000).catch(async (err: unknown) => {
    if (!(err instanceof ExecError) || err.code !== 1) throw err;
    clean = false;
    return run('git', ['-C', root, ...args], { timeoutMs: 60_000, env: ENV, okCodes: [1] });
  });
  const [tree = '', ...files] = out.split('\0').filter(Boolean);
  return clean ? { tree: assertHash(tree.trim()) } : { files: [...new Set(files)] };
}

/** Fetch the latest main branch and test the merge. Your files and branch are untouched. */
export async function prepareUpdate(path: string): Promise<UpdatePlan> {
  const root = await rootOf(path);
  const { branch, base, head } = await readyBranch(root);
  if (base.remote) {
    try {
      await gitWrite(
        root,
        ['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--no-auto-maintenance', 'origin', `+refs/heads/${base.name}:${base.ref}`],
        60_000,
      );
    } catch (err) {
      const why = err instanceof Error ? err.message.split('\n').filter(Boolean).at(-1) : '';
      throw new Error(`Couldn't get the latest ${base.name} from origin. Check your connection and git login.${why ? ` (${why.slice(0, 200)})` : ''}`);
    }
  }
  const target = await resolveRef(root, base.ref);
  if (!target) throw new Error(`Couldn't read ${base.name}.`);
  const commits = await countBehind(root, target);
  if (commits === 0) return { state: 'up-to-date', branch, base: base.name };
  const trial = await trialMerge(root, head, target);
  if ('files' in trial) return { state: 'conflicts', branch, base: base.name, commits, files: trial.files };
  return { state: 'ready', branch, base: base.name, commits, head, target };
}

const exists = (p: string) => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

/** Git protects untracked files, but silently replaces *ignored* ones (say, a local .env that main now tracks). */
async function assertNothingOverwritten(root: string, head: string, tree: string): Promise<void> {
  const list = async (filter: string) =>
    (await git(root, ['diff', '--no-renames', '--name-only', '-z', `--diff-filter=${filter}`, head, tree])).split('\0').filter(Boolean);
  const [added, deleted] = await Promise.all([list('A'), list('D')]);
  const gone = new Set(deleted.map((f) => f.toLowerCase())); // case-only renames on case-insensitive disks
  const clash = added.filter((f) => !gone.has(f.toLowerCase()) && exists(join(root, f)));
  if (clash.length) {
    throw new Error(`This would overwrite files that aren't in git: ${clash.slice(0, 5).join(', ')}${clash.length > 5 ? '…' : ''}. Move them first.`);
  }
}

const busy = new Set<string>();
async function exclusive<T>(root: string, fn: () => Promise<T>): Promise<T> {
  if (busy.has(root)) throw new Error('Kaizen is already updating this repository.');
  busy.add(root);
  try {
    return await fn();
  } finally {
    busy.delete(root);
  }
}

/** Do the merge that `prepareUpdate` checked. Refuses if anything moved since. */
export async function applyUpdate(path: string, plan: { branch: string; head: string; target: string }): Promise<AppliedUpdate> {
  const root = await rootOf(path);
  return exclusive(root, async () => {
    const { branch, base, head } = await readyBranch(root);
    const target = await resolveRef(root, base.ref);
    if (!target || branch !== plan.branch || head !== plan.head || target !== plan.target) {
      throw new Error('The branch changed since it was checked. Check again.');
    }
    const trial = await trialMerge(root, head, target);
    if ('files' in trial) throw new Error('This now has conflicts. Check again.');
    await assertNothingOverwritten(root, head, trial.tree);
    try {
      // Explicit flags so user config (merge.ff, autostash, …) can't change what this does. Hooks still run.
      await gitWrite(root, ['merge', '--ff', '--commit', '--no-squash', '--no-autostash', '--no-edit', '-m', `Merge branch '${base.name}' into ${branch}`, target], 5 * 60_000);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      const gitDir = await tryGit(root, ['rev-parse', '--absolute-git-dir']);
      if (gitDir && existsSync(join(gitDir, 'MERGE_HEAD'))) await gitWrite(root, ['merge', '--abort'], 60_000).catch(() => {});
      const restored = (await resolveRef(root, 'HEAD')) === head && (await blockedReason(root).catch(() => 'unknown')) === null;
      throw new Error(
        `${restored ? 'The merge failed, so it was cancelled and your branch is as it was.' : 'The merge failed and could not be fully cancelled. Check this repository in your terminal.'}\n${why.slice(0, 600)}`,
      );
    }
    const after = await resolveRef(root, 'HEAD');
    if (!after) throw new Error("Couldn't read the merged commit.");
    return { branch, base: base.name, before: head, after };
  });
}

async function undoProblem(root: string, u: AppliedUpdate): Promise<string | null> {
  const [branch, head] = await Promise.all([currentBranch(root), resolveRef(root, 'HEAD')]);
  if (branch !== u.branch || head !== u.after) return "The branch has changed since the update, so it can't be undone here.";
  // Undoing something already pushed would leave the branch out of step with origin.
  const base = await findBase(root);
  const upstream = await tryGit(root, ['rev-parse', '--symbolic-full-name', `${assertRef(branch)}@{upstream}`]);
  for (const ref of new Set([upstream, `refs/remotes/origin/${branch}`])) {
    if (!ref || ref === base?.ref) continue;
    const tip = await resolveRef(root, ref);
    if (tip && Number(await tryGit(root, ['rev-list', '--count', `${tip}..${u.after}`])) === 0) return "The update was already pushed, so it can't be undone here.";
  }
  return blockedReason(root);
}

export async function canUndoUpdate(path: string, u: AppliedUpdate): Promise<boolean> {
  const root = await repoRoot(path);
  return Boolean(root) && (await undoProblem(root!, u)) === null;
}

/** Move the branch back to where it was before the update. */
export async function undoUpdate(path: string, u: AppliedUpdate): Promise<void> {
  const root = await rootOf(path);
  await exclusive(root, async () => {
    const problem = await undoProblem(root, u);
    if (problem) throw new Error(problem);
    // --keep refuses, rather than discards, if a file has local changes.
    await gitWrite(root, ['reset', '--keep', assertHash(u.before)], 60_000);
  });
}
