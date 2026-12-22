import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createKernel, type Kernel } from '@kaizen/core';
import projects from '@kaizen/projects/server';
import changes from '@kaizen/changes/server';
import { createLlmModule, type RunDetail } from '@kaizen/llm-hub/server';
import { createAgentsModule, type AgentInput, type AgentWithSync } from './server';
import { parseInstructions, renderClaude, renderCodex, toName } from './files';

const silent = { info: () => {}, warn: () => {}, error: () => {} };
let dir: string;
let claudeHome: string;
let codexHome: string;
let k: Kernel;
let projectId: string;
const call = <T>(proc: string, input?: unknown) => k.invoke('agents', proc, input) as Promise<T>;

const base: AgentInput = {
  name: 'reviewer',
  description: 'Reviews code.',
  instructions: 'Find bugs first.',
  access: 'read',
  engine: 'claude-code',
  models: { 'claude-code': 'sonnet', codex: 'default' },
  projectIds: [],
};

/** Fake CLI: logged in; echoes its system prompt and which binary ran. */
function fakeCli(path: string, kind: 'claude' | 'codex', util = 0.1) {
  writeFileSync(
    path,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
const say = (o) => console.log(JSON.stringify(o));
if (args[0] === '--version') { console.log('1.0.0'); process.exit(0); }
if ('${kind}' === 'claude' && args[0] === 'auth') { say({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'pro' }); process.exit(0); }
if ('${kind}' === 'codex' && args[0] === 'login') { console.error('Logged in using ChatGPT'); process.exit(0); }
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const sys = args.includes('--system-prompt') ? args[args.indexOf('--system-prompt') + 1] : input;
  const model = args.includes('--model') ? args[args.indexOf('--model') + 1] : args.includes('-m') ? args[args.indexOf('-m') + 1] : 'default';
  const text = 'engine=${kind} model=' + model + ' ' + sys;
  if ('${kind}' === 'claude') {
    say({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
    say({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { five_hour: { utilization: ${util}, resetsAt: 4102444800, status: 'allowed' } } } });
    say({ type: 'result', subtype: 'success', is_error: false, result: text, duration_ms: 1, usage: { input_tokens: 1, output_tokens: 1 } });
  } else {
    say({ type: 'item.completed', item: { type: 'agent_message', text } });
    say({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });
  }
});
`,
  );
  chmodSync(path, 0o755);
}

async function boot(claudeUtil = 0.1) {
  const claude = join(dir, 'claude');
  const codex = join(dir, 'codex');
  fakeCli(claude, 'claude', claudeUtil);
  fakeCli(codex, 'codex');
  const env = { CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: codexHome };
  k = await createKernel({
    dataDir: dir,
    dbPath: ':memory:',
    modules: [projects, changes, createLlmModule({ binaries: { 'claude-code': claude, codex } }), createAgentsModule({ env })],
    log: silent,
  });
  const repo = join(dir, 'app');
  mkdirSync(repo, { recursive: true });
  projectId = ((await k.invoke('projects', 'add', { path: repo })) as { id: string }).id;
}

async function waitFor(runId: string): Promise<RunDetail> {
  for (let i = 0; i < 200; i++) {
    const r = (await k.invoke('llm', 'run', { id: runId })) as RunDetail;
    if (r.status !== 'running') return r;
    await new Promise((res) => setTimeout(res, 20));
  }
  throw new Error('run did not finish');
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'kaizen-agents-')));
  claudeHome = join(dir, 'claude-home');
  codexHome = join(dir, 'codex-home');
});
afterEach(async () => {
  await k?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('rendering', () => {
  const def = { ...base, projectNames: ['payments-api'] };
  it('renders a read-only Claude Code subagent', () => {
    const md = renderClaude(def);
    expect(md).toMatch(/^---\nname: reviewer\ndescription: "Only for the payments-api project\. Reviews code\."\ntools: Read, Grep, Glob\nmodel: sonnet\n---\n/);
    expect(md).toContain('You are read-only');
  });
  it('renders a Codex skill without Claude-only fields', () => {
    const md = renderCodex({ ...def, access: 'edit' });
    expect(md).not.toMatch(/tools:|model:/);
    expect(md).not.toContain('You are read-only');
  });
  it('parses edited files back', () => {
    const md = renderClaude(def).replace('Find bugs first.', 'Find bugs first.\nThen check tests.');
    expect(parseInstructions(md)).toEqual({ description: 'Reviews code.', instructions: 'Find bugs first.\nThen check tests.' });
  });
  it('makes safe names', () => {
    expect(toName('  My Code Reviewer! ')).toBe('my-code-reviewer');
  });
});

describe('agents', () => {
  it('validates input', async () => {
    await boot();
    await expect(call('create', { ...base, name: '../evil' })).rejects.toThrow('Name');
    await expect(call('create', { ...base, models: { 'claude-code': '--yolo', codex: 'default' } })).rejects.toThrow('Invalid model');
    await call('create', base);
    await expect(call('create', base)).rejects.toThrow('already exists');
  });

  it('syncs to both tools, follows edits and renames, and cleans up', async () => {
    await boot();
    const a = await call<AgentWithSync>('create', base);
    expect(a.files['claude-code'].state).toBe('off');
    expect(existsSync(join(claudeHome, 'agents'))).toBe(false); // nothing written until asked

    await call('setSync', { id: a.id, engine: 'claude-code', enabled: true });
    await call('setSync', { id: a.id, engine: 'codex', enabled: true });
    const claudeFile = join(claudeHome, 'agents', 'reviewer.md');
    const codexFile = join(codexHome, 'skills', 'reviewer', 'SKILL.md');
    expect(readFileSync(claudeFile, 'utf8')).toContain('Find bugs first.');
    expect(readFileSync(codexFile, 'utf8')).toContain('name: reviewer');

    // Saving rewrites both files.
    await call('update', { ...base, id: a.id, instructions: 'Security first.' });
    expect(readFileSync(claudeFile, 'utf8')).toContain('Security first.');
    expect(readFileSync(codexFile, 'utf8')).toContain('Security first.');

    // Renaming moves the files.
    await call('update', { ...base, id: a.id, name: 'security-reviewer', instructions: 'Security first.' });
    expect(existsSync(claudeFile)).toBe(false);
    expect(existsSync(join(codexHome, 'skills', 'reviewer'))).toBe(false);
    expect(existsSync(join(claudeHome, 'agents', 'security-reviewer.md'))).toBe(true);

    // Deleting removes them.
    expect(await call('remove', { id: a.id })).toEqual({ kept: [] });
    expect(existsSync(join(claudeHome, 'agents', 'security-reviewer.md'))).toBe(false);
    expect(existsSync(join(codexHome, 'skills', 'security-reviewer'))).toBe(false);
  });

  it('never overwrites files it did not write, and protects outside edits', async () => {
    await boot();
    mkdirSync(join(claudeHome, 'agents'), { recursive: true });
    writeFileSync(join(claudeHome, 'agents', 'reviewer.md'), 'my own agent');
    const a = await call<AgentWithSync>('create', base);
    expect(a.files['claude-code'].state).toBe('conflict');
    await expect(call('setSync', { id: a.id, engine: 'claude-code', enabled: true })).rejects.toThrow("wasn't created by Kaizen");
    expect(readFileSync(join(claudeHome, 'agents', 'reviewer.md'), 'utf8')).toBe('my own agent');

    // Edited outside Kaizen: saving doesn't clobber it; import pulls it in.
    await call('setSync', { id: a.id, engine: 'codex', enabled: true });
    const codexFile = join(codexHome, 'skills', 'reviewer', 'SKILL.md');
    writeFileSync(codexFile, readFileSync(codexFile, 'utf8').replace('Find bugs first.', 'Find bugs first. Edited in my editor.'));
    expect((await call<AgentWithSync>('get', { id: a.id })).files.codex.state).toBe('modified');
    const { problems } = await call<{ problems: string[] }>('update', { ...base, id: a.id, description: 'Changed.' });
    expect(problems[0]).toMatch(/edited outside Kaizen/);
    expect(readFileSync(codexFile, 'utf8')).toContain('Edited in my editor.');

    const imported = await call<{ agent: AgentWithSync }>('importChanges', { id: a.id, engine: 'codex' });
    expect(imported.agent.instructions).toBe('Find bugs first. Edited in my editor.');
    expect(imported.agent.files.codex.state).toBe('synced');

    // Turning sync off keeps a file that was edited again.
    writeFileSync(codexFile, 'edited again');
    const off = await call<{ note?: string }>('setSync', { id: a.id, engine: 'codex', enabled: false });
    expect(off.note).toMatch(/left in place/);
    expect(readFileSync(codexFile, 'utf8')).toBe('edited again');
  });

  it('creates agents from starters with unique names', async () => {
    await boot();
    const a = await call<AgentWithSync>('createFromStarter', { starterId: 'reviewer' });
    const b = await call<AgentWithSync>('createFromStarter', { starterId: 'reviewer' });
    expect([a.name, b.name]).toEqual(['reviewer', 'reviewer-2']);
  });

  it('runs on its preferred engine with its own instructions and model', async () => {
    await boot();
    const a = await call<AgentWithSync>('create', base);
    const { runId, provider, fellBack } = await call<{ runId: string; provider: string; fellBack: boolean }>('run', { id: a.id, projectId, prompt: 'go' });
    expect([provider, fellBack]).toEqual(['claude-code', false]);
    const run = await waitFor(runId);
    expect(run.title).toBe('reviewer: go');
    expect(run.result).toContain('engine=claude model=sonnet');
    expect(run.result).toContain('# Your role\n\nFind bugs first.');
  });

  it('falls back to the other subscription near the plan limit', async () => {
    await boot(0.97);
    const a = await call<AgentWithSync>('create', base);
    await waitFor((await call<{ runId: string }>('run', { id: a.id, projectId, prompt: 'first' })).runId); // records the 97% limit
    const second = await call<{ runId: string; provider: string; fellBack: boolean }>('run', { id: a.id, projectId, prompt: 'second' });
    expect([second.provider, second.fellBack]).toEqual(['codex', true]);
    expect((await waitFor(second.runId)).result).toContain('engine=codex');
  });

  it('gives write access only to agents that can edit', async () => {
    await boot();
    execFileSync('git', ['init', '-q'], { cwd: join(dir, 'app') });
    const editor = await call<AgentWithSync>('create', { ...base, name: 'editor', access: 'edit' });
    const reader = await call<AgentWithSync>('create', base);
    const run = async (id: string) => waitFor((await call<{ runId: string }>('run', { id, projectId, prompt: 'go' })).runId);
    expect(await run(editor.id)).toMatchObject({ write: true, filesChanged: 0 });
    expect(await run(reader.id)).toMatchObject({ write: false, filesChanged: null });
  });

  it('answers inside an Ask chat', async () => {
    await boot();
    const a = await call<AgentWithSync>('create', base);
    const first = await call<{ runId: string; chatId: string }>('run', { id: a.id, projectId, prompt: 'one', newChat: { title: 'Topic' } });
    await waitFor(first.runId);
    const second = await call<{ runId: string; chatId: string }>('run', { id: a.id, projectId, prompt: 'two', chatId: first.chatId });
    expect(second.chatId).toBe(first.chatId);
    expect(await waitFor(second.runId)).toMatchObject({ chatId: first.chatId, agent: 'reviewer' });
  });

  it('respects project scope', async () => {
    await boot();
    const a = await call<AgentWithSync>('create', { ...base, projectIds: ['other-project'] });
    await expect(call('run', { id: a.id, projectId, prompt: 'go' })).rejects.toThrow("isn't set up for this project");
  });
});
