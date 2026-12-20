import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createKernel, type Kernel } from '@kaizen/core';
import notes, { ftsQuery, type Note, type NoteSummary } from './server';
import { parseNote, serializeNote } from './files';

const silent = { info: () => {}, warn: () => {}, error: () => {} };
const PROJECT = '0b8c6a52-1d2e-4f4a-9b7e-3c2d1e0f9a8b';
let dir: string;
let k: Kernel;

const call = <T>(proc: string, input?: unknown) => k.invoke('notes', proc, input) as Promise<T>;
const notesDir = () => join(dir, 'notes');

async function boot() {
  k = await createKernel({ dataDir: dir, dbPath: join(dir, 'kaizen.db'), modules: [notes], log: silent });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'kaizen-notes-'));
  await boot();
});

afterEach(async () => {
  await k.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('notes', () => {
  it('creates a note as a markdown file with frontmatter', async () => {
    const n = await call<NoteSummary>('create', { projectId: PROJECT, title: 'Why Postgres?' });
    expect(n).toMatchObject({ title: 'Why Postgres?', type: 'note', projectId: PROJECT });
    expect(n.path).toMatch(new RegExp(`^${PROJECT}/\\d{4}-\\d{2}-\\d{2}-why-postgres\\.md$`));

    const file = readFileSync(join(notesDir(), n.path), 'utf8');
    expect(file).toMatch(/^---\nid: .+\ntitle: Why Postgres\?\ntype: note\n/);
  });

  it('saves title and body, and searches the body', async () => {
    const n = await call<NoteSummary>('create', {});
    await call('save', { id: n.id, title: 'Caching', body: 'We use Redis for the session cache.' });
    const got = await call<Note>('get', { id: n.id });
    expect(got).toMatchObject({ title: 'Caching', body: 'We use Redis for the session cache.', projectId: null });

    const hits = await call<NoteSummary[]>('list', { query: 'redi' });
    expect(hits.map((h) => h.id)).toEqual([n.id]);
    expect(hits[0]!.snippet).toContain('«Redis»');
    expect(await call<NoteSummary[]>('list', { query: 'kafka' })).toEqual([]);
    expect(await call<NoteSummary[]>('list', { query: '"(*' })).toHaveLength(1); // junk → no filter
  });

  it('numbers ADRs per project and applies the template', async () => {
    const a = await call<NoteSummary>('create', { projectId: PROJECT, type: 'adr', title: 'Use Postgres' });
    const b = await call<NoteSummary>('create', { projectId: PROJECT, type: 'adr', title: 'Use Kafka' });
    const c = await call<NoteSummary>('create', { type: 'adr' });
    expect([a.number, b.number, c.number]).toEqual([1, 2, 1]);
    expect(a.path).toBe(`${PROJECT}/adr-0001-use-postgres.md`);
    expect(a.status).toBe('proposed');
    expect((await call<Note>('get', { id: a.id })).body).toContain('## Decision');

    await call('save', { id: a.id, status: 'accepted' });
    const adrs = await call<NoteSummary[]>('list', { projectId: PROJECT, type: 'adr' });
    expect(adrs.map((x) => [x.number, x.status])).toEqual([
      [1, 'accepted'],
      [2, 'proposed'],
    ]);
    await expect(call('save', { id: a.id, status: 'nope' })).rejects.toThrow('Invalid status');
  });

  it('filters by project and counts by type', async () => {
    await call('create', { projectId: PROJECT });
    await call('create', { projectId: PROJECT, type: 'diagram' });
    await call('create', {});
    expect(await call<NoteSummary[]>('list', { projectId: PROJECT })).toHaveLength(2);
    expect(await call<NoteSummary[]>('list', { projectId: null })).toHaveLength(1);
    expect(await call('counts', { projectId: PROJECT })).toEqual({ note: 1, adr: 0, diagram: 1 });
  });

  it('moves a note between projects without leaving a copy', async () => {
    const n = await call<NoteSummary>('create', { title: 'Loose idea' });
    const moved = await call<NoteSummary>('save', { id: n.id, projectId: PROJECT });
    expect(moved.projectId).toBe(PROJECT);
    expect(existsSync(join(notesDir(), n.path))).toBe(false);
    expect(existsSync(join(notesDir(), moved.path))).toBe(true);
  });

  it('removes to the trash, never deleting the file', async () => {
    const n = await call<NoteSummary>('create', { title: 'Old' });
    await call('remove', { id: n.id });
    await expect(call('get', { id: n.id })).rejects.toThrow('Note not found');
    expect(readdirSync(join(notesDir(), '.trash'))).toHaveLength(1);
  });

  it('indexes files added outside Kaizen and gives them an id', async () => {
    mkdirSync(join(notesDir(), PROJECT), { recursive: true });
    writeFileSync(join(notesDir(), PROJECT, 'scratch.md'), '# Onboarding\n\nRun make dev.\n');
    expect(await call('reindex')).toBe(1);

    const [n] = await call<NoteSummary[]>('list', { projectId: PROJECT });
    expect(n).toMatchObject({ title: 'Onboarding', type: 'note' });
    expect(readFileSync(join(notesDir(), PROJECT, 'scratch.md'), 'utf8')).toMatch(/^---\nid: /);
    expect(await call('reindex')).toBe(0); // stable
  });

  it('gives a copied file a new id, and drops deleted files from the index', async () => {
    const n = await call<NoteSummary>('create', { title: 'Original' });
    const src = join(notesDir(), n.path);
    writeFileSync(join(notesDir(), 'inbox', 'copy.md'), readFileSync(src, 'utf8'));
    await call('reindex');
    const all = await call<NoteSummary[]>('list');
    expect(new Set(all.map((x) => x.id)).size).toBe(2);

    rmSync(src);
    await call('reindex');
    expect((await call<NoteSummary[]>('list')).map((x) => x.path)).toEqual(['inbox/copy.md']);
  });

  it('keeps notes across restarts (files are the source of truth)', async () => {
    const n = await call<NoteSummary>('create', { title: 'Durable' });
    await k.close();
    rmSync(join(dir, 'kaizen.db')); // lose the index entirely
    await boot();
    const [got] = await call<NoteSummary[]>('list');
    expect(got).toMatchObject({ id: n.id, title: 'Durable' });
  });

  it('rejects unsafe project ids', async () => {
    await expect(call('create', { projectId: '../escape' })).rejects.toThrow('Invalid project id');
    await expect(call('create', { projectId: 'inbox' })).rejects.toThrow('Invalid project id');
  });

  it('picks up external edits through the file watcher', async () => {
    const n = await call<NoteSummary>('create', { title: 'Watched' });
    const changed = new Promise((r) => k.on('notes.changed', r));
    const file = join(notesDir(), n.path);
    writeFileSync(file, readFileSync(file, 'utf8') + '\nEdited in VS Code.\n');
    await changed;
    expect((await call<Note>('get', { id: n.id })).body).toContain('Edited in VS Code.');
  });
});

describe('file format', () => {
  it('round-trips frontmatter', () => {
    const meta = {
      id: 'x',
      title: 'A: "quoted" title',
      type: 'adr' as const,
      status: 'accepted' as const,
      number: 3,
      created: '2026-01-01T00:00:00.000Z',
      updated: '2026-01-02T00:00:00.000Z',
    };
    const out = parseNote(serializeNote(meta, 'Body\n'), { fileName: 'f.md', mtime: new Date() });
    expect(out.meta).toEqual(meta);
    expect(out.body).toBe('Body\n');
  });

  it('falls back to the file name and tolerates broken YAML', () => {
    const r = parseNote('---\n: : bad\n  - [\n---\nhello', { fileName: '2026-02-03-api-design.md', mtime: new Date(0) });
    expect(r.meta.title).toBe('api design');
    expect(r.hadFrontmatter).toBe(false);
  });

  it('builds safe FTS queries', () => {
    expect(ftsQuery('event  sourcing')).toBe('"event"* "sourcing"*');
    expect(ftsQuery('a"b OR (c)')).toBe('"a"* "b"* "OR"* "c"*');
    expect(ftsQuery('  ')).toBeNull();
  });
});
