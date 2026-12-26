import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { commitStaged, pushBranch, pushTarget, stageFiles, unstageFiles } from './commit';
import { lockRepo } from './write';

let dir: string;
let origin: string;
let repo: string;
const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
const write = (file: string, text: string, cwd = repo) => writeFileSync(join(cwd, file), text);
const staged = () => sh(repo, 'diff', '--cached', '--name-only', '--no-renames').split('\n').filter(Boolean);
const on = (branch: string) => ({ branch, remote: 'origin' });
const identify = (cwd: string) => {
  sh(cwd, 'config', 'user.name', 'Test');
  sh(cwd, 'config', 'user.email', 't@example.com');
  sh(cwd, 'config', 'commit.gpgsign', 'false');
};

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'kaizen-commit-')));
  origin = join(dir, 'origin.git');
  repo = join(dir, 'repo');
  sh(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  sh(dir, 'init', '-q', '-b', 'main', repo);
  identify(repo);
  sh(repo, 'remote', 'add', 'origin', origin);
  write('a.txt', 'one\n');
  write('b.txt', 'a file long enough to be seen as renamed\n');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-q', '-m', 'First');
  sh(repo, 'push', '-q', '-u', 'origin', 'main');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('stage and unstage', () => {
  it('takes only the files named, literally', async () => {
    write('a.txt', 'two\n');
    write('[ab].txt', 'brackets\n');
    write('-x', 'dash\n');
    rmSync(join(repo, 'b.txt'));
    await stageFiles(repo, ['[ab].txt']);
    expect(staged()).toEqual(['[ab].txt']);
    await stageFiles(repo, ['-x', 'b.txt', 'gone.txt', '../outside', '.']);
    expect(staged()).toEqual(['-x', '[ab].txt', 'b.txt']);
    await unstageFiles(repo, ['[ab].txt', 'b.txt']);
    expect(staged()).toEqual(['-x']);
  });

  it('works from a subfolder, unstages both halves of a rename, and works before the first commit', async () => {
    mkdirSync(join(repo, 'sub'));
    renameSync(join(repo, 'b.txt'), join(repo, 'c.txt'));
    await stageFiles(join(repo, 'sub'), ['b.txt', 'c.txt']);
    expect(staged()).toEqual(['b.txt', 'c.txt']);
    await unstageFiles(join(repo, 'sub'), ['c.txt']);
    expect(staged()).toEqual([]);

    const fresh = join(dir, 'fresh');
    sh(dir, 'init', '-q', '-b', 'main', fresh);
    identify(fresh);
    write('n.txt', 'n\n', fresh);
    await stageFiles(fresh, ['n.txt']);
    await unstageFiles(fresh, ['n.txt']);
    expect(sh(fresh, 'status', '--porcelain')).toBe('?? n.txt');
    await stageFiles(fresh, ['n.txt']);
    expect(await commitStaged(fresh, 'Start')).toMatchObject({ subject: 'Start', files: 1 });
    expect(await pushTarget(fresh)).toBeNull();
  });

  it('refuses conflicts, nested repositories, and a project something else is changing', async () => {
    sh(repo, 'init', '-q', 'nested');
    await expect(stageFiles(repo, ['nested/'])).rejects.toThrow('its own git repository');
    const unlock = lockRepo(repo);
    write('a.txt', 'two\n');
    await expect(stageFiles(repo, ['a.txt'])).rejects.toThrow('Something else is changing');
    unlock();
    sh(repo, 'checkout', '-q', '-b', 'side');
    sh(repo, 'commit', '-qam', 'Two');
    sh(repo, 'checkout', '-q', 'main');
    write('a.txt', 'three\n');
    sh(repo, 'commit', '-qam', 'Three');
    expect(() => sh(repo, 'merge', 'side')).toThrow();
    await expect(stageFiles(repo, ['a.txt'])).rejects.toThrow('has conflicts');
    await expect(commitStaged(repo, 'x')).rejects.toThrow('merge is in progress');
  });
});

describe('commit', () => {
  it('commits only what is staged and keeps the message as written', async () => {
    write('a.txt', 'two\n');
    write('new.txt', 'new\n');
    await expect(commitStaged(repo, 'x')).rejects.toThrow('Nothing is staged');
    await stageFiles(repo, ['a.txt']);
    await expect(commitStaged(repo, '  ')).rejects.toThrow('Write a commit message');
    expect(await commitStaged(repo, '--amend\n\n# not a comment\n')).toMatchObject({ subject: '--amend', branch: 'main', files: 1 });
    expect(sh(repo, 'log', '-1', '--format=%B')).toBe('--amend\n\n# not a comment');
    expect(sh(repo, 'rev-list', '--count', 'HEAD')).toBe('2');
    expect(sh(repo, 'status', '--porcelain')).toBe('?? new.txt');
  });

  it('shows what a failing hook said and leaves the files staged', async () => {
    const hook = join(repo, '.git/hooks/pre-commit');
    writeFileSync(hook, '#!/bin/sh\necho "lint: 2 problems"\nexit 1\n');
    chmodSync(hook, 0o755);
    write('a.txt', 'two\n');
    await stageFiles(repo, ['a.txt']);
    await expect(commitStaged(repo, 'x')).rejects.toThrow('lint: 2 problems');
    expect(staged()).toEqual(['a.txt']);
  });
});

describe('push', () => {
  const commit = async (text: string) => {
    write('a.txt', text);
    await stageFiles(repo, ['a.txt']);
    await commitStaged(repo, text);
  };

  it('pushes to the same branch, and never to main from a branch that tracks it', async () => {
    await commit('two');
    expect(await pushTarget(repo)).toEqual({ ...on('main'), published: true, ahead: 1, behind: 0 });
    await pushBranch(repo, on('main'));
    expect(await pushTarget(repo)).toMatchObject({ ahead: 0 });
    const main = sh(origin, 'rev-parse', 'main');

    sh(repo, 'checkout', '-q', '-b', 'feature', '--track', 'origin/main');
    await commit('three');
    expect(await pushTarget(repo)).toEqual({ ...on('feature'), published: false, ahead: 1, behind: 0 });
    await expect(pushBranch(repo, on('main'))).rejects.toThrow("You're now on feature");
    await pushBranch(repo, on('feature'));
    expect(sh(origin, 'rev-parse', 'main')).toBe(main);
    expect(sh(origin, 'rev-parse', 'feature')).toBe(sh(repo, 'rev-parse', 'HEAD'));

    sh(repo, 'checkout', '-q', '--no-track', '-b', 'fresh');
    await pushBranch(repo, on('fresh'));
    expect(sh(repo, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('origin/fresh');
  });

  it('never overwrites commits on the remote', async () => {
    const other = join(dir, 'other');
    sh(dir, 'clone', '-q', origin, other);
    identify(other);
    write('b.txt', 'theirs\n', other);
    sh(other, 'commit', '-qam', 'Theirs');
    sh(other, 'push', '-q');
    await commit('two');
    await expect(pushBranch(repo, on('main'))).rejects.toThrow('nothing was pushed');
    expect(sh(origin, 'log', '-1', '--format=%s', 'main')).toBe('Theirs');
    sh(repo, 'fetch', '-q');
    expect(await pushTarget(repo)).toMatchObject({ ahead: 1, behind: 1 });
  });
});
