import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createKernel, type Kernel } from '@kaizen/core';
import type { KaizenEvent } from '@kaizen/module-sdk';
import projects from '@kaizen/projects/server';
import changes from '@kaizen/changes/server';
import { createLlmModule, type ChatDetail, type ChatSummary, type RunChanges, type RunDetail, type RunSummary } from './server';

const silent = { info: () => {}, warn: () => {}, error: () => {} };
let dir: string;
let k: Kernel;
let projectId: string;
let withCodex = false;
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
  const resume = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null;
  if (resume && fs.existsSync(__dirname + '/sessions-gone')) { console.error('No conversation found with session ID: ' + resume); process.exit(1); }
  const session_id = resume || (args.includes('--no-session-persistence') ? undefined : require('crypto').randomUUID());
  const last = input.split('new message:').pop(); // earlier answers echo earlier prompts
  if (last.includes('EDIT')) {
    if (!args.includes('acceptEdits')) { say({ type: 'result', is_error: true, result: 'not allowed to edit' }); process.exit(1); }
    fs.appendFileSync('index.ts', '// agent\\n');
    fs.writeFileSync('new.ts', 'agent\\n');
  }
  if (last.includes('SLOW')) return setTimeout(() => {}, 60000);
  if (input.includes('FAIL')) { say({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Usage limit reached' }); process.exit(1); }
  say({ type: 'system', subtype: 'init', model: 'claude-test', session_id });
  say({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'resume=' + resume + '\\n' } } });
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

/** A fake `codex` that, like the real one, reports token totals for the whole session. */
function fakeCodex(path: string) {
  writeFileSync(
    path,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
const say = (o) => console.log(JSON.stringify(o));
if (args[0] === '--version') { console.log('codex-cli 9.9.9'); process.exit(0); }
if (args[0] === 'login') { console.log('Logged in using ChatGPT'); process.exit(0); }
if (args[0] !== 'exec') process.exit(1);
const resumed = args[1] === 'resume';
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  say({ type: 'thread.started', thread_id: '01a29b69-8c4b-70b1-a510-a11e7477f08d' });
  say({ type: 'item.completed', item: { type: 'agent_message', text: 'codex resumed=' + resumed + ' ' + input } });
  say({ type: 'turn.completed', usage: { input_tokens: resumed ? 250 : 100, output_tokens: resumed ? 30 : 10 } });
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

  if (withCodex) fakeCodex(join(dir, 'codex'));
  const claude = join(dir, 'claude');
  fakeClaude(claude);
  const llm = createLlmModule({ binaries: { 'claude-code': claude, codex: join(dir, withCodex ? 'codex' : 'no-codex') } });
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
    await expect(ask()).rejects.toThrow('Something else is changing this project');
    // Nor can you switch branches under it.
    await expect(k.invoke('projects', 'createBranch', { id: projectId, name: 'x', base: null, switchTo: true })).rejects.toThrow('Something else is changing');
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

  describe('chats', () => {
    // Set before the outer beforeEach builds the module.
    beforeAll(() => void (withCodex = true));
    afterAll(() => void (withCodex = false));
    type Started = { runId: string; chatId: string };
    const send = async (input: object) => {
      const started = await call<Started>('ask', { projectId, ...input });
      return { ...started, run: await waitFor(started.runId) };
    };

    it('continues one conversation by resuming its session, apart from other chats', async () => {
      const a = await send({ prompt: 'ALPHA', newChat: { title: 'Auth redesign' } });
      expect(a.run.result).toContain('resume=null');
      const b = await send({ prompt: 'BETA', newChat: {} });
      const a2 = await send({ prompt: 'GAMMA', chatId: a.chatId });
      expect(a2.run.result).toMatch(/resume=[0-9a-f-]{36}/);
      expect(a2.run.result).not.toContain('ALPHA'); // the session holds it; no need to resend
      expect(a2.run.result).not.toContain('BETA');

      const list = await call<ChatSummary[]>('chats', { projectId });
      expect(list.map((c) => [c.title, c.messages, c.running])).toEqual([['Auth redesign', 2, false], ['BETA', 1, false]]);
      expect((await call<ChatDetail>('chat', { id: a.chatId })).runIds).toEqual([a.runId, a2.runId]);
      expect(b.chatId).not.toBe(a.chatId);
    });

    it('resends the transcript when the saved session is gone, or after a stopped answer', async () => {
      const { chatId } = await send({ prompt: 'ALPHA', newChat: {} });
      writeFileSync(join(dir, 'sessions-gone'), '');
      const again = await send({ prompt: 'BETA', chatId });
      expect(again.run).toMatchObject({ status: 'done', error: null });
      expect(again.run.result).toContain('resume=null');
      expect(again.run.result).toMatch(/<conversation_so_far>[^]*User: ALPHA[^]*BETA/);
      rmSync(join(dir, 'sessions-gone'));

      const slow = await call<Started>('ask', { projectId, prompt: 'SLOW', chatId });
      await expect(call('ask', { projectId, prompt: 'too soon', chatId })).rejects.toThrow('still answering');
      await expect(call('deleteChat', { id: chatId })).rejects.toThrow('still answering');
      await call('cancel', { runId: slow.runId });
      await waitFor(slow.runId);
      const after = await send({ prompt: 'GO ON', chatId });
      expect(after.run.result).toMatch(/resume=null[^]*User: SLOW[^]*\[no answer\][^]*GO ON/);
    });

    it('carries the conversation over when you switch subscription, and counts Codex usage per message', async () => {
      const { chatId } = await send({ prompt: 'ALPHA', newChat: {} });
      const switched = await send({ prompt: 'BETA', chatId, provider: 'codex' });
      expect(switched.run).toMatchObject({ provider: 'codex', inputTokens: 100, outputTokens: 10 });
      expect(switched.run.result).toContain('User: ALPHA');
      const stays = await send({ prompt: 'GAMMA', chatId }); // sticks with Codex
      expect(stays.run).toMatchObject({ provider: 'codex', inputTokens: 150, outputTokens: 20 });
      expect(stays.run.result).toContain('resumed=true');
      // Claude's own session is still there: it gets only what it missed.
      const back = await send({ prompt: 'DELTA', chatId, provider: 'claude-code' });
      expect(back.run.result).toMatch(/resume=[0-9a-f-]{36}[^]*<messages_since_your_last_one>\n\nUser: BETA[^]*GAMMA[^]*DELTA/);
    });

    it('lets an agent answer one message, edit files, and hands the chat back', async () => {
      const { chatId } = await send({ prompt: 'PLAN', newChat: {} });
      const agent = { task: 'agent', write: true, label: 'executer', instructions: 'Build it.', chatId };
      const built = await send({ ...agent, prompt: 'EDIT it', provider: 'codex' });
      expect(built.run).toMatchObject({ agent: 'executer', provider: 'codex', write: true, chatId });
      expect(built.run.result).toMatch(/Build it\.[^]*User: PLAN[^]*EDIT it/);
      expect((await call<ChatSummary[]>('chats', { projectId }))[0]!.provider).toBe('claude-code'); // the chat's own choice is kept

      const next = await send({ prompt: 'THANKS', chatId });
      expect(next.run).toMatchObject({ agent: null, provider: 'claude-code', write: false });
      expect(next.run.result).toMatch(/resume=[0-9a-f-]{36}[^]*Agent "executer": [^]*THANKS/);

      const edited = await send({ ...agent, prompt: 'EDIT', provider: 'claude-code' });
      expect(edited.run).toMatchObject({ status: 'done', filesChanged: 2 });
      expect((await call<ChatDetail>('chat', { id: chatId })).hasEdits).toBe(true);
      await call('undo', { id: edited.runId });
      expect((await call<ChatDetail>('chat', { id: chatId })).hasEdits).toBe(false);
      const told = await send({ prompt: 'AND NOW', chatId });
      expect(told.run.result).toMatch(/resume=null[^]*the user undid those changes[^]*AND NOW/);
      expect(await call('runs', { projectId, task: 'agent', standalone: true })).toEqual([]);
    });

    it("doesn't keep the project locked when a chat is busy", async () => {
      const { chatId } = await call<Started>('ask', { projectId, prompt: 'SLOW', newChat: {} });
      const agent = { task: 'agent', write: true, projectId, prompt: 'EDIT' };
      await expect(call('ask', { ...agent, chatId })).rejects.toThrow('still answering');
      expect(await waitFor((await call<Started>('ask', agent)).runId)).toMatchObject({ status: 'done' });
    });

    it('keeps separate notes for each chat, and never sends them', async () => {
      const a = await send({ prompt: 'ALPHA', newChat: {} });
      const b = await send({ prompt: 'BETA', newChat: {} });
      expect(await call('chatNotes', { id: a.chatId })).toBe('');
      const order = (await call<ChatSummary[]>('chats', { projectId })).map((c) => c.id);

      await call('saveChatNotes', { id: a.chatId, notes: 'SECRET\n- try this' });
      expect(await call('chatNotes', { id: a.chatId })).toBe('SECRET\n- try this');
      expect(await call('chatNotes', { id: b.chatId })).toBe('');
      expect((await call<ChatSummary[]>('chats', { projectId })).map((c) => c.id)).toEqual(order);

      const next = await send({ prompt: 'GAMMA', chatId: a.chatId, provider: 'codex' }); // resends the whole transcript
      expect(next.run.result).toContain('GAMMA');
      expect(next.run.result).not.toContain('SECRET');

      await call('deleteChat', { id: a.chatId });
      await expect(call('chatNotes', { id: a.chatId })).rejects.toThrow('Chat not found');
    });

    it('shows chats messaged in the last 30 minutes on fixed numbers', async () => {
      const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
      const message = (id: string, minutes: number) => k.db.prepare('UPDATE llm_chats SET updated_at = ? WHERE id = ?').run(ago(minutes), id);
      const add = (id: string, minutes: number) =>
        k.db.prepare("INSERT INTO llm_chats (id, project_id, title, provider, updated_at) VALUES (?, ?, ?, 'claude-code', ?)").run(id, projectId, id, ago(minutes));
      const bar = async () => Object.fromEntries((await call<{ slot: number; id: string }[]>('activeChats')).map((c) => [c.slot, c.id]));
      const recent = async () => (await call<{ id: string }[]>('recentChats')).map((c) => c.id);

      add('old', 31);
      add('a', 29);
      add('b', 10);
      expect(await bar()).toEqual({ 1: 'a', 2: 'b' });
      await call('openedChat', { id: 'old' }); // opening isn't messaging
      expect(await bar()).toEqual({ 1: 'a', 2: 'b' });
      expect(await recent()).toEqual(['old', 'b', 'a']);

      message('a', 45);
      expect(await bar()).toEqual({ 2: 'b' });
      k.db.prepare("INSERT INTO llm_runs (id, task, provider, title, prompt, status, created_at, chat_id) VALUES ('r', 'ask', 'claude-code', 't', 'p', 'running', ?, 'a')").run(ago(45));
      expect(await bar()).toEqual({ 1: 'a', 2: 'b' }); // still answering
      k.db.prepare("DELETE FROM llm_runs WHERE id = 'r'").run();
      message('old', 0);
      expect(await bar()).toEqual({ 1: 'old', 2: 'b' });

      await call('dropActiveChat', { id: 'b' });
      expect(await bar()).toEqual({ 1: 'old' });
      message('b', 5);
      expect(await bar()).toEqual({ 1: 'old', 2: 'b' });

      for (const [i, id] of ['c', 'd', 'e', 'f'].entries()) add(id, 4 - i);
      expect(await bar()).toEqual({ 1: 'old', 2: 'c', 3: 'd', 4: 'e', 5: 'f' }); // six is one too many: b is the oldest
      await call('deleteChat', { id: 'c' });
      expect(await bar()).toEqual({ 1: 'old', 2: 'b', 3: 'd', 4: 'e', 5: 'f' });
      await expect(call('openedChat', { id: 'nope' })).rejects.toThrow('Chat not found');
      await k.invoke('projects', 'remove', { id: projectId });
      expect(await bar()).toEqual({});
      expect(await recent()).toEqual([]);
    });

    it('leaves one-off questions and agent runs out, and renames and deletes', async () => {
      const old = await waitFor((await call<Started>('ask', { projectId, prompt: 'one-off' })).runId);
      expect(old.chatId).toBeNull();
      expect(await call('chats', { projectId })).toEqual([]);

      const { chatId, runId } = await send({ prompt: 'ALPHA', newChat: {} });
      expect(await call('renameChat', { id: chatId, title: '  Better  name ' })).toMatchObject({ title: 'Better name' });
      await expect(call('ask', { projectId: 'other', prompt: 'x', chatId })).rejects.toThrow('another project');
      await call('deleteChat', { id: chatId });
      await expect(call('run', { id: runId })).rejects.toThrow('Run not found');
      expect((await call<RunSummary[]>('runs', { projectId })).map((r) => r.id)).toEqual([old.id]);
    });
  });

  it('uses model profiles and refuses providers that are not connected', async () => {
    await call('setProfile', { task: 'review', provider: 'claude-code', model: 'opus' });
    expect((await call<Record<string, unknown>>('profiles'))['review']).toEqual({ provider: 'claude-code', model: 'opus' });
    await expect(call('setProfile', { task: 'ask', provider: 'claude-code', model: '--evil' })).rejects.toThrow('Invalid model');
    await expect(call('ask', { prompt: 'hi', provider: 'codex' })).rejects.toThrow(/not installed|not logged in/);
    await expect(call('ask', { prompt: '  ' })).rejects.toThrow('Ask something first');
  });
});
