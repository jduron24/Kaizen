import pg from 'pg';
import { buildSchema, type CatalogRows, type DbSchema } from './schema';
import { connectionError, sslForTarget, type Target } from './connection';

export interface Queryable {
  query(sql: string): Promise<{ rows: unknown[] }>;
}

const TABLES = `
SELECT c.oid::text AS id, n.nspname AS schema, c.relname AS name
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r','p') AND NOT c.relispartition
  AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
ORDER BY n.nspname, c.relname`;

const COLUMNS = `
SELECT a.attrelid::text AS table_id, a.attname AS name,
       format_type(a.atttypid, a.atttypmod) AS type, NOT a.attnotnull AS nullable
FROM pg_attribute a
JOIN pg_class c ON c.oid = a.attrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r','p')
  AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
ORDER BY a.attrelid, a.attnum`;

const KEYS = `
SELECT k.oid::text AS id, k.conname AS name, k.contype::text AS kind,
  k.conrelid::text AS from_id, k.confrelid::text AS to_id,
  ARRAY(SELECT a.attname::text FROM unnest(k.conkey) WITH ORDINALITY u(num, pos)
        JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.num
        ORDER BY u.pos) AS from_columns,
  ARRAY(SELECT a.attname::text FROM unnest(k.confkey) WITH ORDINALITY u(num, pos)
        JOIN pg_attribute a ON a.attrelid = k.confrelid AND a.attnum = u.num
        ORDER BY u.pos) AS to_columns
FROM pg_constraint k
WHERE k.contype = 'p' OR (k.contype = 'f' AND k.conparentid = 0)`;

export async function readCatalog(db: Queryable): Promise<DbSchema> {
  const tables = (await db.query(TABLES)).rows as CatalogRows['tables'];
  const columns = (await db.query(COLUMNS)).rows as CatalogRows['columns'];
  const keys = (await db.query(KEYS)).rows as CatalogRows['keys'];
  return buildSchema({ tables, columns, keys });
}

export async function readPostgres(target: Target, password: string): Promise<DbSchema> {
  const client = new pg.Client({
    host: target.host,
    port: target.port,
    database: target.database,
    user: target.username,
    password,
    ssl: sslForTarget(target),
    connectionTimeoutMillis: 10_000,
    query_timeout: 15_000,
  });
  client.on('error', () => {}); // a dropped idle connection must not crash the main process
  try {
    await client.connect();
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SET LOCAL statement_timeout = '10s'");
    const schema = await readCatalog(client);
    await client.query('ROLLBACK');
    return schema;
  } catch (err) {
    throw connectionError(err, target);
  } finally {
    await client.end().catch(() => {});
  }
}
