import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { findBinary, run, spawnPath } from '@kaizen/git';
import { createClaudeParser, createCodexParser, isSessionId, parseClaudeAuth, parseCodexAuth } from './parse';
import { PROVIDER_INFO, type ProviderId, type ProviderStatus, type RunEvent, type ToolAccess, type Usage } from './types';

const BINARIES: Record<ProviderId, string> = { 'claude-code': 'claude', codex: 'codex' };

/**
 * Environment for the CLIs. API-key variables are removed so the CLI always uses your
 * subscription login (Kaizen never bills an API key), and nested-session markers are cleared.
 */
export function cliEnv(provider: ProviderId): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: spawnPath, NO_COLOR: '1' };
  const strip =
    provider === 'claude-code'
      ? ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT']
      : ['OPENAI_API_KEY', 'CODEX_API_KEY'];
  for (const k of strip) delete env[k];
  return env;
}

export function binaryFor(provider: ProviderId, override?: string): string | null {
  return override ?? findBinary(BINARIES[provider]);
}

export async function providerStatus(provider: ProviderId, binaryOverride?: string): Promise<ProviderStatus> {
  const path = binaryFor(provider, binaryOverride);
  const base: ProviderStatus = {
    id: provider,
    installed: Boolean(path),
    path,
    version: null,
    auth: { loggedIn: false, method: null, plan: null, usingApiKey: false },
  };
  if (!path) return { ...base, auth: { ...base.auth, detail: `Install ${PROVIDER_INFO[provider].name}: ${PROVIDER_INFO[provider].installHint}` } };

  const opts = { env: cliEnv(provider) as Record<string, string>, timeoutMs: 15_000 };
  const version = await run(path, ['--version'], opts)
    .then((v) => /(\d+\.\d+\.\d+[\w.-]*)/.exec(v)?.[1] ?? v.trim())
    .catch(() => null);

  let auth;
  if (provider === 'claude-code') {
    // Prints JSON; exits non-zero when logged out, so read stdout either way.
    const out = await run(path, ['auth', 'status'], { ...opts, okCodes: [1] }).catch(() => '');
    auth = parseClaudeAuth(out);
  } else {
    // `codex login status` prints to stderr, so capture both streams.
    auth = parseCodexAuth(await bothStreams(path, ['login', 'status'], cliEnv(provider)));
  }
  return {
    ...base,
    version,
    auth: {
      ...auth,
      detail: auth.loggedIn
        ? auth.usingApiKey
          ? `Logged in with an API key, not your ${PROVIDER_INFO[provider].subscription} subscription. Run \`${PROVIDER_INFO[provider].loginCommand}\` to switch.`
          : undefined
        : `Run \`${PROVIDER_INFO[provider].loginCommand}\` in a terminal.`,
    },
  };
}

/** Run a short command and return stdout + stderr, whatever the exit code. */
function bothStreams(bin: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve) => {
    let out = '';
    const child = spawn(bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => child.kill('SIGTERM'), 15_000);
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (out += d.toString()));
    child.on('error', () => resolve(''));
    child.on('close', () => {
      clearTimeout(timer);
      resolve(out.slice(0, 4000));
    });
  });
}

export interface RunRequest {
  prompt: string;
  /** Instructions placed before the prompt (Claude: system prompt; Codex: preamble). */
  system?: string;
  /** Model alias or name; omit or "default" for the CLI's default. */
  model?: string;
  /** Working directory (the project). */
  cwd: string;
  /**
   * "read" lets the model read files in `cwd`; "write" also lets it create and edit them. Claude Code enforces
   * the folder boundary; Codex enforces it for writes (plus temp folders) but is only told to for reads.
   * Neither can commit: Claude gets no shell, and Codex's sandbox protects `.git` and has no network.
   */
  tools?: ToolAccess;
  /**
   * Save the conversation in the CLI so it can be continued. `resume` is the id from an earlier run's
   * `session` event, or null to start a new one. Omit for a one-off run that leaves nothing behind.
   * `system`, `tools` and `model` apply to this prompt only, so they can differ from one message to the next.
   * Codex counts a resumed session's usage from the start of the session, not from this prompt.
   */
  session?: { resume: string | null };
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Test hook: use this executable instead of the installed CLI. */
  binary?: string;
}

/** The CLI no longer has the session we asked to resume (cleaned up, or the project folder moved). */
export class SessionNotFoundError extends Error {}
const SESSION_GONE = /no conversation found with session id|no rollout found for thread id/i;

// Must start with a letter or digit, so a "model" can never be read as a CLI flag.
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:\-[\]]{0,79}$/;

function argsFor(provider: ProviderId, req: RunRequest): string[] {
  const model = req.model && req.model !== 'default' ? req.model : null;
  if (model && !MODEL.test(model)) throw new Error('Invalid model name');
  const resume = req.session?.resume ?? null;
  if (resume !== null && !isSessionId(resume)) throw new Error('Invalid session id');
  if (provider === 'claude-code') {
    return [
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      // Lean and predictable: no hooks, plugins, MCP servers, skills or CLAUDE.md from your global config.
      '--safe-mode',
      '--strict-mcp-config',
      '--disable-slash-commands',
      // Snapshot off: otherwise a resumed session keeps the system prompt it started with and ignores ours.
      ...(req.session ? ['--system-prompt-snapshot', 'off', ...(resume ? ['--resume', resume] : [])] : ['--no-session-persistence']),
      ...(req.system ? ['--system-prompt', req.system] : []),
      ...(req.tools === 'read'
        ? // No blanket allow rule: Claude Code then permits reads only inside the working directory,
          // and dontAsk denies everything else (verified: reads outside the project are blocked).
          ['--tools', 'Read,Grep,Glob', '--permission-mode', 'dontAsk']
        : req.tools === 'write'
          ? // acceptEdits approves edits inside the working directory only; anything else is denied
            // (verified: writes and reads outside it, .git and .claude are blocked).
            ['--tools', 'Read,Grep,Glob,Edit,Write', '--permission-mode', 'acceptEdits']
          : ['--tools', '']),
      ...(model ? ['--model', model] : []),
    ];
  }
  if (resume) {
    // `exec resume` has no --sandbox or -C: the sandbox goes through config, the folder is the process's cwd.
    return [
      'exec', 'resume',
      '--json',
      '--skip-git-repo-check',
      '-c', `sandbox_mode="${req.tools === 'write' ? 'workspace-write' : 'read-only'}"`,
      '-c', 'sandbox_workspace_write.network_access=false',
      '-c', 'sandbox_workspace_write.writable_roots=[]',
      ...(model ? ['-m', model] : []),
      resume,
      '-', // prompt on stdin
    ];
  }
  return [
    'exec',
    '--json',
    ...(req.session ? [] : ['--ephemeral']),
    '--skip-git-repo-check',
    ...(req.tools === 'write'
      ? // Spelled out so your Codex config can't widen it.
        ['--sandbox', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=false', '-c', 'sandbox_workspace_write.writable_roots=[]']
      : ['--sandbox', 'read-only']),
    '-C', req.cwd,
    ...(model ? ['-m', model] : []),
    '-', // prompt on stdin
  ];
}

/**
 * Run one prompt through a subscription CLI, streaming normalized events to `onEvent`.
 * Resolves with the final `done` event; rejects on error, timeout or abort.
 * Settles only once the CLI has exited, so nothing is still writing files afterwards.
 */
export function runPrompt(
  provider: ProviderId,
  req: RunRequest,
  onEvent: (e: RunEvent) => void,
): Promise<Extract<RunEvent, { type: 'done' }>> {
  const bin = binaryFor(provider, req.binary);
  if (!bin) return Promise.reject(new Error(`${PROVIDER_INFO[provider].name} is not installed`));
  let args: string[];
  try {
    args = argsFor(provider, req);
  } catch (err) {
    return Promise.reject(err);
  }

  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(bin, args, { cwd: req.cwd, env: cliEnv(provider), stdio: ['pipe', 'pipe', 'pipe'] });
    const parse = provider === 'claude-code' ? createClaudeParser() : createCodexParser();
    let text = '';
    let usage: Usage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
    let model: string | null = null;
    let done: Extract<RunEvent, { type: 'done' }> | null = null;
    let failure: string | null = null;
    let stderr = '';
    let settled = false;

    const finish = (err: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      req.signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(done!);
    };

    let stopped: Error | null = null;
    let killTimer: NodeJS.Timeout | undefined;
    const stop = (why: string) => {
      if (stopped) return;
      stopped = new Error(why);
      child.kill('SIGTERM');
      killTimer = setTimeout(() => {
        child.kill('SIGKILL');
        killTimer = setTimeout(() => finish(stopped), 2000); // its output pipe may be held open by something it started
      }, 3000);
    };
    const timer = setTimeout(() => stop('Timed out'), req.timeoutMs ?? 10 * 60_000);
    const onAbort = () => stop('Cancelled');
    if (req.signal?.aborted) onAbort();
    else req.signal?.addEventListener('abort', onAbort);

    createInterface({ input: child.stdout }).on('line', (line) => {
      for (const ev of parse(line)) {
        if (ev.type === 'text') text += ev.text;
        else if (ev.type === 'usage') usage = ev.usage;
        else if (ev.type === 'model') model = ev.model;
        else if (ev.type === 'done') done = ev;
        else if (ev.type === 'error') failure = ev.message;
        onEvent(ev);
      }
    });
    child.stderr.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-4000);
    });
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      if (stopped) return finish(stopped);
      if (req.session?.resume && !text && SESSION_GONE.test(stderr)) return finish(new SessionNotFoundError('The saved session is gone'));
      if (failure) return finish(new Error(failure));
      if (!done && code === 0) {
        // Codex (no result line): build the final event from what streamed.
        done = { type: 'done', result: text, usage, durationMs: Date.now() - started, costUsd: null, model };
        onEvent(done);
      }
      if (done) return finish(null);
      const msg = stderr.trim().split('\n').filter((l) => !/^warning:/i.test(l)).slice(-3).join(' ').trim();
      finish(new Error(msg || `${PROVIDER_INFO[provider].name} exited with code ${code}`));
    });

    child.stdin.on('error', () => {}); // the CLI may exit before reading everything
    // Codex's sandbox limits writes and network but not reads outside the folder, so ask it to stay put.
    const scope =
      provider === 'codex' && (req.tools === 'read' || req.tools === 'write')
        ? `Only read${req.tools === 'write' ? ' or change' : ''} files inside ${req.cwd}. Never read files outside it (home folder, keys, other projects).`
        : '';
    // In a resumed Codex session earlier system text is part of the history, so say which one counts.
    const replaces = req.session?.resume && req.system ? 'Instructions for this message. They replace the ones given with earlier messages.' : '';
    const preamble = [replaces, req.system, scope].filter(Boolean).join('\n\n');
    const prompt = provider === 'codex' && preamble ? `${preamble}\n\n---\n\n${req.prompt}` : req.prompt;
    child.stdin.end(prompt);
  });
}
