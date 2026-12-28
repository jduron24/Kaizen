/**
 * Create and switch branches. Never forces, stashes, deletes or pushes. Uncommitted changes come along when git
 * can carry them; when it can't, it refuses before touching anything and we say which files are in the way.
 */
import { assertRef, git, tryGit } from './git';
import { branches } from './repo';
import { repoRoot } from './summary';
import { currentBranch, exclusive, fetchBranch, findBase, gitWrite, operationInProgress, resolveRef, rootOf } from './write';

export interface BranchRef {
  /** `feature`, or with the remote in front for a remote one: `origin/feature`. */
  name: string;
  remote: boolean;
}

export interface BranchChoice extends BranchRef {
  /** The name without the remote. */
  short: string;
  current: boolean;
  /** Remote branches only: you already have a local branch with this name. */
  hasLocal: boolean;
  date: string;
  subject: string;
}

export interface BranchList {
  /** Null when HEAD is detached. */
  current: string | null;
  /** The commit you're on, when it isn't a branch. */
  detachedAt: string | null;
  /** What a new branch starts from unless you choose: the main branch, from origin if possible. */
  defaultBase: BranchRef | null;
  /** Most recently committed first. Remote ones are as of the last fetch. */
  branches: BranchChoice[];
}

export interface SwitchResult {
  branch: string;
  /** The remote couldn't be reached, so this is the branch as of the last fetch. */
  stale: boolean;
}

// Hooks (post-checkout) can install dependencies and the like.
const SWITCH_TIMEOUT_MS = 5 * 60_000;

async function remotes(root: string): Promise<string[]> {
  const out = (await tryGit(root, ['remote', '-v'])) ?? '';
  return [...new Set(out.split('\n').map((l) => l.split('\t')[0]!).filter(Boolean))];
}

/** `origin/a/b` → origin + a/b. Remote names may contain slashes themselves, so match the longest. */
function splitRemote(name: string, known: string[]): { remote: string; short: string } | null {
  const remote = known.filter((r) => name.startsWith(`${r}/`)).sort((a, b) => b.length - a.length)[0];
  return remote ? { remote, short: name.slice(remote.length + 1) } : null;
}

const refOf = (b: BranchRef) => `refs/${b.remote ? 'remotes' : 'heads'}/${assertRef(b.name)}`;

/** Quick and local: no network. Null if this isn't a git repository with commits. */
export async function branchList(path: string): Promise<BranchList | null> {
  const root = await repoRoot(path);
  if (!root) return null;
  const [all, current, head, base, known] = await Promise.all([branches(root), currentBranch(root), resolveRef(root, 'HEAD'), findBase(root), remotes(root)]);
  if (!head) return null;
  const locals = new Set(all.filter((b) => !b.remote).map((b) => b.name));
  return {
    current,
    detachedAt: current ? null : head,
    defaultBase: base && { name: base.remote ? `origin/${base.name}` : base.name, remote: base.remote },
    branches: all.flatMap((b) => {
      const short = b.remote ? splitRemote(b.name, known)?.short : b.name;
      if (!short) return []; // left over from a remote that was removed
      return [{ name: b.name, remote: b.remote, short, current: b.current, hasLocal: b.remote && locals.has(short), date: b.date, subject: b.subject }];
    }),
  };
}

/** Ask every remote for new branches. Only moves remote-tracking refs. */
export async function fetchBranches(path: string): Promise<void> {
  const root = await rootOf(path);
  await gitWrite(root, ['fetch', '--quiet', '--all', '--no-tags', '--no-recurse-submodules', '--no-auto-maintenance'], 60_000).catch((err: Error) => {
    throw new Error(`Couldn't get the latest branches. Check your connection and git login. (${err.message.split('\n').filter(Boolean).at(-1)?.slice(0, 200)})`);
  });
}

async function assertCanSwitch(root: string): Promise<void> {
  const op = await operationInProgress(root);
  if (op) throw new Error(op);
}

/** Leaving a detached HEAD would strand commits that no branch or tag contains. */
async function assertNothingStranded(root: string): Promise<void> {
  if (await currentBranch(root)) return;
  const safe = await git(root, ['for-each-ref', '--count=1', '--contains=HEAD', '--format=%(refname)']);
  if (!safe.trim()) throw new Error("You're not on a branch, and your latest commits aren't on one either. Create a branch from the current commit first, so they aren't lost.");
}

function explain(err: unknown, target: string): Error {
  const text = err instanceof Error ? err.message : String(err);
  const files = text.split('\n').filter((l) => l.startsWith('\t')).map((l) => l.trim());
  const list = files.slice(0, 10).map((f) => `• ${f}`).join('\n') + (files.length > 10 ? `\n• and ${files.length - 10} more` : '');
  if (/local changes to the following files|not uptodate/i.test(text)) {
    return new Error(`Your uncommitted changes clash with ${target}. Commit them first. Nothing was changed.\n${list}`.trim());
  }
  if (/untracked working tree files|lose untracked files/i.test(text)) {
    return new Error(`${target} would overwrite files that aren't in git. Move them first. Nothing was changed.\n${list}`.trim());
  }
  const elsewhere = /(?:already used by|already checked out at) (?:worktree at )?'([^']+)'/.exec(text);
  if (elsewhere) return new Error(`${target} is already open in another folder: ${elsewhere[1]}`);
  return new Error(`Couldn't switch to ${target}. ${text.slice(0, 600)}`);
}

/** `git switch`, as strict as it gets. All or nothing. */
async function gitSwitch(root: string, target: string, args: string[]): Promise<void> {
  try {
    // --no-overwrite-ignore: by default git silently replaces ignored files, such as a local .env.
    await gitWrite(root, ['switch', '--quiet', '--no-guess', '--no-overwrite-ignore', '--no-recurse-submodules', ...args], SWITCH_TIMEOUT_MS);
  } catch (err) {
    // A failing post-checkout hook makes git report an error after it has switched.
    if ((await currentBranch(root)) !== target) throw explain(err, target);
  }
}

/** Switch to a local branch, or make a local copy of a remote one that tracks it. */
export async function switchBranch(path: string, to: BranchRef): Promise<SwitchResult> {
  const root = await rootOf(path);
  const ref = refOf(to);
  return exclusive(root, async () => {
    await assertCanSwitch(root);
    await assertNothingStranded(root);
    if (!to.remote) {
      if (!(await resolveRef(root, ref))) throw new Error(`There is no branch called ${to.name}.`);
      if ((await currentBranch(root)) !== to.name) await gitSwitch(root, to.name, [to.name]);
      return { branch: to.name, stale: false };
    }
    const { short, stale } = await remoteBranch(root, to.name);
    await gitSwitch(root, short, ['--track', '-c', short, ref]);
    return { branch: short, stale };
  });
}

/** Get a remote branch ready to be copied to a local one of the same name. */
export async function remoteBranch(root: string, name: string): Promise<{ short: string; ref: string; stale: boolean }> {
  const ref = refOf({ name, remote: true });
  const from = splitRemote(name, await remotes(root));
  if (!from) throw new Error(`There is no remote for ${name}.`);
  if (await resolveRef(root, `refs/heads/${from.short}`)) throw new Error(`You already have a local branch called ${from.short}. Pick that one.`);
  const stale = await fetchBranch(root, from.remote, from.short).then(
    () => false,
    () => true,
  );
  if (!(await resolveRef(root, ref))) throw new Error(`There is no branch called ${name}.`);
  return { short: from.short, ref, stale };
}

/** Check that `name` is free, and find the commit it would start from. */
export async function newBranchStart(root: string, rawName: string, base: BranchRef | null): Promise<{ name: string; start: string }> {
  const name = assertName(rawName);
  const ref = base ? refOf(base) : 'HEAD';
  await gitWrite(root, ['check-ref-format', '--branch', name], 10_000).catch(() => {
    throw new Error(INVALID_NAME);
  });
  if (await resolveRef(root, `refs/heads/${name}`)) throw new Error(`There is already a branch called ${name}.`);
  const known = await remotes(root);
  for (const r of known) {
    if (await resolveRef(root, `refs/remotes/${r}/${name}`)) throw new Error(`${name} already exists on ${r}. Switch to it instead, or pick another name.`);
  }
  if (base?.remote) {
    const from = splitRemote(base.name, known);
    if (!from) throw new Error(`There is no remote for ${base.name}.`);
    await fetchBranch(root, from.remote, from.short).catch((err: Error) => {
      throw new Error(`${err.message} To work offline, base it on a local branch.`);
    });
  }
  // Pin the commit, so nothing is left for git to guess.
  const start = await resolveRef(root, ref);
  if (!start) throw new Error(base ? `There is no branch called ${base.name}.` : 'This repository has no commits yet.');
  return { name, start };
}

/** Create a branch from `base` (null: the commit you're on). A remote base is fetched first. It tracks nothing until you push it. */
export async function createBranch(path: string, opts: { name: string; base: BranchRef | null; switchTo: boolean }): Promise<{ branch: string }> {
  const root = await rootOf(path);
  const { base, switchTo } = opts;
  return exclusive(root, async () => {
    if (switchTo) {
      await assertCanSwitch(root);
      if (base) await assertNothingStranded(root);
    }
    const { name, start } = await newBranchStart(root, opts.name, base);
    if (switchTo) await gitSwitch(root, name, ['--no-track', '-c', name, start]);
    else await gitWrite(root, ['branch', '--no-track', name, start], 30_000);
    return { branch: name };
  });
}

const INVALID_NAME = "That isn't a valid branch name.";
function assertName(name: unknown): string {
  try {
    const n = assertRef(name);
    if (n !== 'HEAD') return n;
  } catch {
    // fall through
  }
  throw new Error(INVALID_NAME);
}
