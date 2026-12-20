import type { DatabaseSync } from 'node:sqlite';
import type { ModuleSettings } from '@kaizen/module-sdk';

/** JSON key-value settings, namespaced per module. */
export function createSettings(db: DatabaseSync, moduleId: string): ModuleSettings {
  const select = db.prepare('SELECT value FROM settings WHERE module = ? AND key = ?');
  const upsert = db.prepare(
    `INSERT INTO settings (module, key, value) VALUES (?, ?, ?)
     ON CONFLICT (module, key) DO UPDATE SET value = excluded.value`,
  );
  return {
    get<T>(key: string, fallback: T): T {
      const row = select.get(moduleId, key) as { value: string } | undefined;
      return row ? (JSON.parse(row.value) as T) : fallback;
    },
    set<T>(key: string, value: T) {
      upsert.run(moduleId, key, JSON.stringify(value));
    },
  };
}
