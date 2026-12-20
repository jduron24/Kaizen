import { DatabaseSync } from 'node:sqlite';
import type { Migration } from '@kaizen/module-sdk';

/** Open (or create) the Kaizen database. Pass `:memory:` for tests. */
export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON;');
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      module     TEXT NOT NULL,
      id         TEXT NOT NULL,
      applied_at TEXT NOT NULL,
      PRIMARY KEY (module, id)
    );
  `);
  return db;
}

/** Run `fn` in a transaction, rolling back if it throws. */
export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/**
 * Apply a module's pending migrations, in order, each in its own transaction.
 * Returns the ids that were applied.
 */
export function runMigrations(db: DatabaseSync, moduleId: string, migrations: Migration[]): string[] {
  const seen = new Set<string>();
  for (const m of migrations) {
    if (seen.has(m.id)) throw new Error(`Module "${moduleId}" has duplicate migration id "${m.id}"`);
    seen.add(m.id);
  }

  const applied = new Set(
    (db.prepare('SELECT id FROM _migrations WHERE module = ?').all(moduleId) as { id: string }[]).map(
      (r) => r.id,
    ),
  );
  const insert = db.prepare('INSERT INTO _migrations (module, id, applied_at) VALUES (?, ?, ?)');
  const ran: string[] = [];

  for (const m of migrations) {
    if (applied.has(m.id)) continue;
    try {
      transaction(db, () => {
        db.exec(m.up);
        insert.run(moduleId, m.id, new Date().toISOString());
      });
    } catch (err) {
      throw new Error(`Migration "${moduleId}/${m.id}" failed: ${(err as Error).message}`, { cause: err });
    }
    ran.push(m.id);
  }
  return ran;
}
