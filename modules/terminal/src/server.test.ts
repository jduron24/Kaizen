import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKernel, type Kernel } from '@kaizen/core';
import projects from '@kaizen/projects/server';
import terminal, { shellEnv, type TerminalData, type TerminalInfo } from './server';

const silent = { info: () => {}, warn: () => {}, error: () => {} };
const WAIT = { timeout: 8000, interval: 25 };
let dir: string;
let k: Kernel;
let projectId: string;
const call = <T>(proc: string, input?: unknown) => k.invoke('terminal', proc, input) as Promise<T>;
const history = async (id: string) => (await call<{ history: string }>('attach', { id })).history;
const list = () => call<TerminalInfo[]>('list', { projectId });

beforeEach(async () => {
  vi.stubEnv('SHELL', '/bin/sh'); // no dotfiles
  vi.stubEnv('ENV', '');
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'kaizen-terminal-')));
  mkdirSync(join(dir, 'app'));
  k = await createKernel({ dataDir: dir, dbPath: ':memory:', modules: [projects, terminal], log: silent });
  projectId = ((await k.invoke('projects', 'add', { path: join(dir, 'app') })) as { id: string }).id;
});

afterEach(async () => {
  await k.close();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('terminal', () => {
  it('runs a shell in the project folder and keeps tabs apart', async () => {
    const a = await call<TerminalInfo>('create', { projectId });
    const b = await call<TerminalInfo>('create', { projectId });
    expect([a.number, b.number]).toEqual([1, 2]);
    await call('write', { id: a.id, data: 'echo "in:$PWD"\r' });
    await vi.waitFor(async () => expect(await history(a.id)).toContain(`in:${join(dir, 'app')}`), WAIT);
    expect(await history(b.id)).not.toContain('in:');

    await call('rename', { id: a.id, title: '  dev   server ' });
    expect((await list()).map((t) => t.title)).toEqual(['dev server', null]);
    await call('close', { id: a.id });
    expect((await list()).map((t) => t.id)).toEqual([b.id]);
    expect((await call<TerminalInfo>('create', { projectId })).number).toBe(1); // reuses the free number
    await expect(call('write', { id: a.id, data: 'x' })).rejects.toThrow('closed');
  });

  it('streams output that lines up with the history, even when a lot is printed', async () => {
    const t = await call<TerminalInfo>('create', { projectId });
    const start = await call<{ history: string; end: number }>('attach', { id: t.id });
    let live = start.history;
    let end = start.end;
    k.on('terminal.data', (e) => {
      const d = e.payload as TerminalData;
      end += d.data.length;
      expect(d.end).toBe(end);
      live += d.data;
    });
    await call('write', { id: t.id, data: 'seq 1 40000; echo fin""ished\r' });
    await vi.waitFor(() => expect(live).toContain('finished'), WAIT);
    expect(live).toContain('\r\n39999\r\n40000\r\n');
    expect(await history(t.id)).toBe(live);
    expect(((await k.invoke('system', 'recentEvents', 50)) as { type: string }[]).some((e) => e.type.startsWith('terminal.'))).toBe(false); // not in Activity
  });

  it('says what is running, and stops it when the tab closes', async () => {
    const t = await call<TerminalInfo>('create', { projectId });
    await call('write', { id: t.id, data: 'echo "pid:$$"; sleep 300\r' });
    await vi.waitFor(async () => expect((await list())[0]!.running).toBe('sleep'), WAIT);
    const pid = Number(/pid:(\d+)/.exec(await history(t.id))![1]);
    await call('close', { id: t.id });
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), WAIT);
  });

  it('passes on a bell from a program, but not from the shell', async () => {
    const t = await call<TerminalInfo>('create', { projectId });
    const heard: unknown[] = [];
    k.on('terminal.attention', (e) => void heard.push(e.payload));
    await call('write', { id: t.id, data: "printf 'shell\\007\\n'\r" });
    await vi.waitFor(async () => expect(await history(t.id)).toContain('shell\x07'), WAIT);
    await call('write', { id: t.id, data: `perl -e '$|=1; sleep 1; print "\\e]9;all done\\a"; sleep 2'\r` });
    await vi.waitFor(() => expect(heard).toEqual([{ id: t.id, projectId, label: 'Terminal 1', command: expect.stringContaining('perl'), message: 'all done' }]), WAIT);
  });

  it('removes the tab when the shell exits, and with its project', async () => {
    const t = await call<TerminalInfo>('create', { projectId });
    await call('write', { id: t.id, data: 'exit\r' });
    await vi.waitFor(async () => expect(await list()).toEqual([]), WAIT);
    await call('create', { projectId });
    await k.invoke('projects', 'remove', { id: projectId });
    expect(await call('list')).toEqual([]);
  });

  it('keeps handy commands per project', async () => {
    type Saved = { id: string; command: string; note: string };
    const commands = () => call<Saved[]>('commands', { projectId });
    const a = await call<Saved>('saveCommand', { projectId, command: '  pnpm dev ', note: ' start   it ' });
    await call('saveCommand', { projectId, command: 'git status' });
    await call('saveCommand', { id: a.id, projectId, command: 'pnpm dev --open', note: a.note });
    expect((await commands()).map((c) => [c.command, c.note])).toEqual([['pnpm dev --open', 'start it'], ['git status', '']]);
    await expect(call('saveCommand', { projectId, command: 'a\nb' })).rejects.toThrow('one line');
    await expect(call('saveCommand', { projectId, command: ' ' })).rejects.toThrow('Type a command');
    await expect(call('saveCommand', { projectId: 'nope', command: 'x' })).rejects.toThrow('not found');
    await call('removeCommand', { id: a.id });
    expect(await commands()).toHaveLength(1);
    await k.invoke('projects', 'remove', { id: projectId });
    expect(await commands()).toEqual([]);
  });

  it("doesn't leak Kaizen's own environment into the shell", () => {
    const env = shellEnv({ PATH: '/bin', HOME: '/me', npm_config_x: '1', NODE_ENV: 'development', ELECTRON_RUN_AS_NODE: '1', TERM_PROGRAM: 'Apple_Terminal', TERM_SESSION_ID: 'x' });
    expect(env).toEqual({ PATH: '/bin', HOME: '/me', TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'Kaizen', LANG: 'en_US.UTF-8' });
  });
});
