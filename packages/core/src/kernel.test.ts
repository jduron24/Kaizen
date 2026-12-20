import { describe, expect, it, vi } from 'vitest';
import { defineServerModule, type KaizenEvent } from '@kaizen/module-sdk';
import { createKernel } from './kernel';
import { openDatabase, runMigrations } from './db';

const silent = { info: () => {}, warn: () => {}, error: () => {} };

const counter = defineServerModule({
  id: 'counter',
  name: 'Counter',
  migrations: [{ id: '001', up: 'CREATE TABLE counter (n INTEGER NOT NULL); INSERT INTO counter VALUES (0);' }],
  setup: (ctx) => ({
    get: () => (ctx.db.prepare('SELECT n FROM counter').get() as { n: number }).n,
    add: ({ by }: { by: number }) => {
      ctx.db.prepare('UPDATE counter SET n = n + ?').run(by);
      ctx.events.emit('counter.changed', { by });
      return true;
    },
    fail: () => {
      throw new Error('boom');
    },
  }),
});

function kernel(modules = [counter]) {
  return createKernel({ dataDir: '/tmp/kaizen-test', dbPath: ':memory:', modules, log: silent });
}

describe('kernel', () => {
  it('runs module migrations and invokes procedures', async () => {
    const k = await kernel();
    expect(await k.invoke('counter', 'get')).toBe(0);
    await k.invoke('counter', 'add', { by: 3 });
    expect(await k.invoke('counter', 'get')).toBe(3);
    await k.close();
  });

  it('lists the built-in system module first, with procedures', async () => {
    const k = await kernel();
    expect(k.modules.map((m) => m.id)).toEqual(['system', 'counter']);
    expect(k.modules[1]!.procedures).toEqual(['add', 'fail', 'get']);
    const info = (await k.invoke('system', 'info')) as { modules: unknown[] };
    expect(info.modules).toHaveLength(2);
    await k.close();
  });

  it('rejects unknown modules, unknown procedures and prototype keys', async () => {
    const k = await kernel();
    await expect(k.invoke('nope', 'get')).rejects.toThrow('Unknown module "nope"');
    await expect(k.invoke('counter', 'nope')).rejects.toThrow('Unknown procedure "counter.nope"');
    await expect(k.invoke('counter', 'constructor')).rejects.toThrow('Unknown procedure');
    await expect(k.invoke('counter', '__proto__')).rejects.toThrow('Unknown procedure');
    await k.close();
  });

  it('propagates procedure errors', async () => {
    const k = await kernel();
    await expect(k.invoke('counter', 'fail')).rejects.toThrow('boom');
    await k.close();
  });

  it('rejects duplicate and invalid module ids', async () => {
    await expect(kernel([counter, counter])).rejects.toThrow('Duplicate module id "counter"');
    const bad = defineServerModule({ id: 'Bad Id', name: 'x', setup: () => ({}) });
    await expect(kernel([bad as never])).rejects.toThrow('Invalid module id');
  });

  it('persists events, tags their source and notifies subscribers', async () => {
    const k = await kernel();
    const seen: KaizenEvent[] = [];
    const all = vi.fn();
    k.on('counter.changed', (e) => seen.push(e));
    const off = k.on('*', all);

    await k.invoke('counter', 'add', { by: 2 });
    k.emit('app.started', { ok: true });
    off();
    k.emit('app.ignored', null);

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ type: 'counter.changed', source: 'counter', payload: { by: 2 } });
    expect(all).toHaveBeenCalledTimes(2);

    const recent = (await k.invoke('system', 'recentEvents', 10)) as KaizenEvent[];
    expect(recent.map((e) => e.type)).toEqual(['app.ignored', 'app.started', 'counter.changed']);
    await k.close();
  });

  it('stores settings per module', async () => {
    const k = await kernel();
    expect(await k.invoke('system', 'getSetting', { key: 'activityOpen' })).toBeNull();
    await k.invoke('system', 'setSetting', { key: 'activityOpen', value: false });
    expect(await k.invoke('system', 'getSetting', { key: 'activityOpen' })).toBe(false);
    await k.close();
  });

  it('does not let a throwing event handler break emit', async () => {
    const error = vi.fn();
    const k = await createKernel({
      dataDir: '/tmp',
      dbPath: ':memory:',
      modules: [],
      log: { ...silent, error },
    });
    k.on('*', () => {
      throw new Error('handler bug');
    });
    expect(() => k.emit('app.started', null)).not.toThrow();
    expect(error).toHaveBeenCalledOnce();
    await k.close();
  });
});

describe('migrations', () => {
  it('apply once and are idempotent', () => {
    const db = openDatabase(':memory:');
    const m = [{ id: '001', up: 'CREATE TABLE t (x INTEGER);' }];
    expect(runMigrations(db, 'mod', m)).toEqual(['001']);
    expect(runMigrations(db, 'mod', m)).toEqual([]);
    expect(runMigrations(db, 'mod', [...m, { id: '002', up: 'ALTER TABLE t ADD y TEXT;' }])).toEqual(['002']);
  });

  it('roll back a failing migration completely', () => {
    const db = openDatabase(':memory:');
    const bad = [{ id: '001', up: 'CREATE TABLE ok (x INTEGER); THIS IS NOT SQL;' }];
    expect(() => runMigrations(db, 'mod', bad)).toThrow('Migration "mod/001" failed');
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE name = 'ok'").all();
    expect(tables).toHaveLength(0);
    expect(db.prepare('SELECT * FROM _migrations').all()).toHaveLength(0);
  });

  it('reject duplicate migration ids', () => {
    const db = openDatabase(':memory:');
    const dup = [
      { id: '001', up: 'SELECT 1;' },
      { id: '001', up: 'SELECT 2;' },
    ];
    expect(() => runMigrations(db, 'mod', dup)).toThrow('duplicate migration id');
  });
});

describe('server-to-server calls', () => {
  it('lets a module call another module through ctx.invoke', async () => {
    const caller = defineServerModule({
      id: 'caller',
      name: 'Caller',
      setup: (ctx) => ({
        double: async () => 2 * ((await ctx.invoke('counter', 'get')) as number),
      }),
    });
    const k = await kernel([counter, caller] as never);
    await k.invoke('counter', 'add', { by: 21 });
    expect(await k.invoke('caller', 'double')).toBe(42);
    await k.close();
  });
});

describe('ephemeral events', () => {
  it('delivers broadcasts live without storing them', async () => {
    const streamer = defineServerModule({
      id: 'streamer',
      name: 'Streamer',
      setup: (ctx) => ({ tick: () => ctx.events.broadcast('stream.delta', { text: 'hi' }) }),
    });
    const k = await kernel([streamer] as never);
    const seen: KaizenEvent[] = [];
    k.on('stream.delta', (e) => seen.push(e));
    await k.invoke('streamer', 'tick');
    expect(seen).toEqual([expect.objectContaining({ id: 0, ephemeral: true, source: 'streamer', payload: { text: 'hi' } })]);
    expect(await k.invoke('system', 'recentEvents', 10)).toEqual([]);
    await k.close();
  });
});
