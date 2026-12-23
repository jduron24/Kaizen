import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createKernel, type Kernel } from '@kaizen/core';
import { defineServerModule } from '@kaizen/module-sdk';
import projects from '@kaizen/projects/server';
import notifications, { type Notice, type Worker } from './server';

const silent = { info: () => {}, warn: () => {}, error: () => {} };
let dir: string;
let k: Kernel;
let projectId: string;
const notify = vi.fn(async () => {});
const call = <T>(proc: string, input?: unknown) => k.invoke('notifications', proc, input) as Promise<T>;
const list = () => call<{ notices: Notice[]; unread: number }>('list');
const settle = () => new Promise((r) => setTimeout(r, 20));
const emit = async (type: string, payload: object) => {
  k.emit(type, payload);
  await settle();
};
const finished = (more: object = {}) => emit('llm.run.finished', { runId: 'r1', status: 'done', title: 'Fix login', filesChanged: 2, projectId, chatId: null, ...more });

const llm = defineServerModule({
  id: 'llm',
  name: 'LLM',
  setup: () => ({
    run: ({ id }: { id: string }) => ({ id, agent: id === 'r1' ? 'executer' : null, provider: 'codex' }),
    runs: () => [
      { id: 'r9', title: 'Working', status: 'running', agent: null, provider: 'claude-code', projectId, chatId: 'c9' },
      { id: 'r8', title: 'Old', status: 'done', agent: null, provider: 'codex', projectId, chatId: null },
    ],
  }),
});

beforeEach(async () => {
  notify.mockClear();
  dir = mkdtempSync(join(tmpdir(), 'kaizen-notifications-'));
  mkdirSync(join(dir, 'app'));
  k = await createKernel({ dataDir: dir, dbPath: ':memory:', modules: [projects, llm, notifications], log: silent, host: { notify } });
  projectId = ((await k.invoke('projects', 'add', { path: join(dir, 'app') })) as { id: string }).id;
});
afterEach(async () => {
  await k.close();
  rmSync(dir, { recursive: true, force: true });
});

it('announces finished and failed runs with a link, but not ones you stopped', async () => {
  await finished();
  await finished({ runId: 'r2', chatId: 'c1', filesChanged: null, status: 'error', error: 'Limit reached\nmore' });
  await finished({ runId: 'r3', projectId: null, filesChanged: null });
  await finished({ runId: 'r4', status: 'cancelled' });
  const { notices, unread } = await list();
  expect(unread).toBe(3);
  expect(notices.map((n) => [n.status, n.detail, n.path])).toEqual([
    ['done', 'Codex · finished', '/llm/runs/r3'],
    ['failed', 'Codex · failed: Limit reached', `/projects/${projectId}/ask/chat/c1`],
    ['done', 'executer · 2 files changed', `/projects/${projectId}/ask/run/r1`],
  ]);
  expect(notify).toHaveBeenCalledWith({ title: 'Fix login', body: 'app · executer · 2 files changed', path: `/projects/${projectId}/ask/run/r1` });
});

it('stays quiet about what is on screen, and marks results read when you see them', async () => {
  const chat = `/projects/${projectId}/ask/chat/c1`;
  await call('viewing', { path: `${chat}/working` });
  await finished({ chatId: 'c1' });
  expect((await list()).notices).toEqual([]);

  await finished({ chatId: 'c12' }); // Kaizen is in use, so no system notification
  await call('viewing', { path: null });
  await finished({ chatId: 'c1' });
  await finished({ chatId: 'c1', title: 'Again' }); // replaces the unread one
  expect(notify).toHaveBeenCalledTimes(2);
  expect(await list()).toMatchObject({ unread: 2, notices: [{ title: 'Again' }, { path: `/projects/${projectId}/ask/chat/c12` }] });
  await call('viewing', { path: chat });
  expect(await list()).toMatchObject({ unread: 1, notices: [{ read: true }, { read: false }] });
  await call('markAllRead');
  expect((await list()).unread).toBe(0);
});

it('covers terminals, follows the settings and forgets removed projects', async () => {
  const t = { id: 't1', projectId, label: 'Terminal 1', command: 'pnpm' };
  await emit('terminal.finished', { ...t, seconds: 95 });
  await emit('terminal.attention', { ...t, id: 't2', command: 'claude', message: null });
  expect((await list()).notices.map((n) => [n.status, n.title, n.detail])).toEqual([
    ['attention', 'claude wants your attention', 'Terminal 1'],
    ['done', 'pnpm ended', 'Terminal 1 · ran for 1m 35s'],
  ]);
  notify.mockClear();
  await call('setSettings', { terminals: false, system: false });
  await emit('terminal.finished', { ...t, id: 't3', seconds: 95 });
  await finished();
  expect((await list()).notices).toHaveLength(3);
  expect(notify).not.toHaveBeenCalled();
  expect((await call<Worker[]>('workers')).map((w) => [w.title, w.detail, w.path])).toEqual([['Working', 'Claude', `/projects/${projectId}/ask/chat/c9`]]);
  await k.invoke('projects', 'remove', { id: projectId });
  expect((await list()).notices).toEqual([]);
});
