import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKernel, type Kernel } from '@kaizen/core';
import projects, { type Project } from '@kaizen/projects/server';
import { DatabaseAuthError } from './connection';
import { createDatabaseModule, type DatabaseState } from './server';
import type { DbSchema } from './schema';

const schema: DbSchema = { tables: [{ id: '1', schema: 'public', name: 'items', columns: [] }], links: [] };
const url = 'postgresql://viewer:private-password@aws.pooler.supabase.com/postgres?sslmode=disable';
const logs: string[] = [];
const log = { info: (...parts: unknown[]) => logs.push(parts.join(' ')), warn: (...parts: unknown[]) => logs.push(parts.join(' ')), error: (...parts: unknown[]) => logs.push(parts.join(' ')) };
let dir: string;
let kernel: Kernel;
let project: Project;
let read: ReturnType<typeof vi.fn<typeof import('./postgres').readPostgres>>;
const call = <T>(name: string, input?: unknown) => kernel.invoke('database', name, input) as Promise<T>;

async function open() {
  kernel = await createKernel({ dataDir: dir, dbPath: join(dir, 'kaizen.db'), modules: [projects, createDatabaseModule({ read })], log });
}

beforeEach(async () => {
  logs.length = 0;
  dir = mkdtempSync(join(process.cwd(), '.database-test-'));
  mkdirSync(join(dir, 'project'));
  read = vi.fn(async () => schema);
  await open();
  project = await kernel.invoke('projects', 'add', { path: join(dir, 'project') }) as Project;
});

afterEach(async () => {
  await kernel.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('database procedures', () => {
  it('connects, caches structure and keeps the password in memory only', async () => {
    const state = await call<DatabaseState>('connect', { projectId: project.id, url });
    expect(state).toMatchObject({ hasPassword: true, schema, target: { host: 'aws.pooler.supabase.com', username: 'viewer' } });
    expect(read).toHaveBeenCalledWith(state.target, 'private-password');
    const saved = JSON.stringify(kernel.db.prepare('SELECT * FROM database_connections').all());
    const events = JSON.stringify(kernel.db.prepare('SELECT * FROM events').all());
    expect(saved + events + logs.join(' ')).not.toContain('private-password');
    expect(kernel.db.prepare("SELECT type FROM events WHERE source = 'database'").all()).toEqual([]);

    await kernel.close();
    await open();
    const restored = await call<DatabaseState>('get', { projectId: project.id });
    expect(restored.schema).toEqual(schema);
    expect(restored.hasPassword).toBe(false);
    await expect(call('refresh', { projectId: project.id })).rejects.toThrow('password');
    expect((await call<DatabaseState>('refresh', { projectId: project.id, password: 'new-password' })).hasPassword).toBe(true);
    expect(read).toHaveBeenLastCalledWith(restored.target, 'new-password');
  });

  it('keeps the previous connection after a failed reconnect or refresh', async () => {
    const first = await call<DatabaseState>('connect', { projectId: project.id, url });
    read.mockRejectedValueOnce(new DatabaseAuthError('The database rejected the username or password.'));
    await expect(call('connect', { projectId: project.id, url: 'postgres://other:wrong@host.test/other' })).rejects.toThrow('rejected');
    expect(await call('get', { projectId: project.id })).toEqual(first);
    read.mockRejectedValueOnce(new DatabaseAuthError('The database rejected the username or password.'));
    await expect(call('refresh', { projectId: project.id })).rejects.toThrow('rejected');
    expect((await call<DatabaseState>('get', { projectId: project.id })).hasPassword).toBe(false);
    expect((await call<DatabaseState>('get', { projectId: project.id })).schema).toEqual(schema);
    await expect(call('refresh', { projectId: project.id })).rejects.toThrow('password');
  });

  it('disconnects and removes the connection with its project', async () => {
    await call('connect', { projectId: project.id, url });
    await call('disconnect', { projectId: project.id });
    expect(await call('get', { projectId: project.id })).toBeNull();
    await call('connect', { projectId: project.id, url });
    await kernel.invoke('projects', 'remove', { id: project.id });
    expect(await call('get', { projectId: project.id })).toBeNull();
  });

  it('does not save if the project disappears during a read', async () => {
    let finish!: (value: DbSchema) => void;
    let started!: () => void;
    const inRead = new Promise<void>((resolve) => { started = resolve; });
    read.mockImplementationOnce(() => {
      started();
      return new Promise<DbSchema>((resolve) => { finish = resolve; });
    });
    const connecting = call('connect', { projectId: project.id, url });
    await inRead;
    await kernel.invoke('projects', 'remove', { id: project.id });
    finish(schema);
    await expect(connecting).rejects.toThrow('Project not found');
    expect(await call('get', { projectId: project.id })).toBeNull();
  });

  it('validates inputs and missing projects', async () => {
    await expect(call('get', {})).rejects.toThrow('projectId');
    await expect(call('connect', { projectId: 'missing', url })).rejects.toThrow('Project not found');
    expect(read).not.toHaveBeenCalled();
    await expect(call('refresh', { projectId: project.id, password: 4 })).rejects.toThrow('password');
    await expect(call('disconnect', null)).rejects.toThrow('Invalid database request');
  });
});
