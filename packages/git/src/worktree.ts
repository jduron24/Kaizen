/**
 * Worktrees: more folders on the same repository, each on its own branch. Lists them and adds new ones.
 * Adding one never touches the folder you're in, so it's safe while an agent works there.
 */
import { existsSync } from 'node:fs';
import { newBranchStart, remoteBranch, type BranchRef } from './branch';
import { assertRef, git, tryGit } from './git';
import { currentBranch, exclusive, gitWrite, resolveRef, rootOf } from './write';

export interface Worktree {
  path: string;
  /** Null when it isn't on a branch. */
  branch: string | null;
  /** The folder the repository was cloned or created in. */
  main: boolean;
}

export type WorktreeBranch =
  /** `base` null: the commit the main folder is on. A remote base is fetched first. */
  | { kind: 'new'; name: string; base: BranchRef | null }
  | { kind: 'existing'; name: string; remote: boolean };

/** Parse `git worktree list --porcelain -z`. Folders that were deleted by hand are left out. */
export function parseWorktrees(text: string): Worktree[] {
  return text
    .split('\0\0')
    .map((record) => record.split('\0').filter(Boolean))
    .filter((lines) => lines.length)
    .map((lines, i) => {
      const value = (key: string) => lines.find((l) => l === key || l.startsWith(`${key} `))?.slice(key.length + 1);
      return {
        path: value('worktree') ?? '',
        branch: value('branch')?.replace(/^refs\/heads\//, '') ?? null,
        main: i === 0,
        gone: value('prunable') !== undefined || value('bare') !== undefined,
      };
    })
    .filter((w) => w.path && !w.gone)
    .map(({ path, branch, main }) => ({ path, branch, main }));
}

/** Every folder on this repository, the main one first. */
export async function listWorktrees(path: string): Promise<Worktree[]> {
  return parseWorktrees(await git(path, ['worktree', 'list', '--porcelain', '-z']));
}

/** Make a folder with a branch checked out in it. `folderFor` gives its path from the branch's local name. */
export async function addWorktree(path: string, choice: WorktreeBranch, folderFor: (branch: string) => string): Promise<{ path: string; branch: string }> {
  const root = await rootOf(path);
  return exclusive(`${root}#worktrees`, async () => {
    let branch: string;
    let args: (folder: string) => string[];
    if (choice.kind === 'new') {
      const made = await newBranchStart(root, choice.name, choice.base);
      branch = made.name;
      args = (folder) => ['--no-track', '-b', branch, folder, made.start];
    } else if (choice.remote) {
      const from = await remoteBranch(root, choice.name);
      branch = from.short;
      args = (folder) => ['--track', '-b', branch, folder, from.ref];
    } else {
      branch = assertRef(choice.name);
      if (!(await resolveRef(root, `refs/heads/${branch}`))) throw new Error(`There is no branch called ${branch}.`);
      const open = (await listWorktrees(root)).find((w) => w.branch === branch);
      if (open) throw new Error(`${branch} is already open in another folder: ${open.path}`);
      args = (folder) => [folder, branch];
    }
    const folder = folderFor(branch);
    if (existsSync(folder)) throw new Error(`There is already something at ${folder}.`);
    try {
      await gitWrite(root, ['worktree', 'add', '--quiet', ...args(folder)], 5 * 60_000);
    } catch (err) {
      // A failing post-checkout hook makes git report an error after the worktree is made.
      const made = existsSync(folder) && (await tryGit(folder, ['rev-parse', '--show-toplevel'])) !== null && (await currentBranch(folder)) === branch;
      if (!made) throw new Error(`Couldn't make the worktree. ${(err instanceof Error ? err.message : String(err)).slice(0, 600)}`);
    }
    return { path: folder, branch };
  });
}
