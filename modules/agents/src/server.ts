import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { defineServerModule } from '@kaizen/module-sdk';
import { ENGINES, NAME, STARTERS, filePath, hash, parseInstructions, render, toName, type Access, type AgentDef, type Engine } from './files';

export type { Access, Engine } from './files';
export { STARTERS } from './files';

/**
 * Sync state of one agent in one tool:
 *  off       not synced
 *  synced    the file is exactly what Kaizen wrote
 *  modified  someone edited the file after Kaizen wrote it (import or overwrite)
 *  missing   Kaizen wrote it, but it's gone
 *  conflict  a file with this name exists that Kaizen didn't write; never touched
 */
export type SyncState = 'off' | 'synced' | 'modified' | 'missing' | 'conflict';

export interface Agent {
  id: string;
  name: string;
  description: string;
  instructions: string;
  access: Access;
  engine: Engine;
  models: Record<Engine, string>;
  projectIds: string[];
  sync: Record<Engine, boolean>;
  createdAt: string;
  updatedAt: string;
}

export interface AgentWithSync extends Agent {
  files: Record<Engine, { state: SyncState; path: string }>;
}

export type AgentInput = Pick<Agent, 'name' | 'description' | 'instructions' | 'access' | 'engine' | 'models' | 'projectIds'>;

interface Row {
  id: string;
  name: string;
  description: string;
  instructions: string;
  access: Access;
  engine: Engine;
  models: string;
  project_ids: string;
  sync: string;
  created_at: string;
  updated_at: string;
}

const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:\-[\]]{0,79}$/;
const DEFAULT_MODELS: Record<Engine, string> = { 'claude-code': 'default', codex: 'default' };

const toAgent = (r: Row): Agent => ({
  id: r.id,
  name: r.name,
  description: r.description,
  instructions: r.instructions,
  access: r.access,
  engine: r.engine,
  models: { ...DEFAULT_MODELS, ...(JSON.parse(r.models) as Partial<Record<Engine, string>>) },
  projectIds: JSON.parse(r.project_ids) as string[],
  sync: { 'claude-code': false, codex: false, ...(JSON.parse(r.sync) as Partial<Record<Engine, boolean>>) },
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

function validate(input: AgentInput): AgentInput {
  const name = String(input.name ?? '').trim();
  if (!NAME.test(name)) throw new Error('Name: lowercase letters, numbers and hyphens (e.g. "code-reviewer")');
  const description = String(input.description ?? '').trim();
  if (!description) throw new Error('Add a description: the tools use it to decide when to use the agent');
  if (description.length > 1000) throw new Error('Description is too long (max 1000 characters)');
  const instructions = String(input.instructions ?? '').trim();
  if (!instructions) throw new Error('Add instructions');
  if (instructions.length > 30_000) throw new Error('Instructions are too long');
  if (input.access !== 'read' && input.access !== 'edit') throw new Error('Invalid access');
  if (!ENGINES.includes(input.engine)) throw new Error('Invalid engine');
  const models = { ...DEFAULT_MODELS };
  for (const e of ENGINES) {
    const m = String(input.models?.[e] ?? 'default').trim() || 'default';
    if (!MODEL.test(m)) throw new Error(`Invalid model name for ${e}`);
    models[e] = m;
  }
  const projectIds = Array.isArray(input.projectIds) ? [...new Set(input.projectIds.map(String))] : [];
  return { name, description, instructions, access: input.access, engine: input.engine, models, projectIds };
}

/** `env` is a test hook: point CLAUDE_CONFIG_DIR / CODEX_HOME at scratch folders. */
export function createAgentsModule({ env = process.env }: { env?: NodeJS.ProcessEnv } = {}) {
  return defineServerModule({
    id: 'agents',
    name: 'Agents',
    description: 'Define agents once; use them from Claude Code and Codex while you code.',
    migrations: [
      {
        id: '001-agents',
        up: `
          CREATE TABLE agents (
            id           TEXT PRIMARY KEY,
            name         TEXT NOT NULL UNIQUE,
            description  TEXT NOT NULL,
            instructions TEXT NOT NULL,
            access       TEXT NOT NULL,
            engine       TEXT NOT NULL,
            models       TEXT NOT NULL DEFAULT '{}',
            project_ids  TEXT NOT NULL DEFAULT '[]',
            sync         TEXT NOT NULL DEFAULT '{}',
            created_at   TEXT NOT NULL,
            updated_at   TEXT NOT NULL
          );
          -- What Kaizen wrote where, with a fingerprint, so it only ever touches its own files.
          CREATE TABLE agent_files (
            agent_id   TEXT NOT NULL,
            engine     TEXT NOT NULL,
            path       TEXT NOT NULL,
            hash       TEXT NOT NULL,
            written_at TEXT NOT NULL,
            PRIMARY KEY (agent_id, engine)
          );
        `,
      },
    ],
    setup(ctx) {
      const { db } = ctx;

      const get = (id: string): Agent => {
        const r = db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as Row | undefined;
        if (!r) throw new Error('Agent not found');
        return toAgent(r);
      };
      const record = (agentId: string, engine: Engine) =>
        db.prepare('SELECT path, hash FROM agent_files WHERE agent_id = ? AND engine = ?').get(agentId, engine) as
          | { path: string; hash: string }
          | undefined;

      async function projectNames(ids: string[]): Promise<string[]> {
        if (!ids.length) return [];
        const all = (await ctx.invoke('projects', 'list', { includeArchived: true })) as { id: string; name: string }[];
        return ids.map((id) => all.find((p) => p.id === id)?.name).filter((n): n is string => Boolean(n));
      }

      async function def(a: Agent): Promise<AgentDef> {
        return { ...a, projectNames: await projectNames(a.projectIds) };
      }

      async function state(a: Agent, engine: Engine): Promise<{ state: SyncState; path: string }> {
        const rec = record(a.id, engine);
        const path = rec?.path ?? filePath(engine, a.name, env);
        const current = existsSync(path) ? await readFile(path, 'utf8').catch(() => null) : null;
        if (rec) {
          if (current === null) return { state: 'missing', path };
          return { state: hash(current) === rec.hash ? 'synced' : 'modified', path };
        }
        if (current !== null) return { state: 'conflict', path };
        return { state: 'off', path };
      }

      async function withSync(a: Agent): Promise<AgentWithSync> {
        const files = {} as AgentWithSync['files'];
        for (const e of ENGINES) files[e] = await state(a, e);
        return { ...a, files };
      }

      /** Write (or rewrite) Kaizen's file for this agent. Refuses to clobber files it didn't write or that were edited. */
      async function writeOne(a: Agent, engine: Engine, { force = false } = {}): Promise<void> {
        const rec = record(a.id, engine);
        const path = filePath(engine, a.name, env);
        // Renamed: clean up the old file first (only if it's still exactly ours).
        if (rec && rec.path !== path) await removeOne(a, engine, { keepRecord: false });
        const st = await state(a, engine);
        if (st.state === 'conflict') throw new Error(`${path} already exists and wasn't created by Kaizen. Rename the agent or move that file.`);
        if (st.state === 'modified' && !force) throw new Error(`${path} was edited outside Kaizen. Import those changes or overwrite them.`);
        const content = render(engine, await def(a));
        await mkdir(dirname(path), { recursive: true });
        const tmp = `${path}.kaizen-${process.pid}.tmp`;
        await writeFile(tmp, content, { mode: 0o644 });
        await rename(tmp, path);
        db.prepare(
          `INSERT INTO agent_files (agent_id, engine, path, hash, written_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (agent_id, engine) DO UPDATE SET path = excluded.path, hash = excluded.hash, written_at = excluded.written_at`,
        ).run(a.id, engine, path, hash(content), new Date().toISOString());
      }

      /** Remove Kaizen's file. A file edited outside Kaizen is left in place (and forgotten) unless forced. */
      async function removeOne(a: Agent, engine: Engine, { force = false, keepRecord = false } = {}): Promise<'removed' | 'kept' | 'none'> {
        const rec = record(a.id, engine);
        if (!rec) return 'none';
        let result: 'removed' | 'kept' | 'none' = 'none';
        if (existsSync(rec.path)) {
          const current = await readFile(rec.path, 'utf8');
          if (hash(current) === rec.hash || force) {
            await rm(rec.path, { force: true });
            // Codex skills live in their own folder: remove it if now empty.
            if (engine === 'codex') await rmdir(dirname(rec.path)).catch(() => {});
            result = 'removed';
          } else {
            result = 'kept';
          }
        }
        if (!keepRecord) db.prepare('DELETE FROM agent_files WHERE agent_id = ? AND engine = ?').run(a.id, engine);
        return result;
      }

      /** After a change: rewrite every synced file that's still ours and unedited. Returns problems, if any. */
      async function resync(a: Agent): Promise<string[]> {
        const problems: string[] = [];
        for (const e of ENGINES) {
          if (!a.sync[e]) continue;
          try {
            await writeOne(a, e);
          } catch (err) {
            problems.push((err as Error).message);
          }
        }
        return problems;
      }

      function insert(input: AgentInput, sync: Record<Engine, boolean>): Agent {
        const v = validate(input);
        if (db.prepare('SELECT 1 FROM agents WHERE name = ?').get(v.name)) throw new Error(`An agent named "${v.name}" already exists`);
        const now = new Date().toISOString();
        const id = randomUUID();
        db.prepare(
          `INSERT INTO agents (id, name, description, instructions, access, engine, models, project_ids, sync, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(id, v.name, v.description, v.instructions, v.access, v.engine, JSON.stringify(v.models), JSON.stringify(v.projectIds), JSON.stringify(sync), now, now);
        ctx.events.emit('agent.created', { agentId: id, name: v.name });
        return get(id);
      }

      return {
        async list(): Promise<AgentWithSync[]> {
          const rows = db.prepare('SELECT * FROM agents ORDER BY name').all() as unknown as Row[];
          return Promise.all(rows.map((r) => withSync(toAgent(r))));
        },

        async get({ id }: { id: string }): Promise<AgentWithSync> {
          return withSync(get(id));
        },

        starters: () => STARTERS,

        /** Where each tool's files go (for display). */
        locations: () => ({
          'claude-code': dirname(filePath('claude-code', 'x', env)),
          codex: dirname(dirname(filePath('codex', 'x', env))),
        }),

        async create(input: AgentInput): Promise<AgentWithSync> {
          return withSync(insert(input, { 'claude-code': false, codex: false }));
        },

        async createFromStarter({ starterId, engine = 'claude-code' }: { starterId: string; engine?: Engine }): Promise<AgentWithSync> {
          const s = STARTERS.find((x) => x.id === starterId);
          if (!s) throw new Error('Unknown starter');
          let name = s.name;
          for (let i = 2; db.prepare('SELECT 1 FROM agents WHERE name = ?').get(name); i++) name = `${s.name}-${i}`;
          return withSync(
            insert(
              { name, description: s.description, instructions: s.instructions, access: s.access, engine, models: { ...DEFAULT_MODELS }, projectIds: [] },
              { 'claude-code': false, codex: false },
            ),
          );
        },

        async update({ id, ...input }: AgentInput & { id: string }): Promise<{ agent: AgentWithSync; problems: string[] }> {
          const before = get(id);
          const v = validate(input);
          if (v.name !== before.name && db.prepare('SELECT 1 FROM agents WHERE name = ? AND id != ?').get(v.name, id))
            throw new Error(`An agent named "${v.name}" already exists`);
          db.prepare(
            `UPDATE agents SET name = ?, description = ?, instructions = ?, access = ?, engine = ?, models = ?, project_ids = ?, updated_at = ? WHERE id = ?`,
          ).run(v.name, v.description, v.instructions, v.access, v.engine, JSON.stringify(v.models), JSON.stringify(v.projectIds), new Date().toISOString(), id);
          const after = get(id);
          const problems = await resync(after);
          ctx.events.emit('agent.updated', { agentId: id, name: after.name });
          return { agent: await withSync(after), problems };
        },

        /** Turn syncing to one tool on or off. */
        async setSync({ id, engine, enabled }: { id: string; engine: Engine; enabled: boolean }): Promise<{ agent: AgentWithSync; note?: string }> {
          if (!ENGINES.includes(engine)) throw new Error('Invalid engine');
          const a = get(id);
          let note: string | undefined;
          if (enabled) {
            await writeOne(a, engine);
          } else {
            const r = await removeOne(a, engine);
            if (r === 'kept') note = 'The file was edited outside Kaizen, so it was left in place. Delete it yourself if you no longer want it.';
          }
          const sync = { ...a.sync, [engine]: Boolean(enabled) };
          db.prepare('UPDATE agents SET sync = ? WHERE id = ?').run(JSON.stringify(sync), id);
          ctx.events.emit('agent.synced', { agentId: id, engine, enabled: Boolean(enabled) });
          return { agent: await withSync(get(id)), note };
        },

        /** Replace an edited file with Kaizen's version. */
        async overwrite({ id, engine }: { id: string; engine: Engine }): Promise<AgentWithSync> {
          const a = get(id);
          await writeOne(a, engine, { force: true });
          return withSync(get(id));
        },

        /** Pull edits made to a synced file back into the agent, then rewrite the other tool's file. */
        async importChanges({ id, engine }: { id: string; engine: Engine }): Promise<{ agent: AgentWithSync; problems: string[] }> {
          const a = get(id);
          const rec = record(id, engine);
          if (!rec || !existsSync(rec.path)) throw new Error('Nothing to import');
          const parsed = parseInstructions(await readFile(rec.path, 'utf8'));
          if (!parsed.instructions) throw new Error('That file has no instructions to import');
          db.prepare('UPDATE agents SET description = ?, instructions = ?, updated_at = ? WHERE id = ?').run(
            (parsed.description || a.description).slice(0, 1000),
            parsed.instructions.slice(0, 30_000),
            new Date().toISOString(),
            id,
          );
          const updated = get(id);
          await writeOne(updated, engine, { force: true }); // normalize the edited file
          const problems = await resync(updated);
          return { agent: await withSync(updated), problems };
        },

        async remove({ id }: { id: string }): Promise<{ kept: string[] }> {
          const a = get(id);
          const kept: string[] = [];
          for (const e of ENGINES) {
            const rec = record(id, e);
            if ((await removeOne(a, e)) === 'kept' && rec) kept.push(rec.path);
          }
          db.prepare('DELETE FROM agents WHERE id = ?').run(id);
          ctx.events.emit('agent.deleted', { agentId: id, name: a.name });
          return { kept };
        },

        /** Preview what Kaizen would write for each tool. */
        async preview(input: AgentInput): Promise<Record<Engine, string>> {
          const v = validate({ ...input, name: input.name || 'agent' });
          const d: AgentDef = { ...v, projectNames: await projectNames(v.projectIds) };
          return { 'claude-code': render('claude-code', d), codex: render('codex', d) };
        },

        suggestName: ({ title }: { title: string }) => toName(String(title ?? '')),

        /**
         * Run the agent once, inside Kaizen, on a project. Agents with "edit" access change files in the project
         * folder; Kaizen snapshots it first so the run can be reviewed and undone. Nothing is committed.
         * Uses the agent's engine and falls back to the other subscription when needed.
         * With `chatId` or `newChat` the agent answers inside that Ask chat and sees the conversation.
         */
        async run({
          id,
          projectId,
          prompt,
          context,
          chatId,
          newChat,
        }: {
          id: string;
          projectId: string;
          prompt: string;
          context?: unknown;
          chatId?: string;
          newChat?: { title?: string };
        }): Promise<{ runId: string; chatId: string | null; provider: Engine; fellBack: boolean }> {
          const a = get(id);
          const { parentId } = (await ctx.invoke('projects', 'resolve', { id: projectId })) as { parentId?: string | null };
          if (a.projectIds.length && !a.projectIds.includes(parentId ?? projectId)) throw new Error(`${a.name} isn't set up for this project`);
          return (await ctx.invoke('llm', 'ask', {
            task: 'agent',
            projectId,
            prompt,
            context,
            chatId,
            newChat,
            provider: a.engine,
            models: a.models,
            fallback: true,
            instructions: a.instructions,
            write: a.access === 'edit',
            label: a.name,
          })) as { runId: string; chatId: string | null; provider: Engine; fellBack: boolean };
        },
      };
    },
  });
}

export default createAgentsModule();
