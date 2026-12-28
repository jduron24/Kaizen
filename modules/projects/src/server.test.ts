import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKernel, type Kernel } from '@kaizen/core';
import projects, { type Project, type ProjectDetail, type ProjectWorktree } from './server';

const silent = { info: () => {}, warn: () => {}, error: () => {} };
let dir: string;
let k: Kernel;
const openInApp = vi.fn(async () => {});
const openExternal = vi.fn(async () => {});

function gitIn(cwd: string, ...args: string[]) {
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=t@example.com', ...args], { cwd, stdio: 'ignore' });
}

function makeRepo(name: string, { commit = true, remote }: { commit?: boolean; remote?: string } = {}) {
  const repo = join(dir, name);
  mkdirSync(repo);
  gitIn(repo, 'init', '-q', '-b', 'main');
  if (commit) {
    writeFileSync(join(repo, 'README.md'), '# hi\n');
    gitIn(repo, 'add', '.');
    gitIn(repo, 'commit', '-q', '-m', 'Initial commit');
  }
  if (remote) gitIn(repo, 'remote', 'add', 'origin', remote);
  return realpathSync(repo);
}

const call = <T>(proc: string, input?: unknown) => k.invoke('projects', proc, input) as Promise<T>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'kaizen-projects-'));
  k = await createKernel({
    dataDir: dir,
    dbPath: ':memory:',
    modules: [projects],
    log: silent,
    host: { openInApp, openExternal, pickDirectory: async () => '/picked' },
  });
});

afterEach(async () => {
  await k.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('projects', () => {
  it('adds a git repo and reports a git summary', async () => {
    const repo = makeRepo('payments-api', { remote: 'git@github.com:acme/payments-api.git' });
    const p = await call<Project>('add', { path: repo });
    expect(p).toMatchObject({ name: 'payments-api', path: repo, isGit: true, status: 'active', pinned: false });

    writeFileSync(join(repo, 'new.txt'), 'x');
    const d = await call<ProjectDetail>('get', { id: p.id });
    expect(d.exists).toBe(true);
    expect(d.git).toMatchObject({
      branch: 'main',
      changes: 1,
      webUrl: 'https://github.com/acme/payments-api',
      lastCommit: { subject: 'Initial commit', author: 'Test' },
    });
  });

  it('handles a repo with no commits and a plain folder', async () => {
    const empty = makeRepo('empty', { commit: false });
    const e = await call<Project>('add', { path: empty });
    const d = await call<ProjectDetail>('get', { id: e.id });
    expect(d.git).toMatchObject({ branch: 'main', lastCommit: null, remoteUrl: null });

    const plain = join(dir, 'plain');
    mkdirSync(plain);
    const p = await call<Project>('add', { path: plain });
    expect(p.isGit).toBe(false);
    expect((await call<ProjectDetail>('get', { id: p.id })).git).toBeNull();
  });

  it('adding a subfolder adds the repo root, and duplicates are rejected', async () => {
    const repo = makeRepo('mono');
    mkdirSync(join(repo, 'packages', 'a'), { recursive: true });
    const p = await call<Project>('add', { path: join(repo, 'packages', 'a') });
    expect(p.path).toBe(repo);
    await expect(call('add', { path: repo })).rejects.toThrow('"mono" is already in Kaizen');
  });

  it('rejects relative and missing paths', async () => {
    await expect(call('add', { path: 'relative/path' })).rejects.toThrow('absolute');
    await expect(call('add', { path: join(dir, 'nope') })).rejects.toThrow('Folder not found');
  });

  it('updates fields, sorts pinned first, and validates input', async () => {
    const a = await call<Project>('add', { path: makeRepo('alpha') });
    const b = await call<Project>('add', { path: makeRepo('beta') });
    await call('update', { id: b.id, pinned: true, tags: ['Go', 'go', ' api '], description: 'Billing' });
    await call('update', { id: a.id, status: 'archived' });

    const all = await call<Project[]>('list');
    expect(all.map((p) => p.name)).toEqual(['beta', 'alpha']);
    expect(all[0]).toMatchObject({ pinned: true, tags: ['go', 'api'], description: 'Billing' });
    expect((await call<Project[]>('list', { includeArchived: false })).map((p) => p.name)).toEqual(['beta']);

    await expect(call('update', { id: a.id, status: 'deleted' })).rejects.toThrow('Invalid status');
    await expect(call('update', { id: 'missing' })).rejects.toThrow('Project not found');
  });

  it('removes only the record, never the files, and emits events', async () => {
    const repo = makeRepo('keep-me');
    const types: string[] = [];
    k.on('*', (e) => types.push(e.type));
    const p = await call<Project>('add', { path: repo });
    await call('remove', { id: p.id });
    expect(await call<Project[]>('list')).toEqual([]);
    expect(realpathSync(repo)).toBe(repo); // still on disk
    expect(types).toEqual(['project.added', 'project.removed']);
  });

  it('opens the editor and the remote through host services', async () => {
    const repo = makeRepo('web', { remote: 'https://github.com/acme/web.git' });
    const p = await call<Project>('add', { path: repo });
    await call('openInTerminal', { id: p.id });
    expect(openInApp).toHaveBeenLastCalledWith(p.path, 'Terminal');
    await call('setTerminalApp', { app: ' iTerm ' });
    await call('openInTerminal', { id: p.id });
    expect(openInApp).toHaveBeenLastCalledWith(p.path, 'iTerm');
    await expect(call('setTerminalApp', { app: ' ' })).rejects.toThrow('required');

    await call('setEditorApp', { app: 'Cursor' });
    await call('openInEditor', { id: p.id });
    expect(openInApp).toHaveBeenCalledWith(repo, 'Cursor');
    await call('openRemote', { id: p.id });
    expect(openExternal).toHaveBeenCalledWith('https://github.com/acme/web');
  });
});

describe('updating a branch from main', () => {
  it('checks, merges, remembers the undo, and reports each step', async () => {
    const repo = makeRepo('app');
    gitIn(repo, 'config', 'user.name', 'Test');
    gitIn(repo, 'config', 'user.email', 't@example.com');
    gitIn(repo, 'branch', 'feature');
    writeFileSync(join(repo, 'new.txt'), 'from main\n');
    gitIn(repo, 'add', '.');
    gitIn(repo, 'commit', '-q', '-m', 'On main');
    gitIn(repo, 'checkout', '-q', 'feature');
    const { id } = await call<Project>('add', { path: repo });

    expect(await call('branchUpdate', { id })).toMatchObject({ branch: 'feature', base: 'main', behind: 1, canUndo: false });
    await expect(call('undoBranchUpdate', { id })).rejects.toThrow('Nothing to undo');
    const plan = await call<{ state: string }>('checkBranchUpdate', { id });
    expect(plan.state).toBe('ready');
    await call('applyBranchUpdate', { id, ...plan });
    expect(await call('branchUpdate', { id })).toMatchObject({ behind: 0, canUndo: true });
    await call('undoBranchUpdate', { id });
    expect(await call('branchUpdate', { id })).toMatchObject({ behind: 1, canUndo: false });

    const events = (await k.invoke('system', 'recentEvents', 10)) as { type: string }[];
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(['project.branch.updated', 'project.branch.update-undone']));
  });

  it('uses the web app icon by default, and lets you pick or upload another', async () => {
    const repo = makeRepo('web');
    const put = (path: string, body: string) => {
      mkdirSync(join(repo, path, '..'), { recursive: true });
      writeFileSync(join(repo, path), body);
    };
    const url = (mime: string, body: string) => `data:${mime};base64,${Buffer.from(body).toString('base64')}`;
    put('app/favicon.ico', 'ICO');
    put('app/photo.png', 'PHOTO');
    put('node_modules/x/favicon.svg', 'NO');
    writeFileSync(join(dir, 'outside.png'), 'SECRET');
    symlinkSync(join(dir, 'outside.png'), join(repo, 'link.png'));
    const { id } = await call<Project>('add', { path: repo });
    const icon = () => call<string | null>('icon', { id });

    expect(await icon()).toBe(url('image/x-icon', 'ICO'));
    expect(await call('images', { id })).toEqual({ images: ['app/favicon.ico', 'app/photo.png'], best: 'app/favicon.ico' });

    await call('setIcon', { id, icon: { kind: 'file', path: 'app/photo.png' } });
    expect(await icon()).toBe(url('image/png', 'PHOTO'));
    expect((await call<ProjectDetail>('get', { id })).icon).toEqual({ kind: 'file', path: 'app/photo.png' });
    for (const path of ['../outside.png', 'link.png', 'README.md']) await expect(call('setIcon', { id, icon: { kind: 'file', path } })).rejects.toThrow();
    await expect(call('image', { id, path: '../outside.png' })).rejects.toThrow("isn't in the project");
    rmSync(join(repo, 'app/photo.png'));
    expect(await icon()).toBeNull();

    await call('setIcon', { id, icon: { kind: 'upload' }, upload: url('image/png', 'MINE') });
    expect(await icon()).toBe(url('image/png', 'MINE'));
    await expect(call('setIcon', { id, icon: { kind: 'upload' }, upload: 'data:text/html;base64,AAAA' })).rejects.toThrow('Invalid image');
    await call('setIcon', { id, icon: { kind: 'none' } });
    expect(await icon()).toBeNull();
    await call('setIcon', { id, icon: { kind: 'auto' } });
    expect(await icon()).toBe(url('image/x-icon', 'ICO'));
  });
});

describe('worktrees', () => {
  type Family = { folder: string; worktrees: ProjectWorktree[] } | null;
  const family = (id: string) => call<Family>('worktrees', { id });
  const labels = async (id: string) => (await family(id))?.worktrees.map((w) => w.label);
  const create = (id: string, name: string) => call<Project>('createWorktree', { id, branch: { kind: 'new', name, base: null } });

  it('makes one next to the project, linked to it, and keeps lists to one entry per repository', async () => {
    const repo = makeRepo('app');
    const main = await call<Project>('add', { path: repo });
    const w = await create(main.id, 'feat/login');
    expect(w).toMatchObject({ name: 'app · feat/login', projectName: 'app', parentId: main.id, path: `${repo}-worktrees/feat-login`, isGit: true });
    expect(await call('resolve', { id: w.id })).toEqual({ id: w.id, name: 'app · feat/login', path: w.path, isGit: true, parentId: main.id });

    writeFileSync(join(w.path, 'new.txt'), 'x');
    const f = await family(w.id); // the same from either folder
    expect(f).toEqual(await family(main.id));
    expect(f!.worktrees.map((x) => [x.id, x.label, x.main, x.changes])).toEqual([
      [main.id, 'main', true, 0],
      [w.id, 'feat/login', false, 1],
    ]);
    expect((await call<Project[]>('list')).map((p) => [p.name, p.worktrees])).toEqual([['app', 1]]);
    expect((await call<Project[]>('list', { includeWorktrees: true })).map((p) => p.name)).toEqual(['app', 'app · feat/login']);

    // From inside a worktree, and with a folder name that's taken.
    expect((await create(w.id, 'feat-login')).path).toBe(`${repo}-worktrees/feat-login-2`);
    await expect(create(main.id, 'feat/login')).rejects.toThrow('already a branch');
  });

  it('finds ones made in a terminal, follows their branch, and brings back one that was removed', async () => {
    const repo = makeRepo('app');
    const main = await call<Project>('add', { path: repo });
    const outside = join(realpathSync(dir), 'elsewhere');
    gitIn(repo, 'worktree', 'add', '-q', '-b', 'side', outside);
    expect(await labels(main.id)).toEqual(['main', 'side']);
    const { id } = (await family(main.id))!.worktrees[1]!;
    await call('createBranch', { id, name: 'renamed', base: null });
    expect((await call<Project>('get', { id })).name).toBe('app · renamed');

    gitIn(repo, 'worktree', 'remove', outside);
    expect(await labels(id)).toEqual(['main']);
    expect((await call<Project[]>('list', { includeArchived: false, includeWorktrees: true })).map((p) => p.name)).toEqual(['app']);
    expect((await call<ProjectDetail>('get', { id })).exists).toBe(false); // its chats still have a project
    gitIn(repo, 'worktree', 'add', '-q', outside, 'renamed');
    expect((await family(main.id))!.worktrees[1]).toMatchObject({ id, label: 'renamed' });
  });

  it('joins a worktree added as a folder to its project, or leaves it alone if that is not here', async () => {
    const repo = makeRepo('app');
    const outside = join(realpathSync(dir), 'elsewhere');
    gitIn(repo, 'worktree', 'add', '-q', '-b', 'side', outside);
    const alone = await call<Project>('add', { path: outside });
    expect(alone).toMatchObject({ name: 'elsewhere', parentId: null });
    expect(await family(alone.id)).toBeNull();
    await expect(create(alone.id, 'x')).rejects.toThrow('main folder');
    const main = await call<Project>('add', { path: repo });
    expect((await family(alone.id))!.worktrees.map((w) => w.id)).toEqual([main.id, alone.id]);
    expect(await call('get', { id: alone.id })).toMatchObject({ name: 'elsewhere', parentId: null }); // keeps its own notes

    await call('remove', { id: alone.id });
    expect(await call('add', { path: outside })).toMatchObject({ name: 'app · side', parentId: main.id });
  });

  it('shares the icon, and goes when the project is removed from Kaizen', async () => {
    const repo = makeRepo('app');
    const main = await call<Project>('add', { path: repo });
    const w = await create(main.id, 'side');
    const upload = 'data:image/png;base64,AAAA';
    await call('setIcon', { id: w.id, icon: { kind: 'upload' }, upload });
    expect(await call('icon', { id: main.id })).toBe(upload);
    expect(await call('icon', { id: w.id })).toBe(upload);

    await expect(call('remove', { id: w.id })).rejects.toThrow('git worktree remove');
    const removed: string[] = [];
    k.on('project.removed', (e) => removed.push((e.payload as { id: string }).id));
    await call('remove', { id: main.id });
    expect(removed).toEqual([w.id, main.id]);
    expect(realpathSync(w.path)).toBe(w.path); // still on disk
  });
});
