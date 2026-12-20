import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { branches, commitDetail, log, status, untrackedFileDiff, workingDiff } from './repo';
import { git } from './git';

let repo: string;
const sh = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=t@example.com', ...args], { cwd: repo, stdio: 'pipe' })
    .toString()
    .trim();

beforeAll(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'kaizen-git-')));
  sh('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), 'one\ntwo\nthree\n');
  writeFileSync(join(repo, 'b.txt'), 'bee\n');
  sh('add', '.');
  sh('commit', '-q', '-m', 'First');
  writeFileSync(join(repo, 'a.txt'), 'one\n2\nthree\n');
  renameSync(join(repo, 'b.txt'), join(repo, 'c.txt'));
  sh('add', '-A');
  sh('commit', '-q', '-m', 'Second', '-m', 'Body text');
  sh('branch', 'feature');
  // working tree: one staged, one unstaged, one untracked
  writeFileSync(join(repo, 'a.txt'), 'one\n2\nthree\nfour\n');
  writeFileSync(join(repo, 'staged.txt'), 'staged\n');
  sh('add', 'staged.txt');
  writeFileSync(join(repo, 'new file.md'), '# Hi\n');
});

afterAll(() => rmSync(repo, { recursive: true, force: true }));

describe('repo queries', () => {
  it('reads the working tree status', async () => {
    const s = await status(repo);
    expect(s.branch).toBe('main');
    expect(s.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'a.txt', unstaged: 'modified', staged: null }),
        expect.objectContaining({ path: 'staged.txt', staged: 'added' }),
        expect.objectContaining({ path: 'new file.md', untracked: true }),
      ]),
    );
  });

  it('diffs unstaged, staged and untracked files', async () => {
    const [unstaged] = await workingDiff(repo, { path: 'a.txt' });
    expect(unstaged).toMatchObject({ newPath: 'a.txt', additions: 1, deletions: 0 });
    const [staged] = await workingDiff(repo, { staged: true });
    expect(staged).toMatchObject({ newPath: 'staged.txt', status: 'added' });
    const untracked = await untrackedFileDiff(repo, 'new file.md');
    expect(untracked).toMatchObject({ newPath: 'new file.md', additions: 1 });
  });

  it('refuses untracked paths that escape the repo through a symlink', async () => {
    symlinkSync('/etc', join(repo, 'escape'));
    await expect(untrackedFileDiff(repo, 'escape/hosts')).rejects.toThrow('Invalid path');
    rmSync(join(repo, 'escape'));
  });

  it('lists history and commit details, including renames and the root commit', async () => {
    const commits = await log(repo);
    expect(commits.map((c) => c.subject)).toEqual(['Second', 'First']);
    expect(commits[0]!.refs).toEqual(expect.arrayContaining(['main', 'feature']));

    const second = await commitDetail(repo, commits[0]!.hash);
    expect(second.body).toBe('Body text');
    expect(second.files.map((f) => [f.status, f.oldPath, f.newPath])).toEqual(
      expect.arrayContaining([
        ['modified', 'a.txt', 'a.txt'],
        ['renamed', 'b.txt', 'c.txt'],
      ]),
    );
    const first = await commitDetail(repo, commits[1]!.hash);
    expect(first.files.map((f) => f.status)).toEqual(['added', 'added']);
  });

  it('filters history by author and date', async () => {
    expect(await log(repo, { author: 't@example.com', since: '2000-01-01' })).toHaveLength(2);
    expect(await log(repo, { author: 'nobody@example.com' })).toHaveLength(0);
    await expect(log(repo, { since: '--all' })).rejects.toThrow('Invalid date');
  });

  it('lists branches', async () => {
    const bs = await branches(repo);
    expect(bs.map((b) => [b.name, b.current])).toEqual(expect.arrayContaining([['main', true], ['feature', false]]));
  });

  it('returns empty history for a repo with no commits', async () => {
    const empty = realpathSync(mkdtempSync(join(tmpdir(), 'kaizen-empty-')));
    execFileSync('git', ['init', '-q'], { cwd: empty });
    expect(await log(empty)).toEqual([]);
    rmSync(empty, { recursive: true, force: true });
  });

  it('refuses commands that are not read-only', async () => {
    await expect(git(repo, ['commit', '-m', 'x'])).rejects.toThrow('not allowed');
    await expect(git(repo, ['config', 'user.name', 'Evil'])).rejects.toThrow('Only `git config --get`');
    await expect(git(repo, ['diff', '--output=/tmp/pwn'])).rejects.toThrow('not allowed');
    await expect(git(repo, ['remote', 'add', 'x', 'y'])).rejects.toThrow('Only `git remote get-url`');
  });
});
