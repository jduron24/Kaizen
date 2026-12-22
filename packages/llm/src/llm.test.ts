import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createClaudeParser, createCodexParser, parseClaudeAuth, parseCodexAuth } from './parse';
import { SessionNotFoundError, cliEnv, providerStatus, runPrompt } from './providers';
import type { RunEvent } from './types';

const j = (o: unknown) => JSON.stringify(o);

describe('claude stream parser', () => {
  it('streams partial text, reports tools, limits and the final result', () => {
    const p = createClaudeParser();
    const events = [
      j({ type: 'system', subtype: 'hook_started' }),
      j({ type: 'system', subtype: 'init', model: 'claude-sonnet-5-5' }),
      j({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hel' } } }),
      j({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'lo' } } }),
      j({ type: 'assistant', message: { content: [{ type: 'text', text: 'Hello' }, { type: 'tool_use', name: 'Read', input: { file_path: 'src/a.ts' } }] } }),
      j({ type: 'assistant', message: { content: [{ type: 'text', text: 'Done.' }] } }),
      j({
        type: 'rate_limit_event',
        rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.33, resetsAt: 1797772200, status: 'allowed' } } },
      }),
      j({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'Hello\n\nDone.',
        duration_ms: 1200,
        total_cost_usd: 0.01,
        usage: { input_tokens: 2, cache_creation_input_tokens: 600, cache_read_input_tokens: 100, output_tokens: 9 },
      }),
      'not json',
    ].flatMap(p);

    expect(events.filter((e) => e.type === 'text').map((e) => (e as { text: string }).text).join('')).toBe('Hello\n\nDone.');
    expect(events).toContainEqual({ type: 'tool', name: 'Read', detail: 'src/a.ts' });
    expect(events).toContainEqual({ type: 'limits', windows: [{ name: '5-hour', utilization: 0.33, resetsAt: new Date(1797772200000).toISOString(), status: 'allowed' }] });
    expect(events.at(-1)).toEqual({
      type: 'done',
      result: 'Hello\n\nDone.',
      usage: { inputTokens: 702, outputTokens: 9, cachedTokens: 100 },
      durationMs: 1200,
      costUsd: 0.01,
      model: 'claude-sonnet-5-5',
    });
  });

  it('turns an error result into an error event', () => {
    const p = createClaudeParser();
    expect(p(j({ type: 'result', subtype: 'error_max_turns', is_error: true, result: '' }))).toEqual([
      { type: 'error', message: 'Claude Code stopped: error_max_turns' },
    ]);
  });
});

describe('codex parser', () => {
  it('collects agent messages, commands, usage and failures', () => {
    const p = createCodexParser();
    const events = [
      j({ type: 'thread.started', thread_id: 't' }),
      j({ type: 'item.completed', item: { type: 'command_execution', command: 'rg TODO' } }),
      j({ type: 'item.completed', item: { type: 'agent_message', text: 'First' } }),
      j({ type: 'item.completed', item: { type: 'agent_message', text: 'Second' } }),
      j({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 5, reasoning_output_tokens: 3 } }),
    ].flatMap(p);
    expect(events).toEqual([
      { type: 'tool', name: 'shell', detail: 'rg TODO' },
      { type: 'text', text: 'First' },
      { type: 'text', text: '\n\nSecond' },
      { type: 'usage', usage: { inputTokens: 100, outputTokens: 8, cachedTokens: 40 } },
    ]);
    expect(p(j({ type: 'turn.failed', error: { message: 'usage limit reached' } }))).toEqual([
      { type: 'error', message: 'usage limit reached' },
    ]);
  });
});

describe('auth parsing', () => {
  it('reads claude auth status JSON without keeping personal fields', () => {
    const a = parseClaudeAuth(j({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'pro', email: 'me@example.com' }));
    expect(a).toEqual({ loggedIn: true, method: 'claude.ai', plan: 'pro', usingApiKey: false });
    expect(parseClaudeAuth('garbage').loggedIn).toBe(false);
    expect(parseClaudeAuth(j({ loggedIn: true, authMethod: 'apiKey' })).usingApiKey).toBe(true);
  });

  it('reads codex login status text', () => {
    expect(parseCodexAuth('Logged in using ChatGPT\n')).toEqual({ loggedIn: true, method: 'ChatGPT', plan: null, usingApiKey: false });
    expect(parseCodexAuth('Logged in using an API key - sk-***')).toMatchObject({ loggedIn: true, usingApiKey: true });
    expect(parseCodexAuth('Not logged in').loggedIn).toBe(false);
  });
});

describe('cli environment', () => {
  it('removes API keys so calls always use the subscription', () => {
    process.env['ANTHROPIC_API_KEY'] = 'sk-test';
    process.env['OPENAI_API_KEY'] = 'sk-test';
    expect(cliEnv('claude-code')['ANTHROPIC_API_KEY']).toBeUndefined();
    expect(cliEnv('codex')['OPENAI_API_KEY']).toBeUndefined();
    delete process.env['ANTHROPIC_API_KEY'];
    delete process.env['OPENAI_API_KEY'];
  });
});

// ── Adapters, against fake CLIs ──────────────────────────────────────────────

let dir: string;
function fakeCli(name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env node\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'kaizen-llm-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('runPrompt', () => {
  it('streams a Claude run, passing the prompt on stdin and lean, read-only flags', async () => {
    const bin = fakeCli(
      'claude',
      `let input = '';
       process.stdin.on('data', (d) => (input += d));
       process.stdin.on('end', () => {
         const args = process.argv.slice(2);
         const say = (o) => console.log(JSON.stringify(o));
         say({ type: 'system', subtype: 'init', model: 'fake-model' });
         say({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'You said: ' + input } } });
         say({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(args), duration_ms: 5, usage: { input_tokens: 1, output_tokens: 2 } });
       });`,
    );
    const events: RunEvent[] = [];
    const done = await runPrompt('claude-code', { prompt: 'hi', system: 'Be brief', model: 'sonnet', tools: 'read', cwd: dir, binary: bin }, (e) =>
      events.push(e),
    );
    expect(events.find((e) => e.type === 'text')).toEqual({ type: 'text', text: 'You said: hi' });
    const args = JSON.parse(done.result) as string[];
    expect(args).toEqual(expect.arrayContaining(['-p', '--safe-mode', '--no-session-persistence', '--system-prompt', 'Be brief', '--model', 'sonnet', 'Read,Grep,Glob', 'dontAsk']));
    expect(args).not.toContain('hi'); // prompt went through stdin, not argv
    expect(args).not.toContain('--allowedTools'); // a blanket allow rule would let it read outside the project
    expect(done.model).toBe('fake-model');
  });

  it('builds the final result for Codex from streamed messages, sandboxed read-only', async () => {
    const bin = fakeCli(
      'codex',
      `let input = '';
       process.stdin.on('data', (d) => (input += d));
       process.stdin.on('end', () => {
         const say = (o) => console.log(JSON.stringify(o));
         const args = process.argv.slice(2);
         say({ type: 'item.completed', item: { type: 'agent_message', text: args.includes('read-only') ? 'sandboxed' : 'UNSAFE' } });
         say({ type: 'item.completed', item: { type: 'agent_message', text: input.split('---')[0].trim() } });
         say({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 3 } });
       });`,
    );
    const done = await runPrompt('codex', { prompt: 'q', system: 'Rules', cwd: dir, binary: bin }, () => {});
    expect(done.result).toBe('sandboxed\n\nRules');
    expect(done.usage).toEqual({ inputTokens: 10, outputTokens: 3, cachedTokens: 0 });
  });

  it('lets write runs edit the project folder and nothing more', async () => {
    const echo = `process.stdin.resume(); process.stdin.on('end', () => {
      const text = JSON.stringify(process.argv.slice(2));
      console.log(JSON.stringify({ type: 'result', subtype: 'success', result: text }));
      console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }));
    });`;
    const run = async (p: 'claude-code' | 'codex') =>
      JSON.parse((await runPrompt(p, { prompt: 'q', tools: 'write', cwd: dir, binary: fakeCli(`write-${p}`, echo) }, () => {})).result) as string[];
    const claude = await run('claude-code');
    expect(claude[claude.indexOf('--tools') + 1]).toBe('Read,Grep,Glob,Edit,Write'); // no shell
    expect(claude[claude.indexOf('--permission-mode') + 1]).toBe('acceptEdits');
    const codex = await run('codex');
    expect(codex[codex.indexOf('--sandbox') + 1]).toBe('workspace-write');
    expect(codex).toEqual(expect.arrayContaining(['sandbox_workspace_write.network_access=false', 'sandbox_workspace_write.writable_roots=[]']));
  });

  it('starts, resumes and reports sessions, staying read-only', async () => {
    const id = '01a29b69-8c4b-70b1-a510-a11e7477f08d';
    const echo = `process.stdin.resume(); process.stdin.on('end', () => {
      const text = JSON.stringify(process.argv.slice(2));
      console.log(JSON.stringify({ type: 'system', subtype: 'init', model: 'm', session_id: '${id}' }));
      console.log(JSON.stringify({ type: 'thread.started', thread_id: '${id}' }));
      console.log(JSON.stringify({ type: 'result', subtype: 'success', result: text }));
      console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }));
    });`;
    const run = async (p: 'claude-code' | 'codex', resume: string | null) => {
      const events: RunEvent[] = [];
      const done = await runPrompt(p, { prompt: 'q', tools: 'read', cwd: dir, session: { resume }, binary: fakeCli(`session-${p}`, echo) }, (e) => events.push(e));
      expect(events).toContainEqual({ type: 'session', id });
      return JSON.parse(done.result) as string[];
    };
    const claude = await run('claude-code', null);
    expect(claude).not.toContain('--no-session-persistence');
    expect(claude).not.toContain('--resume');
    const claudeAgain = await run('claude-code', id);
    expect(claudeAgain[claudeAgain.indexOf('--resume') + 1]).toBe(id);
    expect(claudeAgain).toEqual(expect.arrayContaining(['Read,Grep,Glob', 'dontAsk']));
    expect(claudeAgain[claudeAgain.indexOf('--system-prompt-snapshot') + 1]).toBe('off'); // each message can have its own role
    expect(await run('codex', null)).not.toContain('--ephemeral');
    const codexAgain = await run('codex', id);
    expect(codexAgain.slice(0, 2)).toEqual(['exec', 'resume']);
    expect(codexAgain).toEqual(expect.arrayContaining([id, 'sandbox_mode="read-only"']));
    await expect(run('codex', '--last')).rejects.toThrow('Invalid session id');
  });

  it.each([
    ['claude-code', 'No conversation found with session ID: x'],
    ['codex', 'Error: thread/resume failed: no rollout found for thread id x'],
  ] as const)('recognizes a missing %s session', async (p, message) => {
    const bin = fakeCli(`gone-${p}`, `console.error(${JSON.stringify(message)}); process.exitCode = 1;`);
    const session = { resume: '01a29b69-8c4b-70b1-a510-a11e7477f08d' };
    await expect(runPrompt(p, { prompt: 'q', cwd: dir, session, binary: bin }, () => {})).rejects.toBeInstanceOf(SessionNotFoundError);
  });

  it('settles a cancelled run only after the CLI has exited', async () => {
    const mark = join(dir, 'exited');
    const bin = fakeCli(
      'claude-lingers',
      `process.on('SIGTERM', () => setTimeout(() => { require('fs').writeFileSync(${JSON.stringify(mark)}, ''); process.exit(0); }, 200));
       console.log(JSON.stringify({ type: 'system', subtype: 'init', model: 'm' }));
       setTimeout(() => {}, 60000);`,
    );
    const ac = new AbortController();
    const p = runPrompt('claude-code', { prompt: 'x', cwd: dir, binary: bin, signal: ac.signal }, () => ac.abort());
    await expect(p).rejects.toThrow('Cancelled');
    expect(existsSync(mark)).toBe(true);
  });

  it('reports CLI errors, non-zero exits and cancellation', async () => {
    const failing = fakeCli('codex-fail', `console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'usage limit reached' } }));`);
    await expect(runPrompt('codex', { prompt: 'x', cwd: dir, binary: failing }, () => {})).rejects.toThrow('usage limit reached');

    const crash = fakeCli('claude-crash', `process.stdin.resume(); process.stdin.on('end', () => { console.error('Not logged in'); process.exit(1); });`);
    await expect(runPrompt('claude-code', { prompt: 'x', cwd: dir, binary: crash }, () => {})).rejects.toThrow('Not logged in');

    const slow = fakeCli('claude-slow', `setTimeout(() => {}, 60000);`);
    const ac = new AbortController();
    const p = runPrompt('claude-code', { prompt: 'x', cwd: dir, binary: slow, signal: ac.signal }, () => {});
    setTimeout(() => ac.abort(), 50);
    await expect(p).rejects.toThrow('Cancelled');
  });

  it('rejects unsafe model names', async () => {
    await expect(runPrompt('claude-code', { prompt: 'x', cwd: dir, model: '--dangerously-skip-permissions', binary: '/bin/echo' }, () => {})).rejects.toThrow(
      'Invalid model name',
    );
  });

  it('reads Codex login status from stderr', async () => {
    const bin = fakeCli('codex-status', `if (process.argv[2] === 'login') { console.error('Logged in using ChatGPT'); } else { console.log('codex-cli 1.2.3'); }`);
    const s = await providerStatus('codex', bin);
    expect(s).toMatchObject({ installed: true, version: '1.2.3', auth: { loggedIn: true, method: 'ChatGPT', usingApiKey: false } });
  });

  it('reports a missing CLI as not installed', async () => {
    const s = await providerStatus('codex', join(dir, 'does-not-exist'));
    expect(s.installed).toBe(true); // path override given…
    expect(s.version).toBeNull(); // …but it can't run
    expect(s.auth.loggedIn).toBe(false);
  });
});
