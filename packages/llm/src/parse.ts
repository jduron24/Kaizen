import type { LimitWindow, RunEvent, Usage } from './types';

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' ? (v as Json) : {});
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const str = (v: unknown) => (typeof v === 'string' ? v : '');

function toolDetail(input: Json): string {
  const v = input['file_path'] ?? input['path'] ?? input['pattern'] ?? input['command'] ?? input['query'] ?? '';
  return String(v).slice(0, 200);
}

const SESSION_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** Ids end up in argv, so only accept real UUIDs. */
export const isSessionId = (v: unknown): v is string => typeof v === 'string' && SESSION_ID.test(v);

/** Codex reports edits as [{ path, kind }]. */
const changedPaths = (v: unknown) => (Array.isArray(v) ? v.map((c) => str(obj(c)['path'])).filter(Boolean).join(', ') : '');

const WINDOW_NAMES: Record<string, string> = { five_hour: '5-hour', seven_day: '7-day', seven_day_opus: '7-day (Opus)' };

export function parseClaudeLimits(info: Json): LimitWindow[] {
  const windows = obj(info['unifiedWindows']);
  return Object.entries(windows).map(([key, w]) => {
    const win = obj(w);
    const resets = num(win['resetsAt']);
    return {
      name: WINDOW_NAMES[key] ?? key.replace(/_/g, ' '),
      utilization: Math.max(0, Math.min(1, num(win['utilization']))),
      resetsAt: resets ? new Date(resets * 1000).toISOString() : null,
      status: str(win['status']) || 'unknown',
    };
  });
}

/**
 * Parser for `claude -p --output-format stream-json --verbose [--include-partial-messages]`.
 * Returns a function that turns one JSON line into zero or more RunEvents.
 */
export function createClaudeParser() {
  let model: string | null = null;
  let streamedThisMessage = false;
  let textSoFar = false;

  return (line: string): RunEvent[] => {
    let e: Json;
    try {
      e = JSON.parse(line) as Json;
    } catch {
      return [];
    }
    const out: RunEvent[] = [];
    switch (e['type']) {
      case 'system':
        if (e['subtype'] === 'init' && typeof e['model'] === 'string') {
          model = e['model'];
          out.push({ type: 'model', model });
        }
        if (e['subtype'] === 'init' && isSessionId(e['session_id'])) out.push({ type: 'session', id: e['session_id'] });
        break;
      case 'stream_event': {
        const ev = obj(e['event']);
        const delta = obj(ev['delta']);
        if (ev['type'] === 'content_block_delta' && delta['type'] === 'text_delta' && typeof delta['text'] === 'string') {
          if (!streamedThisMessage && textSoFar) out.push({ type: 'text', text: '\n\n' });
          streamedThisMessage = true;
          textSoFar = true;
          out.push({ type: 'text', text: delta['text'] });
        }
        break;
      }
      case 'assistant': {
        const content = obj(e['message'])['content'];
        for (const block of Array.isArray(content) ? content : []) {
          const b = obj(block);
          if (b['type'] === 'text' && !streamedThisMessage && str(b['text'])) {
            out.push({ type: 'text', text: (textSoFar ? '\n\n' : '') + str(b['text']) });
            textSoFar = true;
          } else if (b['type'] === 'tool_use') {
            out.push({ type: 'tool', name: str(b['name']), detail: toolDetail(obj(b['input'])) });
          }
        }
        streamedThisMessage = false;
        break;
      }
      case 'rate_limit_event':
        out.push({ type: 'limits', windows: parseClaudeLimits(obj(e['rate_limit_info'])) });
        break;
      case 'result': {
        const u = obj(e['usage']);
        const usage: Usage = {
          inputTokens: num(u['input_tokens']) + num(u['cache_creation_input_tokens']) + num(u['cache_read_input_tokens']),
          outputTokens: num(u['output_tokens']),
          cachedTokens: num(u['cache_read_input_tokens']),
        };
        if (e['is_error'] === true || (e['subtype'] && e['subtype'] !== 'success')) {
          out.push({ type: 'error', message: str(e['result']) || `Claude Code stopped: ${str(e['subtype'])}` });
        } else {
          out.push({
            type: 'done',
            result: str(e['result']),
            usage,
            durationMs: num(e['duration_ms']),
            costUsd: typeof e['total_cost_usd'] === 'number' ? e['total_cost_usd'] : null,
            model,
          });
        }
        break;
      }
    }
    return out;
  };
}

/**
 * Parser for `codex exec --json`. Codex has no final "result" line: the answer is the
 * agent messages, and the adapter emits `done` when the process exits.
 */
export function createCodexParser() {
  let textSoFar = false;
  return (line: string): RunEvent[] => {
    let e: Json;
    try {
      e = JSON.parse(line) as Json;
    } catch {
      return [];
    }
    const out: RunEvent[] = [];
    const item = obj(e['item']);
    switch (e['type']) {
      case 'thread.started':
        if (isSessionId(e['thread_id'])) out.push({ type: 'session', id: e['thread_id'] });
        break;
      case 'item.completed':
        if (item['type'] === 'agent_message' && str(item['text'])) {
          out.push({ type: 'text', text: (textSoFar ? '\n\n' : '') + str(item['text']) });
          textSoFar = true;
        } else if (item['type'] === 'command_execution') {
          out.push({ type: 'tool', name: 'shell', detail: str(item['command']).slice(0, 200) });
        } else if (item['type'] === 'file_change') {
          out.push({ type: 'tool', name: 'edit', detail: changedPaths(item['changes']).slice(0, 200) });
        }
        break;
      case 'turn.completed': {
        const u = obj(e['usage']);
        out.push({
          type: 'usage',
          usage: {
            inputTokens: num(u['input_tokens']),
            outputTokens: num(u['output_tokens']) + num(u['reasoning_output_tokens']),
            cachedTokens: num(u['cached_input_tokens']),
          },
        });
        break;
      }
      case 'turn.failed':
        out.push({ type: 'error', message: str(obj(e['error'])['message']) || 'Codex turn failed' });
        break;
      case 'error':
        out.push({ type: 'error', message: str(e['message']) || 'Codex error' });
        break;
    }
    return out;
  };
}

export function parseClaudeAuth(stdout: string): { loggedIn: boolean; method: string | null; plan: string | null; usingApiKey: boolean } {
  try {
    const j = JSON.parse(stdout) as Json;
    const method = str(j['authMethod']) || null;
    return {
      loggedIn: j['loggedIn'] === true,
      method,
      plan: str(j['subscriptionType']) || str(j['planTier']) || null,
      usingApiKey: method !== null && /api.?key|console/i.test(method),
    };
  } catch {
    return { loggedIn: false, method: null, plan: null, usingApiKey: false };
  }
}

export function parseCodexAuth(text: string): { loggedIn: boolean; method: string | null; plan: string | null; usingApiKey: boolean } {
  const t = text.trim();
  if (/not logged in/i.test(t) || !/logged in/i.test(t)) return { loggedIn: false, method: null, plan: null, usingApiKey: false };
  const usingApiKey = /api key/i.test(t);
  return { loggedIn: true, method: usingApiKey ? 'API key' : /chatgpt/i.test(t) ? 'ChatGPT' : t.replace(/^logged in using\s*/i, ''), plan: null, usingApiKey };
}
