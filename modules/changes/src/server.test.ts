import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createKernel, type Kernel } from '@kaizen/core';
import projects from '@kaizen/projects/server';
import type { Commit, FileDiff, PushTarget, WorkingTreeStatus } from '@kaizen/git';
import changes, { type DayProject } from './server';

const silent = { info: () => {}, warn: () => {}, error: () => {} };
let dir: string;
let k: Kernel;
let projectId: string;

const call = <T>(proc: string, input?: unknown) => k.invoke('changes', proc, input) as Promise<T>;

function sh(cwd: string, ...args: string[]) {
  execFileSync('git', ['-c', 'user.name=Me', '-c', 'user.email=me@example.com', ...args], { cwd, stdio: 'ignore' });
}

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'kaizen-changes-')));
  const repo = join(dir, 'app');
  mkdirSync(repo);
  sh(repo, 'init', '-q', '-b', 'main');
  sh(repo, 'config', 'user.email', 'me@example.com');
  writeFileSync(join(repo, 'index.ts'), 'export const a = 1;\n');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-q', '-m', 'Add index');
  writeFileSync(join(repo, 'index.ts'), 'export const a = 2;\n');
  writeFileSync(join(repo, 'todo.md'), '- ship it\n');

  k = await createKernel({ dataDir: dir, dbPath: ':memory:', modules: [projects, changes], log: silent });
  projectId = ((await k.invoke('projects', 'add', { path: repo })) as { id: string }).id;
});

afterEach(async () => {
  await k.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('changes', () => {
  it('shows the working tree and per-file diffs', async () => {
    const s = await call<WorkingTreeStatus>('status', { projectId });
    expect(s.entries.map((e) => [e.path, e.unstaged, e.untracked])).toEqual([
      ['index.ts', 'modified', false],
      ['todo.md', null, true],
    ]);
    const d = await call<FileDiff>('fileDiff', { projectId, path: 'index.ts', kind: 'unstaged' });
    expect(d).toMatchObject({ additions: 1, deletions: 1 });
    const u = await call<FileDiff>('fileDiff', { projectId, path: 'todo.md', kind: 'untracked' });
    expect(u).toMatchObject({ status: 'added', additions: 1 });
  });

  it('stages, commits and pushes, and says so in Activity', async () => {
    const repo = join(dir, 'app');
    sh(repo, 'config', 'user.name', 'Me');
    sh(repo, 'config', 'commit.gpgsign', 'false');
    type S = WorkingTreeStatus & { push: PushTarget | null };
    expect((await call<S>('status', { projectId })).push).toBeNull();
    sh(dir, 'init', '-q', '--bare', 'origin.git');
    sh(repo, 'remote', 'add', 'origin', join(dir, 'origin.git'));
    const seen: string[] = [];
    k.on('*', (e) => void seen.push(e.type));

    await call('stage', { projectId, paths: ['index.ts', 'todo.md'] });
    await call('unstage', { projectId, paths: ['todo.md'] });
    expect(await call('commitStaged', { projectId, message: 'Bump a' })).toMatchObject({ subject: 'Bump a', branch: 'main', files: 1 });
    const s = await call<S>('status', { projectId });
    expect(s.entries.map((e) => e.path)).toEqual(['todo.md']);
    expect(s.push).toEqual({ branch: 'main', remote: 'origin', published: false, ahead: 2, behind: 0 });
    await call('push', { projectId, branch: 'main', remote: 'origin' });
    expect((await call<S>('status', { projectId })).push).toMatchObject({ published: true, ahead: 0 });
    expect(seen).toEqual(expect.arrayContaining(['git.committed', 'git.pushed']));
  });

  it('shows history and commit details', async () => {
    const [c] = await call<Commit[]>('log', { projectId });
    expect(c).toMatchObject({ subject: 'Add index', author: 'Me' });
    const detail = await call<{ files: FileDiff[] }>('commit', { projectId, hash: c!.hash });
    expect(detail.files.map((f) => f.newPath)).toEqual(['index.ts']);
  });

  it("summarises today's work across projects", async () => {
    const [day] = await call<DayProject[]>('today');
    expect(day).toMatchObject({ project: { id: projectId }, uncommitted: 2, branch: 'main' });
    expect(day!.commits.map((c) => c.subject)).toEqual(['Add index']);
  });

  it('reports missing gh/remote as a reason, not a crash', async () => {
    const res = await call<{ ok: boolean; reason?: string }>('pullRequests', { projectId });
    expect(res.ok).toBe(false);
    expect(res.reason).toBeTruthy();
  });

  it('rejects non-git projects and unsafe input', async () => {
    const plain = join(dir, 'plain');
    mkdirSync(plain);
    const p = (await k.invoke('projects', 'add', { path: plain })) as { id: string };
    await expect(call('status', { projectId: p.id })).rejects.toThrow('not a git repository');
    await expect(call('fileDiff', { projectId, path: '../../etc/passwd', kind: 'untracked' })).rejects.toThrow('Invalid path');
    await expect(call('log', { projectId, ref: '--output=/tmp/x' })).rejects.toThrow('Invalid ref');
    await expect(call('commit', { projectId, hash: 'HEAD; rm -rf' })).rejects.toThrow('Invalid commit hash');
  });
});
