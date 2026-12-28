import { defineServerModule } from '@kaizen/module-sdk';
import { DatabaseAuthError, parseConnectionUrl, type Target } from './connection';
import { readPostgres } from './postgres';
import type { DbSchema } from './schema';

export interface DatabaseState {
  target: Target;
  schema: DbSchema;
  readAt: string;
  hasPassword: boolean;
}

interface Row {
  host: string;
  port: number;
  database: string;
  username: string;
  schema_json: string;
  read_at: string;
}

function projectId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('projectId must be a nonempty string');
  return value;
}

function inputObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid database request');
  return value as Record<string, unknown>;
}

export function createDatabaseModule(opts: { read?: typeof readPostgres } = {}) {
  const read = opts.read ?? readPostgres;
  return defineServerModule({
    id: 'database',
    name: 'Database',
    description: 'Live Postgres table structure for each project.',
    migrations: [{
      id: '001-connections',
      up: `
        CREATE TABLE database_connections (
          project_id  TEXT PRIMARY KEY,
          host        TEXT NOT NULL,
          port        INTEGER NOT NULL,
          database    TEXT NOT NULL,
          username    TEXT NOT NULL,
          schema_json TEXT NOT NULL,
          read_at     TEXT NOT NULL
        );
      `,
    }],
    setup(ctx) {
      const { db } = ctx;
      const passwords = new Map<string, string>();
      const find = db.prepare('SELECT host, port, database, username, schema_json, read_at FROM database_connections WHERE project_id = ?');
      const save = db.prepare(`
        INSERT INTO database_connections (project_id, host, port, database, username, schema_json, read_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id) DO UPDATE SET
          host = excluded.host, port = excluded.port, database = excluded.database,
          username = excluded.username, schema_json = excluded.schema_json, read_at = excluded.read_at
      `);
      const remove = db.prepare('DELETE FROM database_connections WHERE project_id = ?');

      function state(id: string): DatabaseState | null {
        const row = find.get(id) as Row | undefined;
        if (!row) return null;
        return {
          target: { host: row.host, port: row.port, database: row.database, username: row.username },
          schema: JSON.parse(row.schema_json) as DbSchema,
          readAt: row.read_at,
          hasPassword: passwords.has(id),
        };
      }

      ctx.events.on('project.removed', (event) => {
        const { id } = event.payload as { id: string };
        remove.run(id);
        passwords.delete(id);
      });
      ctx.onDispose(() => passwords.clear());

      return {
        get(input: { projectId: string }): DatabaseState | null {
          const id = projectId(inputObject(input).projectId);
          return state(id);
        },

        async connect(input: { projectId: string; url: string }): Promise<DatabaseState> {
          const values = inputObject(input);
          const id = projectId(values.projectId);
          if (typeof values.url !== 'string') throw new Error('Enter a Postgres connection URL.');
          const { target, password } = parseConnectionUrl(values.url);
          await ctx.invoke('projects', 'resolve', { id });
          const schema = await read(target, password);
          await ctx.invoke('projects', 'resolve', { id });
          const readAt = new Date().toISOString();
          save.run(id, target.host, target.port, target.database, target.username, JSON.stringify(schema), readAt);
          passwords.set(id, password);
          return { target, schema, readAt, hasPassword: true };
        },

        async refresh(input: { projectId: string; password?: string }): Promise<DatabaseState> {
          const values = inputObject(input);
          const id = projectId(values.projectId);
          if (values.password !== undefined && (typeof values.password !== 'string' || !values.password)) {
            throw new Error('Enter the database password.');
          }
          await ctx.invoke('projects', 'resolve', { id });
          const current = state(id);
          if (!current) throw new Error('Connect a database first.');
          const password = (values.password as string | undefined) ?? passwords.get(id);
          if (!password) throw new Error('Enter the database password to refresh.');
          let schema: DbSchema;
          try {
            schema = await read(current.target, password);
          } catch (err) {
            if (err instanceof DatabaseAuthError) passwords.delete(id);
            throw err;
          }
          await ctx.invoke('projects', 'resolve', { id });
          const readAt = new Date().toISOString();
          save.run(id, current.target.host, current.target.port, current.target.database, current.target.username, JSON.stringify(schema), readAt);
          passwords.set(id, password);
          return { target: current.target, schema, readAt, hasPassword: true };
        },

        disconnect(input: { projectId: string }): void {
          const id = projectId(inputObject(input).projectId);
          remove.run(id);
          passwords.delete(id);
        },
      };
    },
  });
}

export default createDatabaseModule();
