import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';
import { readCatalog } from './postgres';

describe('readCatalog', () => {
  it('reads tables, composite keys, cross-schema and self links, and skips dropped columns and partitions', async () => {
    const db = new PGlite();
    try {
      await db.exec(`
        CREATE SCHEMA auth;
        CREATE TABLE auth.users (id integer PRIMARY KEY);
        CREATE TABLE public.teams (region integer, id integer, owner integer,
          PRIMARY KEY (region, id), FOREIGN KEY (owner) REFERENCES auth.users(id));
        CREATE TABLE public.members (region integer, team_id integer, parent_id integer,
          PRIMARY KEY (region, team_id),
          FOREIGN KEY (region, team_id) REFERENCES public.teams(region, id),
          FOREIGN KEY (region, parent_id) REFERENCES public.members(region, team_id));
        ALTER TABLE public.members ADD COLUMN removed text;
        ALTER TABLE public.members DROP COLUMN removed;
        CREATE TABLE public.events (id integer, created_at date NOT NULL) PARTITION BY RANGE (created_at);
        CREATE TABLE public.events_2025 PARTITION OF public.events FOR VALUES FROM ('2025-01-01') TO ('2026-01-01');
      `);
      const schema = await readCatalog(db);
      expect(schema.tables.map((table) => `${table.schema}.${table.name}`)).toEqual([
        'auth.users', 'public.events', 'public.members', 'public.teams',
      ]);
      const members = schema.tables.find((table) => table.name === 'members')!;
      expect(members.columns.some((column) => column.name === 'removed')).toBe(false);
      expect(members.columns.filter((column) => column.primaryKey).map((column) => column.name)).toEqual(['region', 'team_id']);
      expect(schema.links).toHaveLength(3);
      const composite = schema.links.find((link) => link.from === members.id && link.to !== members.id)!;
      expect(composite.fromColumns).toEqual(['region', 'team_id']);
      expect(composite.toColumns).toEqual(['region', 'id']);
      expect(schema.links.some((link) => link.from === members.id && link.to === members.id)).toBe(true);
      expect(schema.links.some((link) => link.to === schema.tables.find((table) => table.schema === 'auth')?.id)).toBe(true);
    } finally {
      await db.close();
    }
  });
});
