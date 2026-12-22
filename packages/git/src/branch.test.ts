import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { branchList, createBranch, fetchBranches, switchBranch } from './branch';
import { lockRepo } from './write';

let dir: string;
let repo: string; // yours, on main
let other: string; // a teammate
const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
const write = (file: string, text: string, cwd = repo) => writeFileSync(join(cwd, file), text);
const read = (file: string) => readFileSync(join(repo, file), 'utf8');
const on = () => sh(repo, 'rev-parse', '--abbrev-ref', 'HEAD');
const main = { name: 'main', remote: false };
const originMain = { name: 'origin/main', remote: true };
function commit(cwd: string, file: string, text: string) {
  write(file, text, cwd);
  sh(cwd, 'add', '-f', file);
  sh(cwd, 'commit', '-q', '-m', `Change ${file}`);
}
/** A local branch where `file` has other content; leaves you on main. */
function branchWith(name: string, file: string, text: string) {
  sh(repo, 'checkout', '-q', '-b', name);
  commit(repo, file, text);
  sh(repo, 'checkout', '-q', 'main');
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'kaizen-branch-')));
  const origin = join(dir, 'origin.git');
  [other, repo] = [join(dir, 'other'), join(dir, 'repo')];
  sh(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  const clone = (to: string) => {
    sh(dir, 'clone', '-q', origin, to);
    for (const [k, v] of [['user.name', 'Test'], ['user.email', 't@example.com'], ['commit.gpgsign', 'false']]) sh(to, 'config', k!, v!);
  };
  clone(other);
  sh(other, 'checkout', '-q', '-B', 'main');
  commit(other, '.gitignore', '.env\n');
  commit(other, 'a.txt', 'one\n');
  sh(other, 'push', '-q', 'origin', 'main');
  clone(repo);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('switching branches', () => {
  it('carries uncommitted changes along', async () => {
    branchWith('feature', 'b.txt', 'bee\n');
    write('a.txt', 'edited\n');
    write('new.txt', 'new\n');
    expect(await switchBranch(repo, { name: 'feature', remote: false })).toEqual({ branch: 'feature', stale: false });
    expect([on(), read('a.txt'), read('new.txt'), read('b.txt')]).toEqual(['feature', 'edited\n', 'new\n', 'bee\n']);
  });

  it.each([
    ['uncommitted changes', 'a.txt', /uncommitted changes clash with feature[^]*• a\.txt/],
    ['untracked files', 'new.txt', /overwrite files that aren't in git[^]*• new\.txt/],
    ['ignored files', '.env', /overwrite files that aren't in git[^]*• \.env/],
  ])('refuses, changing nothing, when %s would be lost', async (_, file, message) => {
    branchWith('feature', file, 'theirs\n');
    write(file, 'mine\n');
    await expect(switchBranch(repo, { name: 'feature', remote: false })).rejects.toThrow(message);
    expect([on(), read(file)]).toEqual(['main', 'mine\n']);
  });

  it('makes a tracking copy of a remote branch, at its latest commit', async () => {
    sh(other, 'checkout', '-q', '-b', 'team/work');
    sh(other, 'push', '-q', 'origin', 'team/work');
    expect((await branchList(repo))!.branches.some((b) => b.short === 'team/work')).toBe(false);
    await fetchBranches(repo);
    expect((await branchList(repo))!.branches).toContainEqual(expect.objectContaining({ name: 'origin/team/work', short: 'team/work', remote: true, hasLocal: false }));
    commit(other, 'late.txt', 'late\n');
    sh(other, 'push', '-q', 'origin', 'team/work');

    expect(await switchBranch(repo, { name: 'origin/team/work', remote: true })).toEqual({ branch: 'team/work', stale: false });
    expect(existsSync(join(repo, 'late.txt'))).toBe(true);
    expect(sh(repo, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('origin/team/work');
    await expect(switchBranch(repo, originMain)).rejects.toThrow('already have a local branch called main');
  });

  it('uses the last fetched copy, and says so, when the remote is unreachable', async () => {
    sh(other, 'push', '-q', 'origin', 'main:shared');
    await fetchBranches(repo);
    sh(repo, 'remote', 'set-url', 'origin', join(dir, 'nowhere'));
    expect(await switchBranch(repo, { name: 'origin/shared', remote: true })).toEqual({ branch: 'shared', stale: true });
  });

  it('refuses mid-merge, while something else is changing the project, and for unknown branches', async () => {
    branchWith('feature', 'b.txt', 'bee\n');
    const feature = { name: 'feature', remote: false };
    const unlock = lockRepo(repo);
    await expect(switchBranch(repo, feature)).rejects.toThrow('Something else is changing this project');
    unlock();
    writeFileSync(join(repo, '.git', 'MERGE_HEAD'), sh(repo, 'rev-parse', 'feature'));
    await expect(switchBranch(repo, feature)).rejects.toThrow('A merge is in progress');
    rmSync(join(repo, '.git', 'MERGE_HEAD'));
    await expect(switchBranch(repo, { name: 'nope', remote: false })).rejects.toThrow('no branch called nope');
    await expect(switchBranch(repo, { name: '--detach', remote: false })).rejects.toThrow('Invalid ref');
    expect(on()).toBe('main');
  });

  it('names the folder when the branch is open in another worktree', async () => {
    branchWith('feature', 'b.txt', 'bee\n');
    sh(repo, 'worktree', 'add', '-q', join(dir, 'wt'), 'feature');
    await expect(switchBranch(repo, { name: 'feature', remote: false })).rejects.toThrow(/another folder: .*wt/);
  });

  it("won't strand commits that are on no branch, but can save them to one", async () => {
    sh(repo, 'checkout', '-q', '--detach');
    commit(repo, 'loose.txt', 'loose\n');
    expect(await branchList(repo)).toMatchObject({ current: null, detachedAt: sh(repo, 'rev-parse', 'HEAD') });
    await expect(switchBranch(repo, main)).rejects.toThrow("aren't on one either");
    await expect(createBranch(repo, { name: 'x', base: main, switchTo: true })).rejects.toThrow("aren't on one either");
    await createBranch(repo, { name: 'saved', base: null, switchTo: true });
    expect([on(), read('loose.txt')]).toEqual(['saved', 'loose\n']);
    await switchBranch(repo, main);
  });

  it('counts as switched when only a hook failed', async () => {
    branchWith('feature', 'b.txt', 'bee\n');
    const hook = join(repo, '.git', 'hooks', 'post-checkout');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o755);
    expect((await switchBranch(repo, { name: 'feature', remote: false })).branch).toBe('feature');
  });
});

describe('creating branches', () => {
  it('starts from the latest remote base, carries changes, and tracks nothing', async () => {
    commit(other, 'late.txt', 'late\n');
    sh(other, 'push', '-q', 'origin', 'main');
    write('a.txt', 'edited\n');
    expect((await branchList(repo))!.defaultBase).toEqual(originMain);
    await createBranch(repo, { name: 'feat/login', base: originMain, switchTo: true });
    expect([on(), read('late.txt'), read('a.txt')]).toEqual(['feat/login', 'late\n', 'edited\n']);
    expect(() => sh(repo, 'rev-parse', '@{upstream}')).toThrow();
    expect(sh(other, 'ls-remote', '--heads', 'origin')).not.toContain('feat/login'); // nothing pushed
  });

  it('can stay where you are, and bases on the branch you choose', async () => {
    branchWith('feature', 'b.txt', 'bee\n');
    await createBranch(repo, { name: 'from-feature', base: { name: 'feature', remote: false }, switchTo: false });
    expect(on()).toBe('main');
    expect(sh(repo, 'rev-parse', 'from-feature')).toBe(sh(repo, 'rev-parse', 'feature'));
  });

  it("doesn't leave a branch behind when the switch is refused", async () => {
    branchWith('feature', 'a.txt', 'theirs\n');
    write('a.txt', 'mine\n');
    await expect(createBranch(repo, { name: 'x', base: { name: 'feature', remote: false }, switchTo: true })).rejects.toThrow('clash');
    expect(sh(repo, 'branch', '--list', 'x')).toBe('');
    expect([on(), read('a.txt')]).toEqual(['main', 'mine\n']);
  });

  it('refuses bad and taken names, and a remote base it cannot fetch', async () => {
    const create = (name: string, base = main) => createBranch(repo, { name, base, switchTo: true });
    for (const bad of ['', '-f', 'a b', 'a..b', 'x.lock', '/x', 'x/', 'HEAD', '@{-1}']) await expect(create(bad)).rejects.toThrow("isn't a valid branch name");
    await expect(create('main')).rejects.toThrow('already a branch called main');
    sh(other, 'push', '-q', 'origin', 'main:taken');
    await fetchBranches(repo);
    await expect(create('taken')).rejects.toThrow('already exists on origin');
    sh(repo, 'remote', 'set-url', 'origin', join(dir, 'nowhere'));
    await expect(create('offline', originMain)).rejects.toThrow('base it on a local branch');
    expect(on()).toBe('main');
  });
});
