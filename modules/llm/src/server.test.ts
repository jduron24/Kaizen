import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createKernel, type Kernel } from '@kaizen/core';
import type { KaizenEvent } from '@kaizen/module-sdk';
import projects from '@kaizen/projects/server';
import changes from '@kaizen/changes/server';
import { createLlmModule, type RunChanges, type RunDetail, type RunSummary } from './server';

const silent = { info: () => {}, warn: () => {}, error: () => {} };
let dir: string;
let k: Kernel;
let projectId: string;
const call = <T>(proc: string, input?: unknown) => k.invoke('llm', proc, input) as Promise<T>;

/** A fake `claude`: logged in, echoes the prompt it received on stdin, then reports usage. */
function fakeClaude(path: string) {
  writeFileSync(
    path,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
const say = (o) => console.log(JSON.stringify(o));
if (args[0] === '--version') { console.log('9.9.9 (Claude Code)'); process.exit(0); }
if (args[0] === 'auth') { say({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' }); process.exit(0); }
if (args[1] === '/usage') {
  const broken = require('fs').existsSync(__dirname + '/usage-broken');
  say({ local_command: 'usage', result: broken ? 'New layout!' : 'Current session: 30% used\\nCurrent week (all models): 80% used' });
  process.exit(0);
}
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const fs = require('fs');
  if (input.includes('EDIT')) {
    if (!args.includes('acceptEdits')) { say({ type: 'result', is_error: true, result: 'not allowed to edit' }); process.exit(1); }
    fs.appendFileSync('index.ts', '// agent\\n');
    fs.writeFileSync('new.ts', 'agent\\n');
  }
  if (input.includes('SLOW')) return setTimeout(() => {}, 60000);
  if (input.includes('FAIL')) { say({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Usage limit reached' }); process.exit(1); }
  say({ type: 'system', subtype: 'init', model: 'claude-test' });
  say({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'index.ts' } }] } });
  say({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'cwd=' + process.cwd() + '\\n' } } });
  say({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: input } } });
  say({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.5, resetsAt: 1797772200, status: 'allowed' } } } });
  say({ type: 'result', subtype: 'success', is_error: false, result: 'x', duration_ms: 42, usage: { input_tokens: 100, output_tokens: 20 } });
});
`,
  );
  chmodSync(path, 0o755);
}

function sh(cwd: string, ...args: string[]) {
  execFileSync('git', ['-c', 'user.name=Me', '-c', 'user.email=me@example.com', ...args], { cwd, stdio: 'ignore' });
}

async function waitFor(runId: string): Promise<RunDetail> {
  for (let i = 0; i < 200; i++) {
    const r = await call<RunDetail>('run', { id: runId });
    if (r.status !== 'running') return r;
    await new Promise((res) => setTimeout(res, 20));
  }
  throw new Error('run did not finish');
}

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'kaizen-llm-hub-')));
  const repo = join(dir, 'app');
  mkdirSync(repo);
  sh(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'index.ts'), 'export const a = 1;\n');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-q', '-m', 'Add index');
  writeFileSync(join(repo, 'index.ts'), 'export const a = 2;\n');

  const claude = join(dir, 'claude');
  fakeClaude(claude);
  const llm = createLlmModule({ binaries: { 'claude-code': claude, codex: join(dir, 'no-codex') } });
  k = await createKernel({ dataDir: dir, dbPath: ':memory:', modules: [projects, changes, llm], log: silent });
  projectId = ((await k.invoke('projects', 'add', { path: repo })) as { id: string }).id;
});

afterEach(async () => {
  await k.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('llm hub', () => {
  it('detects providers and login state', async () => {
    const list = await call<{ id: string; installed: boolean; version: string | null; auth: { loggedIn: boolean; plan: string | null } }[]>('providers');
    expect(list.find((p) => p.id === 'claude-code')).toMatchObject({ installed: true, version: '9.9.9', auth: { loggedIn: true, plan: 'max' } });
    expect(list.find((p) => p.id === 'codex')?.auth.loggedIn).toBe(false);
  });

  it('streams an answer about a project, records the run, usage and limits', async () => {
    const deltas: string[] = [];
    k.on('llm.run.delta', (e: KaizenEvent) => deltas.push((e.payload as { text: string }).text));
    const finished: KaizenEvent[] = [];
    k.on('llm.run.finished', (e) => finished.push(e));

    const { runId } = await call<{ runId: string }>('ask', { projectId, prompt: 'What changed?', context: { type: 'working' } });
    const run = await waitFor(runId);

    expect(run).toMatchObject({ status: 'done', provider: 'claude-code', model: 'claude-test', inputTokens: 100, outputTokens: 20, durationMs: 42 });
    expect(run.contextLabel).toBe('Uncommitted changes (1 files)');
    expect(run.result).toContain(`cwd=${join(dir, 'app')}`); // ran in the project folder
    expect(run.result).toContain('-export const a = 1;'); // the diff was included as context
    expect(run.result).toContain('What changed?');
    expect(run.tools).toEqual([{ name: 'Read', detail: 'index.ts' }]);
    expect(deltas.join('')).toBe(run.result);
    expect(finished).toHaveLength(1);

    const runs = await call<RunSummary[]>('runs', { projectId });
    expect(runs.map((r) => r.id)).toEqual([runId]);
    const usage = await call<{ window: string; runs: number; inputTokens: number }[]>('usage');
    expect(usage).toContainEqual(expect.objectContaining({ window: 'today', runs: 1, inputTokens: 100 }));
    const limits = await call<Record<string, { windows: { name: string; utilization: number }[] }>>('limits');
    expect(limits['claude-code']?.windows).toEqual([expect.objectContaining({ name: '5-hour', utilization: 0.5 })]);

    // Streamed tokens are live-only: never stored as activity.
    const events = (await k.invoke('system', 'recentEvents', 50)) as KaizenEvent[];
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(['llm.run.started', 'llm.run.finished']));
    expect(events.some((e) => e.type === 'llm.run.delta')).toBe(false);
  });

  it('reads plan usage on demand, and keeps the last reading when a check fails', async () => {
    type Limits = Record<string, { windows: { utilization: number }[]; error: string | null; connected: boolean | null }>;
    const first = await call<Limits>('refreshLimits');
    expect(first['claude-code']).toMatchObject({ connected: true, error: null, windows: [{ utilization: 0.3 }, { utilization: 0.8 }] });
    expect(first['codex']).toMatchObject({ connected: false, error: 'Not connected', windows: [] });

    writeFileSync(join(dir, 'usage-broken'), '');
    expect((await call<Limits>('refreshLimits'))['claude-code']!.error).toBeNull(); // checked under a minute ago: not asked again
    const forced = await call<Limits>('refreshLimits', { force: true });
    expect(forced['claude-code']!.error).toMatch(/Couldn't read/);
    expect(forced['claude-code']!.windows.map((w) => w.utilization)).toEqual([0.3, 0.8]);
  });

  it('includes a commit as context', async () => {
    const [c] = (await k.invoke('changes', 'log', { projectId })) as { hash: string }[];
    const { runId } = await call<{ runId: string }>('ask', { projectId, prompt: 'Review this', context: { type: 'commit', hash: c!.hash } });
    const run = await waitFor(runId);
    expect(run.contextLabel).toBe(`Commit ${c!.hash.slice(0, 7)}: Add index`);
    expect(run.result).toContain('+export const a = 1;');
  });

  it('records failures and cancellations', async () => {
    const failed = await waitFor((await call<{ runId: string }>('ask', { prompt: 'FAIL please' })).runId);
    expect(failed).toMatchObject({ status: 'error', error: 'Usage limit reached' });

    const { runId } = await call<{ runId: string }>('ask', { prompt: 'SLOW please' });
    await new Promise((r) => setTimeout(r, 100));
    expect(await call('cancel', { runId })).toBe(true);
    expect((await waitFor(runId)).status).toBe('cancelled');
  });

  it("lets an agent edit files, shows its changes, and undoes them without losing yours", async () => {
    const file = (f: string) => join(dir, 'app', f);
    const { runId } = await call<{ runId: string }>('ask', { task: 'agent', write: true, projectId, prompt: 'EDIT it' });
    const run = await waitFor(runId);
    expect(run).toMatchObject({ status: 'done', write: true, filesChanged: 2, undoneAt: null });
    expect(readFileSync(file('index.ts'), 'utf8')).toBe('export const a = 2;\n// agent\n');

    const { files, sinceStart } = await call<RunChanges>('changes', { id: runId });
    expect(sinceStart).toBe(false);
    expect(files.map((f) => [f.newPath, f.additions, f.deletions])).toEqual([['index.ts', 1, 0], ['new.ts', 1, 0]]);

    writeFileSync(file('new.ts'), 'mine now\n');
    expect(await call('undo', { id: runId })).toEqual({ state: 'changed-since', files: ['new.ts'] });
    writeFileSync(file('new.ts'), 'agent\n');
    expect(await call('undo', { id: runId })).toEqual({ state: 'undone', files: 2 });
    expect(readFileSync(file('index.ts'), 'utf8')).toBe('export const a = 2;\n'); // your uncommitted edit survived
    expect(existsSync(file('new.ts'))).toBe(false);
    await expect(call('undo', { id: runId })).rejects.toThrow('already undone');
  });

  it('allows one editing run per project, and records what a stopped run changed', async () => {
    const ask = () => call<{ runId: string }>('ask', { task: 'agent', write: true, projectId, prompt: 'EDIT SLOW' });
    const { runId } = await ask();
    await expect(ask()).rejects.toThrow('Another run is changing this project');
    for (let i = 0; i < 200 && !existsSync(join(dir, 'app', 'new.ts')); i++) await new Promise((r) => setTimeout(r, 20));
    await call('cancel', { runId });
    expect(await waitFor(runId)).toMatchObject({ status: 'cancelled', filesChanged: 2 });
    expect(await call('undo', { id: runId })).toMatchObject({ state: 'undone' });
  });

  it('only lets agents edit, and only in a git project', async () => {
    await expect(call('ask', { write: true, projectId, prompt: 'EDIT' })).rejects.toThrow('Only agents can edit');
    await expect(call('ask', { task: 'agent', write: true, prompt: 'EDIT' })).rejects.toThrow('Only agents can edit');
    expect(await waitFor((await call<{ runId: string }>('ask', { projectId, prompt: 'EDIT' })).runId)).toMatchObject({ status: 'error', write: false });

    mkdirSync(join(dir, 'plain'));
    const plain = (await k.invoke('projects', 'add', { path: join(dir, 'plain') })) as { id: string };
    await expect(call('ask', { task: 'agent', write: true, projectId: plain.id, prompt: 'EDIT' })).rejects.toThrow("isn't a git repository");
  });

  it('uses model profiles and refuses providers that are not connected', async () => {
    await call('setProfile', { task: 'review', provider: 'claude-code', model: 'opus' });
    expect((await call<Record<string, unknown>>('profiles'))['review']).toEqual({ provider: 'claude-code', model: 'opus' });
    await expect(call('setProfile', { task: 'ask', provider: 'claude-code', model: '--evil' })).rejects.toThrow('Invalid model');
    await expect(call('ask', { prompt: 'hi', provider: 'codex' })).rejects.toThrow(/not installed|not logged in/);
    await expect(call('ask', { prompt: '  ' })).rejects.toThrow('Ask something first');
  });
});
