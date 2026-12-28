import { randomUUID } from 'node:crypto';
import { existsSync, watch, type FSWatcher } from 'node:fs';
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { defineServerModule } from '@kaizen/module-sdk';
import {
  ADR_STATUSES,
  NOTE_TYPES,
  TEMPLATES,
  parseNote,
  serializeNote,
  slugify,
  type AdrStatus,
  type NoteMeta,
  type NoteType,
} from './files';

export type { AdrStatus, NoteType } from './files';

/** Notes live in `<dataDir>/notes/<projectId | inbox>/<file>.md`. The folder decides the project. */
const INBOX = 'inbox';
const TRASH = '.trash';
const FOLDER = /^[A-Za-z0-9_-]{1,64}$/;
const UPDATE_EVENT_EVERY_MS = 5 * 60 * 1000;

export interface NoteSummary {
  id: string;
  title: string;
  type: NoteType;
  projectId: string | null;
  status: AdrStatus | null;
  number: number | null;
  path: string;
  createdAt: string;
  updatedAt: string;
  /** Search results only: matching text, with matches wrapped in «». */
  snippet?: string;
}

export interface Note extends NoteSummary {
  body: string;
}

interface Row {
  id: string;
  title: string;
  type: NoteType;
  project_id: string | null;
  status: AdrStatus | null;
  number: number | null;
  path: string;
  created_at: string;
  updated_at: string;
  mtime_ms: number;
  snippet?: string;
}

const toSummary = (r: Row): NoteSummary => ({
  id: r.id,
  title: r.title,
  type: r.type,
  projectId: r.project_id,
  status: r.status,
  number: r.number,
  path: r.path,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  ...(r.snippet !== undefined ? { snippet: r.snippet } : {}),
});

/** Turn free text into a safe FTS5 query: every word must match, as a prefix. */
export function ftsQuery(input: string): string | null {
  const words = input
    .replace(/["*^:(){}[\]]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 12);
  return words.length ? words.map((w) => `"${w}"*`).join(' ') : null;
}

export interface ListInput {
  /** Omit for all notes; `null` for notes without a project. */
  projectId?: string | null;
  type?: NoteType;
  query?: string;
  limit?: number;
}

export interface SaveInput {
  id: string;
  title?: string;
  body?: string;
  status?: AdrStatus;
  /** Move the note to another project (`null` = inbox). */
  projectId?: string | null;
}

export default defineServerModule({
  id: 'notes',
  name: 'Notes',
  description: 'Markdown notes, ADRs and diagrams, stored as files.',
  migrations: [
    {
      id: '001-notes',
      up: `
        CREATE TABLE notes (
          id         TEXT PRIMARY KEY,
          title      TEXT NOT NULL,
          type       TEXT NOT NULL,
          project_id TEXT,
          status     TEXT,
          number     INTEGER,
          path       TEXT NOT NULL UNIQUE,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          mtime_ms   REAL NOT NULL
        );
        CREATE INDEX notes_project ON notes (project_id, type);
        CREATE VIRTUAL TABLE notes_fts USING fts5 (id UNINDEXED, title, body);
      `,
    },
  ],
  async setup(ctx) {
    const { db } = ctx;
    const root = resolve(ctx.dataDir, 'notes');
    await mkdir(join(root, INBOX), { recursive: true });

    const lastUpdateEvent = new Map<string, number>();
    const abs = (rel: string) => {
      const p = resolve(root, rel);
      if (!p.startsWith(root + sep)) throw new Error('Invalid note path');
      return p;
    };
    const folderFor = (projectId: string | null | undefined) => {
      if (projectId == null) return INBOX;
      if (typeof projectId !== 'string' || !FOLDER.test(projectId) || projectId === INBOX) {
        throw new Error('Invalid project id');
      }
      return projectId;
    };

    const upsert = db.prepare(`
      INSERT INTO notes (id, title, type, project_id, status, number, path, created_at, updated_at, mtime_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET
        title = excluded.title, type = excluded.type, project_id = excluded.project_id,
        status = excluded.status, number = excluded.number, path = excluded.path,
        created_at = excluded.created_at, updated_at = excluded.updated_at, mtime_ms = excluded.mtime_ms
    `);
    const ftsDelete = db.prepare('DELETE FROM notes_fts WHERE id = ?');
    const ftsInsert = db.prepare('INSERT INTO notes_fts (id, title, body) VALUES (?, ?, ?)');
    const byId = db.prepare('SELECT * FROM notes WHERE id = ?');

    function index(meta: NoteMeta, body: string, rel: string, mtimeMs: number) {
      const folder = rel.split('/')[0]!;
      // Another note indexed at this path (its file was replaced): drop it.
      for (const r of db.prepare('SELECT id FROM notes WHERE path = ? AND id != ?').all(rel, meta.id) as { id: string }[]) {
        unindex(r.id);
      }
      upsert.run(
        meta.id,
        meta.title,
        meta.type,
        folder === INBOX ? null : folder,
        meta.status ?? null,
        meta.number ?? null,
        rel,
        meta.created,
        meta.updated,
        mtimeMs,
      );
      ftsDelete.run(meta.id);
      ftsInsert.run(meta.id, meta.title, body);
    }

    function unindex(id: string) {
      db.prepare('DELETE FROM notes WHERE id = ?').run(id);
      ftsDelete.run(id);
    }

    /** Write atomically (temp file + rename) and re-index. */
    async function writeNote(meta: NoteMeta, body: string, rel: string) {
      const target = abs(rel);
      await mkdir(resolve(target, '..'), { recursive: true });
      const tmp = `${target}.${process.pid}.tmp`;
      await writeFile(tmp, serializeNote(meta, body), 'utf8');
      await rename(tmp, target);
      index(meta, body, rel, (await stat(target)).mtimeMs);
    }

    async function uniqueRel(folder: string, base: string) {
      for (let i = 1; ; i++) {
        const rel = `${folder}/${i === 1 ? base : `${base}-${i}`}.md`;
        if (!existsSync(abs(rel))) return rel;
      }
    }

    function nextAdrNumber(projectId: string | null): number {
      const row = db
        .prepare(`SELECT MAX(number) AS n FROM notes WHERE type = 'adr' AND project_id IS ?`)
        .get(projectId) as { n: number | null };
      return (row.n ?? 0) + 1;
    }

    function find(id: unknown): Row {
      if (typeof id !== 'string') throw new Error('id must be a string');
      const row = byId.get(id) as Row | undefined;
      if (!row) throw new Error('Note not found');
      return row;
    }

    async function read(row: Row): Promise<{ meta: NoteMeta; body: string }> {
      const file = abs(row.path);
      const [source, st] = await Promise.all([readFile(file, 'utf8'), stat(file)]);
      const { meta, body } = parseNote(source, { fileName: row.path.split('/').pop()!, mtime: st.mtime });
      return { meta: { ...(meta as NoteMeta), id: row.id }, body };
    }

    /**
     * Sync the index with the files on disk. Picks up notes created or edited outside Kaizen,
     * and gives files without frontmatter an id (written back into the file).
     * Returns how many notes changed.
     */
    async function reindex(): Promise<number> {
      const seen = new Set<string>();
      const known = new Map(
        (db.prepare('SELECT id, path, mtime_ms FROM notes').all() as unknown as Row[]).map((r) => [r.path, r]),
      );
      const claimed = new Set<string>();
      let changed = 0;

      for (const folder of await readdir(root)) {
        if (folder.startsWith('.') || !FOLDER.test(folder)) continue;
        let files: string[];
        try {
          files = (await readdir(join(root, folder))).filter((f) => f.endsWith('.md') && !f.startsWith('.'));
        } catch {
          continue; // not a directory
        }
        for (const file of files) {
          const rel = `${folder}/${file}`;
          seen.add(rel);
          const st = await stat(abs(rel));
          const prev = known.get(rel);
          if (prev && prev.mtime_ms === st.mtimeMs) {
            claimed.add(prev.id);
            continue;
          }

          const source = await readFile(abs(rel), 'utf8');
          const { meta, body, hadFrontmatter } = parseNote(source, { fileName: file, mtime: st.mtime });
          let id = meta.id;
          const owner = id ? (byId.get(id) as Row | undefined) : undefined;
          // A copied file keeps its id: give the copy a new one.
          const duplicate = id && (claimed.has(id) || (owner && owner.path !== rel && existsSync(abs(owner.path))));
          if (!id || duplicate) id = randomUUID();
          claimed.add(id);
          const full = { ...(meta as NoteMeta), id };

          if (!hadFrontmatter || id !== meta.id) await writeNote(full, body, rel);
          else index(full, body, rel, st.mtimeMs);
          changed++;
        }
      }

      for (const [rel, row] of known) {
        if (!seen.has(rel) && !claimed.has(row.id)) {
          unindex(row.id);
          changed++;
        }
      }
      return changed;
    }

    await reindex();

    // Watch for edits made outside Kaizen (your editor, Obsidian, git pull, …).
    let watcher: FSWatcher | null = null;
    let timer: NodeJS.Timeout | null = null;
    let syncing = Promise.resolve();
    try {
      watcher = watch(root, { recursive: true }, () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          syncing = syncing
            .then(async () => {
              const n = await reindex();
              if (n > 0) ctx.events.emit('notes.changed', { count: n });
            })
            .catch((err) => ctx.log.error('Reindex failed', err));
        }, 400);
      });
    } catch (err) {
      ctx.log.warn('File watching unavailable; external edits appear after a refresh', err);
    }
    ctx.onDispose(async () => {
      watcher?.close();
      if (timer) clearTimeout(timer);
      await syncing;
    });

    const procedures = {
      list({ projectId, type, query, limit = 200 }: ListInput = {}): NoteSummary[] {
        const where: string[] = [];
        const params: (string | number | null)[] = [];
        if (projectId !== undefined) {
          where.push('n.project_id IS ?');
          params.push(projectId === null ? null : folderFor(projectId));
        }
        if (type !== undefined) {
          if (!NOTE_TYPES.includes(type)) throw new Error('Invalid note type');
          where.push('n.type = ?');
          params.push(type);
        }
        const n = Math.max(1, Math.min(500, Math.floor(limit)));
        const fts = query ? ftsQuery(query) : null;
        if (fts) {
          const rows = db
            .prepare(
              `SELECT n.*, snippet(notes_fts, 2, '«', '»', '…', 12) AS snippet
               FROM notes_fts f JOIN notes n ON n.id = f.id
               WHERE notes_fts MATCH ? ${where.length ? `AND ${where.join(' AND ')}` : ''}
               ORDER BY rank LIMIT ?`,
            )
            .all(fts, ...params, n) as unknown as Row[];
          return rows.map(toSummary);
        }
        const order = type === 'adr' ? 'n.number ASC, n.created_at ASC' : 'n.updated_at DESC';
        const rows = db
          .prepare(`SELECT n.* FROM notes n ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${order} LIMIT ?`)
          .all(...params, n) as unknown as Row[];
        return rows.map(toSummary);
      },

      async get({ id }: { id: string }): Promise<Note> {
        const row = find(id);
        const { body } = await read(row);
        return { ...toSummary(row), body };
      },

      counts({ projectId }: { projectId: string | null }): Record<NoteType, number> {
        const rows = db
          .prepare('SELECT type, COUNT(*) AS c FROM notes WHERE project_id IS ? GROUP BY type')
          .all(projectId === null ? null : folderFor(projectId)) as { type: NoteType; c: number }[];
        const out: Record<NoteType, number> = { note: 0, adr: 0, diagram: 0 };
        for (const r of rows) out[r.type] = r.c;
        return out;
      },

      async create({
        projectId = null,
        type = 'note',
        title,
        body,
      }: { projectId?: string | null; type?: NoteType; title?: string; body?: string }): Promise<NoteSummary> {
        if (!NOTE_TYPES.includes(type)) throw new Error('Invalid note type');
        // A worktree's notes are kept with its main project.
        const project = projectId === null ? null : ((await ctx.invoke('projects', 'resolve', { id: projectId }).catch(() => null)) as { parentId?: string | null } | null);
        const folder = folderFor(project?.parentId ?? projectId);
        const now = new Date().toISOString();
        const defaultTitle = { note: 'Untitled note', adr: 'New decision', diagram: 'New diagram' }[type];
        const meta: NoteMeta = {
          id: randomUUID(),
          title: (typeof title === 'string' && title.trim().slice(0, 200)) || defaultTitle,
          type,
          created: now,
          updated: now,
        };
        let base = `${now.slice(0, 10)}-${slugify(meta.title)}`;
        if (type === 'adr') {
          meta.status = 'proposed';
          meta.number = nextAdrNumber(folder === INBOX ? null : folder);
          base = `adr-${String(meta.number).padStart(4, '0')}-${slugify(meta.title)}`;
        }
        const rel = await uniqueRel(folder, base);
        if (body !== undefined && (typeof body !== 'string' || body.length > 2_000_000)) throw new Error('Invalid body');
        await writeNote(meta, body ?? TEMPLATES[type], rel);
        ctx.events.emit('note.created', { id: meta.id, title: meta.title, type });
        return toSummary(find(meta.id));
      },

      async save(input: SaveInput): Promise<NoteSummary> {
        const row = find(input.id);
        const { meta, body } = await read(row);
        const next: NoteMeta = { ...meta, updated: new Date().toISOString() };
        if (input.title !== undefined) {
          if (typeof input.title !== 'string') throw new Error('title must be a string');
          next.title = input.title.trim().slice(0, 200) || 'Untitled';
        }
        if (input.status !== undefined) {
          if (meta.type !== 'adr' || !ADR_STATUSES.includes(input.status)) throw new Error('Invalid status');
          next.status = input.status;
        }
        const nextBody = input.body !== undefined ? String(input.body) : body;
        if (nextBody.length > 2_000_000) throw new Error('Note is too large');

        let rel = row.path;
        if (input.projectId !== undefined) {
          const folder = folderFor(input.projectId);
          if (folder !== rel.split('/')[0]) {
            if (next.type === 'adr') next.number = nextAdrNumber(folder === INBOX ? null : folder);
            rel = await uniqueRel(folder, rel.split('/').pop()!.replace(/\.md$/, ''));
          }
        }
        await writeNote(next, nextBody, rel);
        if (rel !== row.path) await unlink(abs(row.path)).catch(() => {}); // moved: the new file has the content

        const last = lastUpdateEvent.get(row.id) ?? 0;
        if (Date.now() - last > UPDATE_EVENT_EVERY_MS) {
          lastUpdateEvent.set(row.id, Date.now());
          ctx.events.emit('note.updated', { id: row.id, title: next.title });
        }
        return toSummary(find(row.id));
      },

      /** Moves the file to `notes/.trash`; nothing is deleted for good. */
      async remove({ id }: { id: string }): Promise<true> {
        const row = find(id);
        await mkdir(join(root, TRASH), { recursive: true });
        await rename(abs(row.path), abs(`${TRASH}/${Date.now()}-${row.path.split('/').pop()}`));
        unindex(row.id);
        ctx.events.emit('note.deleted', { id: row.id, title: row.title });
        return true;
      },

      async reindex(): Promise<number> {
        return reindex();
      },

      async revealFolder({ projectId }: { projectId?: string | null } = {}) {
        const dir = join(root, folderFor(projectId ?? null));
        await mkdir(dir, { recursive: true });
        await ctx.host.revealPath(dir);
        return true as const;
      },

      notesFolder: () => root,
    };
    return procedures;
  },
});
