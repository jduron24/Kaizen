import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyUpdate, canUndoUpdate, prepareUpdate, undoUpdate, updateStatus, type UpdatePlan } from './update';

let dir: string;
let repo: string; // yours, on branch "feature"
let other: string; // a teammate who pushes to main
const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
const write = (cwd: string, file: string, text: string) => writeFileSync(join(cwd, file), text);
const read = (file: string) => readFileSync(join(repo, file), 'utf8');
const head = () => sh(repo, 'rev-parse', 'HEAD');
function commit(cwd: string, file: string, text: string) {
  write(cwd, file, text);
  sh(cwd, 'add', '-f', file);
  sh(cwd, 'commit', '-q', '-m', `Change ${file}`);
}
function pushMain(file: string, text: string) {
  commit(other, file, text);
  sh(other, 'push', '-q', 'origin', 'main');
}
async function ready() {
  const plan = await prepareUpdate(repo);
  expect(plan.state).toBe('ready');
  return plan as Extract<UpdatePlan, { state: 'ready' }>;
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'kaizen-update-')));
  const origin = join(dir, 'origin.git');
  other = join(dir, 'other');
  repo = join(dir, 'repo');
  sh(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  const identify = (cwd: string) => {
    sh(cwd, 'config', 'user.name', 'Test');
    sh(cwd, 'config', 'user.email', 't@example.com');
    sh(cwd, 'config', 'commit.gpgsign', 'false');
  };
  sh(dir, 'clone', '-q', origin, other);
  identify(other);
  sh(other, 'checkout', '-q', '-B', 'main');
  write(other, '.gitignore', '.env\n');
  sh(other, 'add', '.');
  pushMain('a.txt', 'one\n');
  sh(dir, 'clone', '-q', origin, repo);
  identify(repo);
  sh(repo, 'checkout', '-q', '-b', 'feature');
  commit(repo, 'mine.txt', 'mine\n');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('update from main', () => {
  it('fetches, merges, and can be undone', async () => {
    pushMain('b.txt', 'bee\n');
    expect(await updateStatus(repo)).toEqual({ branch: 'feature', base: 'main', onBase: false, behind: 0, blocked: null }); // not fetched yet
    const before = head();
    const plan = await ready();
    expect(plan.commits).toBe(1);
    expect(head()).toBe(before);
    expect(existsSync(join(repo, 'b.txt'))).toBe(false); // checking touches nothing
    expect((await updateStatus(repo))!.behind).toBe(1);

    const applied = await applyUpdate(repo, plan);
    expect(read('b.txt')).toBe('bee\n');
    expect(read('mine.txt')).toBe('mine\n');
    expect(sh(repo, 'log', '-1', '--format=%s')).toBe("Merge branch 'main' into feature");
    expect(await prepareUpdate(repo)).toMatchObject({ state: 'up-to-date' });
    expect(sh(repo, 'ls-remote', 'origin')).not.toContain('feature'); // never pushed

    expect(await canUndoUpdate(repo, applied)).toBe(true);
    await undoUpdate(repo, applied);
    expect(head()).toBe(before);
    expect(existsSync(join(repo, 'b.txt'))).toBe(false);
    expect(sh(repo, 'status', '--porcelain')).toBe('');
  });

  it('reports conflicts without touching anything', async () => {
    commit(repo, 'a.txt', 'my version\n');
    pushMain('a.txt', 'their version\n');
    const before = head();
    expect(await prepareUpdate(repo)).toEqual({ state: 'conflicts', branch: 'feature', base: 'main', commits: 1, files: ['a.txt'] });
    expect(head()).toBe(before);
    expect(read('a.txt')).toBe('my version\n');
    expect(sh(repo, 'status', '--porcelain')).toBe('');
  });

  it('refuses with uncommitted changes, but allows untracked files', async () => {
    pushMain('b.txt', 'bee\n');
    write(repo, 'scratch.txt', 'untracked\n');
    const plan = await ready();
    write(repo, 'a.txt', 'edited\n');
    expect((await updateStatus(repo))!.blocked).toMatch(/Commit or stash/);
    await expect(applyUpdate(repo, plan)).rejects.toThrow('Commit or stash');
    expect(read('a.txt')).toBe('edited\n');
  });

  it('refuses to overwrite files git does not track, including ignored ones', async () => {
    write(repo, '.env', 'SECRET=mine\n');
    pushMain('.env', 'SECRET=theirs\n');
    await expect(applyUpdate(repo, await ready())).rejects.toThrow(/overwrite files that aren't in git: \.env/);
    expect(read('.env')).toBe('SECRET=mine\n');
  });

  it('refuses if the branch moved or was switched after checking', async () => {
    pushMain('b.txt', 'bee\n');
    const plan = await ready();
    commit(repo, 'mine.txt', 'newer\n');
    await expect(applyUpdate(repo, plan)).rejects.toThrow('changed since it was checked');
    const plan2 = await ready();
    sh(repo, 'checkout', '-q', '-b', 'another');
    await expect(applyUpdate(repo, plan2)).rejects.toThrow('changed since it was checked');
  });

  it('cancels cleanly when a hook rejects the merge', async () => {
    pushMain('b.txt', 'bee\n');
    const hook = join(repo, '.git', 'hooks', 'pre-merge-commit');
    writeFileSync(hook, '#!/bin/sh\necho "lint failed" >&2\nexit 1\n');
    chmodSync(hook, 0o755);
    const before = head();
    await expect(applyUpdate(repo, await ready())).rejects.toThrow(/your branch is as it was[\s\S]*lint failed/);
    expect(head()).toBe(before);
    expect(sh(repo, 'status', '--porcelain')).toBe('');
    expect(existsSync(join(repo, '.git', 'MERGE_HEAD'))).toBe(false);
  });

  it('only undoes while the branch is unchanged and unpushed', async () => {
    pushMain('b.txt', 'bee\n');
    const applied = await applyUpdate(repo, await ready());
    sh(repo, 'push', '-q', '-u', 'origin', 'feature');
    await expect(undoUpdate(repo, applied)).rejects.toThrow('already pushed');
    commit(repo, 'mine.txt', 'later\n');
    await expect(undoUpdate(repo, applied)).rejects.toThrow('changed since the update');
    expect(read('mine.txt')).toBe('later\n');
  });

  it('fast-forwards a branch with no commits of its own, whatever merge.ff says, and undoes it', async () => {
    sh(repo, 'checkout', '-q', '-b', 'fresh', 'origin/main'); // tracks origin/main
    sh(repo, 'config', 'merge.ff', 'false');
    pushMain('b.txt', 'bee\n');
    const before = head();
    const applied = await applyUpdate(repo, await ready());
    expect(applied.after).toBe(sh(other, 'rev-parse', 'HEAD'));
    await undoUpdate(repo, applied);
    expect(head()).toBe(before);
  });

  it('explains being offline, on main, or without a branch', async () => {
    sh(repo, 'remote', 'set-url', 'origin', join(dir, 'gone.git'));
    await expect(prepareUpdate(repo)).rejects.toThrow("Couldn't get the latest main");
    sh(repo, 'checkout', '-q', 'main');
    expect(await updateStatus(repo)).toMatchObject({ onBase: true });
    await expect(prepareUpdate(repo)).rejects.toThrow('already on main');
    sh(repo, 'checkout', '-q', '--detach');
    await expect(prepareUpdate(repo)).rejects.toThrow('not on a branch');
    expect(await updateStatus(dir)).toBeNull();
  });

  it('works with a local master and no remote', async () => {
    const local = join(dir, 'local');
    sh(dir, 'init', '-q', '-b', 'master', local);
    sh(local, 'config', 'user.name', 'Test');
    sh(local, 'config', 'user.email', 't@example.com');
    commit(local, 'a.txt', '1\n');
    sh(local, 'checkout', '-q', '-b', 'feature');
    sh(local, 'checkout', '-q', 'master');
    commit(local, 'b.txt', '2\n');
    sh(local, 'checkout', '-q', 'feature');
    expect(await updateStatus(local)).toMatchObject({ base: 'master', behind: 1 });
    expect(await prepareUpdate(local)).toMatchObject({ state: 'ready', base: 'master' });
  });
});
