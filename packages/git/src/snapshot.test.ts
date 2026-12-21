import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { countChanges, snapshotDiff, startSnapshot, takeTree, undoChanges } from './snapshot';

let dir: string;
let repo: string;
const sh = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' }).toString();
const write = (file: string, text: string) => writeFileSync(join(repo, file), text);
const read = (file: string) => readFileSync(join(repo, file), 'utf8');
const has = (file: string) => existsSync(join(repo, file));
const objectCount = () => sh('count-objects', '-v');

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'kaizen-snapshot-')));
  repo = join(dir, 'my repo');
  mkdirSync(repo);
  sh('init', '-q', '-b', 'main');
  sh('config', 'user.name', 'Test');
  sh('config', 'user.email', 't@example.com');
  sh('config', 'commit.gpgsign', 'false');
  write('.gitignore', '.env\nbuild/\n');
  write('a.txt', 'one\n');
  write('b.txt', 'bee\n');
  write('gone.txt', 'keep me\n');
  sh('add', '.');
  sh('commit', '-q', '-m', 'init');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Snapshot, let an "agent" change things, snapshot again. */
async function agentRun(edit: () => void) {
  const { snapshot, tree: before } = await startSnapshot(repo, join(dir, 'snap'));
  edit();
  return { snapshot, before, after: await takeTree(snapshot) };
}

describe('snapshots', () => {
  it("shows only the run's changes and undoes them, keeping your uncommitted and staged work", async () => {
    write('a.txt', 'one\nmy half-finished edit\n');
    write('b.txt', 'my staged edit\n');
    sh('add', 'b.txt');
    write('mine.txt', 'my new file\n');
    const status = sh('status', '--porcelain');
    const objects = objectCount();
    const index = readFileSync(join(repo, '.git/index'));

    const r = await agentRun(() => {
      write('a.txt', 'one\nmy half-finished edit\nagent line\n');
      mkdirSync(join(repo, 'src/deep'), { recursive: true });
      write('src/deep/new.ts', 'export {};\n');
      rmSync(join(repo, 'gone.txt'));
      write('mine.txt', 'overwritten\n');
    });
    const files = await snapshotDiff(r.snapshot, r.before, r.after);
    expect(files.map((f) => [f.newPath ?? f.oldPath, f.status])).toEqual([
      ['a.txt', 'modified'],
      ['gone.txt', 'deleted'],
      ['mine.txt', 'modified'],
      ['src/deep/new.ts', 'added'],
    ]);
    expect(files[0]).toMatchObject({ additions: 1, deletions: 0 }); // your own line isn't blamed on the agent
    expect(await countChanges(r.snapshot, r.before, r.after)).toBe(4);

    expect(await undoChanges(r.snapshot, r.before, r.after)).toEqual({ state: 'undone', files: 4 });
    expect(read('a.txt')).toBe('one\nmy half-finished edit\n');
    expect(read('mine.txt')).toBe('my new file\n');
    expect(read('gone.txt')).toBe('keep me\n');
    expect(has('src')).toBe(false);
    // The repository's own data was never written to.
    expect(readFileSync(join(repo, '.git/index')).equals(index)).toBe(true);
    expect(objectCount()).toBe(objects);
    expect(sh('status', '--porcelain')).toBe(status);
  });

  it('refuses to undo, touching nothing, when a changed file was edited again', async () => {
    const r = await agentRun(() => {
      write('a.txt', 'agent\n');
      write('b.txt', 'agent\n');
    });
    write('a.txt', 'agent\nplus mine\n');
    expect(await undoChanges(r.snapshot, r.before, r.after)).toEqual({ state: 'changed-since', files: ['a.txt'] });
    expect([read('a.txt'), read('b.txt')]).toEqual(['agent\nplus mine\n', 'agent\n']);
    // Put your edit aside and it works; unrelated edits never block it.
    write('a.txt', 'agent\n');
    write('gone.txt', 'edited by me\n');
    expect((await undoChanges(r.snapshot, r.before, r.after)).state).toBe('undone');
    expect([read('a.txt'), read('b.txt'), read('gone.txt')]).toEqual(['one\n', 'bee\n', 'edited by me\n']);
  });

  it('notices same-size edits made within the same second as staging', async () => {
    write('a.txt', 'two\n');
    sh('add', 'a.txt');
    write('a.txt', 'six\n');
    const r = await agentRun(() => write('a.txt', 'ten\n'));
    expect(await countChanges(r.snapshot, r.before, r.after)).toBe(1);
    await undoChanges(r.snapshot, r.before, r.after);
    expect(read('a.txt')).toBe('six\n');
  });

  it('never overwrites an ignored file, which snapshots cannot see', async () => {
    write('.gitignore', '');
    write('.env', 'OLD=1\n');
    sh('add', '-f', '.env');
    const r = await agentRun(() => {
      rmSync(join(repo, '.env'));
      write('.gitignore', '.env\n');
    });
    write('.env', 'MY_SECRET=1\n');
    expect(await undoChanges(r.snapshot, r.before, r.after)).toEqual({ state: 'changed-since', files: ['.env'] });
    expect(read('.env')).toBe('MY_SECRET=1\n');
  });

  it('keeps tracking a file the run adds to .gitignore', async () => {
    write('notes.txt', 'mine\n');
    const r = await agentRun(() => {
      write('.gitignore', 'notes.txt\n');
      write('notes.txt', 'agent\n');
    });
    expect((await undoChanges(r.snapshot, r.before, r.after)).state).toBe('undone');
    expect([read('notes.txt'), read('.gitignore')]).toEqual(['mine\n', '.env\nbuild/\n']);
  });

  it('restores a file the run replaced with a folder, unless something else is in there', async () => {
    const r = await agentRun(() => {
      rmSync(join(repo, 'a.txt'));
      mkdirSync(join(repo, 'a.txt'));
      write('a.txt/inner.txt', 'x\n');
    });
    write('a.txt/.env', 'SECRET=1\n');
    expect(await undoChanges(r.snapshot, r.before, r.after)).toEqual({ state: 'changed-since', files: ['a.txt/.env'] });
    expect(read('a.txt/.env')).toBe('SECRET=1\n');
    rmSync(join(repo, 'a.txt/.env'));
    expect((await undoChanges(r.snapshot, r.before, r.after)).state).toBe('undone');
    expect(read('a.txt')).toBe('one\n');
  });

  it('does not follow a symlink that replaced a folder', async () => {
    mkdirSync(join(repo, 'lib'));
    write('lib/x.txt', 'x\n');
    const outside = join(dir, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'x.txt'), 'outside\n');
    const r = await agentRun(() => {
      rmSync(join(repo, 'lib'), { recursive: true });
      symlinkSync(outside, join(repo, 'lib'));
    });
    expect((await undoChanges(r.snapshot, r.before, r.after)).state).toBe('undone');
    expect(lstatSync(join(repo, 'lib')).isDirectory()).toBe(true);
    expect(read('lib/x.txt')).toBe('x\n');
    expect(readFileSync(join(outside, 'x.txt'), 'utf8')).toBe('outside\n');
  });

  it('restores modes, symlinks, binary files and unusual names', async () => {
    const odd = '-né w"file\n.txt';
    write('run.sh', '#!/bin/sh\n');
    chmodSync(join(repo, 'run.sh'), 0o755);
    symlinkSync('a.txt', join(repo, 'link'));
    writeFileSync(join(repo, 'bin'), Buffer.from([0, 255, 1, 13, 10]));
    write(odd, 'odd\n');
    const r = await agentRun(() => {
      chmodSync(join(repo, 'run.sh'), 0o644);
      rmSync(join(repo, 'link'));
      write('link', 'now a file\n');
      write('bin', 'text');
      rmSync(join(repo, odd));
    });
    expect(await undoChanges(r.snapshot, r.before, r.after)).toEqual({ state: 'undone', files: 4 });
    expect(statSync(join(repo, 'run.sh')).mode & 0o111).not.toBe(0);
    expect(readlinkSync(join(repo, 'link'))).toBe('a.txt');
    expect([...readFileSync(join(repo, 'bin'))]).toEqual([0, 255, 1, 13, 10]);
    expect(read(odd)).toBe('odd\n');
  });

  it('works before the first commit and runs no hooks', async () => {
    rmSync(join(repo, '.git'), { recursive: true });
    sh('init', '-q', '-b', 'main');
    for (const h of ['post-index-change', 'post-checkout']) {
      writeFileSync(join(repo, '.git/hooks', h), `#!/bin/sh\ntouch "${dir}/hook-ran"\n`, { mode: 0o755 });
    }
    const r = await agentRun(() => write('a.txt', 'agent\n'));
    expect((await undoChanges(r.snapshot, r.before, r.after)).state).toBe('undone');
    expect(read('a.txt')).toBe('one\n');
    expect(readdirSync(dir)).not.toContain('hook-ran');
  });

  it('needs a git repository', async () => {
    await expect(startSnapshot(dir, join(dir, 'snap'))).rejects.toThrow('Not a git repository');
  });
});
