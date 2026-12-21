/**
 * Snapshots of a project's files around an agent run, so you can see what changed and undo it.
 *
 * Nothing is written to the repository's git data: snapshots use their own index and object store in Kaizen's
 * data folder, and only read the repo's objects. Your branch, staging area and history are never touched.
 * `undoChanges` is the only thing here that changes project files, and only files the run changed.
 *
 * Files git ignores (.env, node_modules, …) and the contents of nested repositories are not covered.
 */
import { copyFile, lstat, mkdir, readdir, rmdir, stat, unlink, utimes } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';
import { run } from './exec';
import { assertHash, assertRelPath, git } from './git';
import { diffOrStats } from './repo';
import { repoRoot } from './summary';
import type { FileDiff } from './diff';

export interface Snapshot {
  /** Root of the repository. */
  root: string;
  /** Folder holding this snapshot's index and objects. */
  dir: string;
}

export type UndoResult =
  | { state: 'undone'; files: number }
  /** These files changed again after the run. Nothing was touched. */
  | { state: 'changed-since'; files: string[] };

interface Change {
  path: string;
  before: string | null;
  after: string | null;
}

const SUBMODULE = '160000';

async function envFor(s: Snapshot): Promise<Record<string, string>> {
  const own = (await git(s.root, ['rev-parse', '--git-path', 'objects'])).trimEnd();
  const repoObjects = resolve(s.root, own);
  const quoted = repoObjects.includes(delimiter) || repoObjects.startsWith('"') ? JSON.stringify(repoObjects) : repoObjects;
  return {
    GIT_INDEX_FILE: join(s.dir, 'index'),
    GIT_OBJECT_DIRECTORY: join(s.dir, 'objects'),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: quoted,
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
  };
}

/** Private on purpose: these commands only ever see the snapshot's own index and object store. */
async function snapshotGit(s: Snapshot, args: string[]): Promise<string> {
  return run(
    'git',
    [
      '-c', 'core.quotepath=off',
      '-c', 'core.fsmonitor=false',
      '-c', 'core.hooksPath=/dev/null',
      '-c', 'core.splitIndex=false',
      '-c', 'core.untrackedCache=false',
      '-c', 'core.safecrlf=false',
      '-c', 'advice.addEmbeddedRepo=false',
      '-C', s.root,
      ...args,
    ],
    { timeoutMs: 2 * 60_000, maxBuffer: 64 * 1024 * 1024, env: await envFor(s) },
  );
}

/** Start a snapshot in `dir` (new or empty). Returns it with the tree of your files as they are now. */
export async function startSnapshot(path: string, dir: string): Promise<{ snapshot: Snapshot; tree: string }> {
  const root = await repoRoot(path);
  if (!root) throw new Error('Not a git repository');
  const snapshot: Snapshot = { root, dir };
  await mkdir(join(dir, 'objects'), { recursive: true });
  // Start from your index: it knows tracked files that .gitignore would hide, and saves re-reading unchanged ones.
  const index = resolve(root, (await git(root, ['rev-parse', '--git-path', 'index'])).trimEnd());
  const st = await stat(index).catch(() => null);
  if (st) {
    const copy = join(dir, 'index');
    await copyFile(index, copy);
    // git re-reads files modified at or after the index's own time. A copy looks newer, so put the time back.
    const seconds = Math.floor(st.mtimeMs / 1000);
    await utimes(copy, seconds, seconds);
  }
  return { snapshot, tree: await takeTree(snapshot) };
}

/** The project's files as they are now, as a git tree in the snapshot's own store. */
export async function takeTree(s: Snapshot): Promise<string> {
  await snapshotGit(s, ['add', '-A']);
  return assertHash((await snapshotGit(s, ['write-tree'])).trim());
}

/** What changed between two trees, for display. */
export async function snapshotDiff(s: Snapshot, before: string, after: string): Promise<FileDiff[]> {
  return diffOrStats(s.root, ['diff', assertHash(before), assertHash(after)], await envFor(s));
}

async function changesBetween(s: Snapshot, before: string, after: string): Promise<Change[]> {
  const raw = await snapshotGit(s, ['diff-tree', '-r', '-z', '--raw', '--no-renames', '--no-abbrev', assertHash(before), assertHash(after)]);
  const parts = raw.split('\0');
  const out: Change[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [oldMode = '', newMode = '', oldHash = '', newHash = ''] = parts[i]!.slice(1).split(' ');
    const id = (mode: string, hash: string) => (/^0+$/.test(mode) ? null : `${mode} ${hash}`);
    out.push({ path: assertRelPath(parts[i + 1]), before: id(oldMode, oldHash), after: id(newMode, newHash) });
  }
  return out;
}

export async function countChanges(s: Snapshot, before: string, after: string): Promise<number> {
  return (await changesBetween(s, before, after)).length;
}

const onDisk = (path: string) => lstat(path).catch(() => null);

/** Everything inside a folder that isn't a folder itself, relative to the root. */
async function filesUnder(root: string, rel: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(join(root, rel), { withFileTypes: true })) {
    const child = `${rel}/${e.name}`;
    if (e.isDirectory()) out.push(...(await filesUnder(root, child)));
    else out.push(child);
  }
  return out;
}

/** Things in the way of restoring `path` that the run didn't create (e.g. an ignored file, which snapshots can't see). */
async function inTheWay(root: string, path: string, removing: Set<string>): Promise<string[]> {
  const parts = path.split('/');
  for (let i = 1; i < parts.length; i++) {
    const parent = parts.slice(0, i).join('/');
    const st = await onDisk(join(root, parent));
    if (!st) return [];
    if (!st.isDirectory()) return removing.has(parent) ? [] : [parent];
  }
  const st = await onDisk(join(root, path));
  if (!st) return [];
  if (!st.isDirectory()) return [path];
  return (await filesUnder(root, path)).filter((f) => !removing.has(f));
}

/**
 * Put the files a run changed back to how they were before it. All or nothing: if any of them changed again
 * since, nothing is touched. Your other files, staging area and commits are left alone.
 */
export async function undoChanges(s: Snapshot, before: string, after: string): Promise<UndoResult> {
  const changes = await changesBetween(s, before, after);
  if (changes.some((c) => c.before?.startsWith(SUBMODULE) || c.after?.startsWith(SUBMODULE))) {
    throw new Error("The run changed a nested repository, which can't be undone here.");
  }
  const now = await takeTree(s);
  const since = new Set((await changesBetween(s, after, now)).map((c) => c.path));
  const conflicts = new Set(changes.filter((c) => since.has(c.path)).map((c) => c.path));

  const added = changes.filter((c) => c.before === null).map((c) => c.path);
  const removing = new Set(added);
  for (const c of changes) {
    if (c.after === null) for (const p of await inTheWay(s.root, c.path, removing)) conflicts.add(p);
  }
  if (conflicts.size) return { state: 'changed-since', files: [...conflicts].sort() };

  // Check the old contents are all readable before changing anything.
  const restore = changes.filter((c) => c.before !== null);
  await snapshotGit(s, ['read-tree', assertHash(before)]);
  for (let i = 0; i < restore.length; i += 8) {
    await Promise.all(restore.slice(i, i + 8).map((c) => snapshotGit(s, ['cat-file', '-e', c.before!.split(' ')[1]!])));
  }

  for (const path of added) {
    await unlink(join(s.root, path)).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
    });
    // Tidy folders this leaves empty; rmdir refuses anything that isn't.
    for (let d = dirname(path); d !== '.'; d = dirname(d)) {
      if (!(await rmdir(join(s.root, d)).then(() => true, () => false))) break;
    }
  }
  // In batches, to stay under the command-line length limit.
  for (let i = 0; i < restore.length; i += 200) {
    await snapshotGit(s, ['checkout-index', '-f', '--', ...restore.slice(i, i + 200).map((c) => c.path)]);
  }
  return { state: 'undone', files: changes.length };
}
