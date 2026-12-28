import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { commitStaged, pushTarget, stageFiles } from './commit';
import { startSnapshot, takeTree, undoChanges } from './snapshot';
import { addWorktree, listWorktrees } from './worktree';
import { lockRepo } from './write';

let dir: string;
let repo: string;
const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
const folder = (branch: string) => join(dir, 'repo-worktrees', branch.replaceAll('/', '-'));
const fresh = (name: string, base: { name: string; remote: boolean } | null = null) => addWorktree(repo, { kind: 'new', name, base }, folder);

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'kaizen-worktree-')));
  const origin = join(dir, 'origin.git');
  repo = join(dir, 'repo');
  sh(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  sh(dir, 'init', '-q', '-b', 'main', repo);
  sh(repo, 'config', 'user.name', 'Test');
  sh(repo, 'config', 'user.email', 't@example.com');
  sh(repo, 'config', 'commit.gpgsign', 'false');
  sh(repo, 'remote', 'add', 'origin', origin);
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-q', '-m', 'First');
  sh(repo, 'push', '-q', '-u', 'origin', 'main');
  sh(repo, 'push', '-q', 'origin', 'main:theirs');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('worktrees', () => {
  it('makes one on a new branch while the main folder is busy and has changes', async () => {
    writeFileSync(join(repo, 'a.txt'), 'mine\n');
    const unlock = lockRepo(repo);
    expect(await fresh('feat/login', { name: 'origin/main', remote: true })).toEqual({ path: folder('feat/login'), branch: 'feat/login' });
    unlock();
    expect(readFileSync(join(folder('feat/login'), 'a.txt'), 'utf8')).toBe('one\n');
    expect(sh(repo, 'status', '--porcelain')).toBe('M a.txt');
    const list = [
      { path: repo, branch: 'main', main: true },
      { path: folder('feat/login'), branch: 'feat/login', main: false },
    ];
    expect(await listWorktrees(repo)).toEqual(list);
    expect(await listWorktrees(folder('feat/login'))).toEqual(list);
    expect(await pushTarget(folder('feat/login'))).toMatchObject({ branch: 'feat/login', published: false });
    rmSync(folder('feat/login'), { recursive: true });
    expect(await listWorktrees(repo)).toHaveLength(1);
  });

  it('opens existing branches, local and remote', async () => {
    sh(repo, 'branch', 'side');
    await addWorktree(repo, { kind: 'existing', name: 'side', remote: false }, folder);
    await addWorktree(repo, { kind: 'existing', name: 'origin/theirs', remote: true }, folder);
    expect((await listWorktrees(repo)).map((w) => w.branch)).toEqual(['main', 'side', 'theirs']);
    expect(sh(folder('theirs'), 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('origin/theirs');
  });

  it('refuses without leaving anything behind', async () => {
    await expect(addWorktree(repo, { kind: 'existing', name: 'main', remote: false }, folder)).rejects.toThrow('already open in another folder');
    await expect(fresh('main')).rejects.toThrow('already a branch called main');
    await expect(fresh('--force')).rejects.toThrow("isn't a valid branch name");
    mkdirSync(folder('taken'), { recursive: true });
    await expect(fresh('taken')).rejects.toThrow('already something at');
    expect(sh(repo, 'branch', '--format=%(refname:short)')).toBe('main');
  });

  it('keeps a worktree whose post-checkout hook fails', async () => {
    const hook = join(repo, '.git/hooks/post-checkout');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o755);
    expect((await fresh('hooked')).branch).toBe('hooked');
    expect(existsSync(folder('hooked'))).toBe(true);
  });

  it('lets two worktrees be changed at once, each with its own commit and undo', async () => {
    await fresh('one');
    await fresh('two');
    const unlock = lockRepo(folder('one'));
    const { snapshot, tree } = await startSnapshot(folder('one'), join(dir, 'snap'));
    writeFileSync(join(folder('one'), 'a.txt'), 'agent\n');
    writeFileSync(join(folder('two'), 'a.txt'), 'you\n');
    await stageFiles(folder('two'), ['a.txt']);
    expect(await commitStaged(folder('two'), 'Mine')).toMatchObject({ branch: 'two' });
    unlock();
    expect(await undoChanges(snapshot, tree, await takeTree(snapshot))).toEqual({ state: 'undone', files: 1 });
    expect(readFileSync(join(folder('one'), 'a.txt'), 'utf8')).toBe('one\n');
    expect(readFileSync(join(folder('two'), 'a.txt'), 'utf8')).toBe('you\n');
  });
});
