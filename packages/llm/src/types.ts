/** Types shared by the server and the UI (no Node imports here). */

export type ProviderId = 'claude-code' | 'codex';
export const PROVIDERS: ProviderId[] = ['claude-code', 'codex'];

export const PROVIDER_INFO: Record<
  ProviderId,
  { name: string; subscription: string; loginCommand: string; installHint: string; models: string[] }
> = {
  'claude-code': {
    name: 'Claude Code',
    subscription: 'Claude Pro / Max',
    loginCommand: 'claude auth login',
    installHint: 'curl -fsSL https://claude.ai/install.sh | bash',
    models: ['default', 'fable', 'opus', 'sonnet', 'haiku'],
  },
  codex: {
    name: 'Codex',
    subscription: 'ChatGPT Plus / Pro',
    loginCommand: 'codex login',
    installHint: 'brew install codex',
    models: ['default'],
  },
};

export interface AuthStatus {
  loggedIn: boolean;
  /** e.g. "claude.ai", "ChatGPT", "API key". */
  method: string | null;
  /** e.g. "pro", "max". */
  plan: string | null;
  /** True when the CLI would bill an API key instead of your subscription. */
  usingApiKey: boolean;
  detail?: string;
}

export interface ProviderStatus {
  id: ProviderId;
  installed: boolean;
  path: string | null;
  version: string | null;
  auth: AuthStatus;
}

export interface LimitWindow {
  /** "5-hour", "7-day", … */
  name: string;
  /** 0–1 */
  utilization: number;
  resetsAt: string | null;
  status: string;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
}

export type RunEvent =
  /** Append to the answer. */
  | { type: 'text'; text: string }
  /** The model used a tool (read a file, ran a read-only command…). */
  | { type: 'tool'; name: string; detail: string }
  | { type: 'limits'; windows: LimitWindow[] }
  | { type: 'usage'; usage: Usage }
  | { type: 'model'; model: string }
  /** The CLI's own conversation id; pass it back as `session.resume` to continue. */
  | { type: 'session'; id: string }
  | { type: 'done'; result: string; usage: Usage; durationMs: number; costUsd: number | null; model: string | null }
  | { type: 'error'; message: string };

/** "write" can also create and edit files in the working directory. */
export type ToolAccess = 'none' | 'read' | 'write';

export interface PlanLimits {
  windows: LimitWindow[];
  /** When `windows` was read; null if never. */
  at: string | null;
  /** Why the latest check failed, if it did. `windows` is then the last known reading. */
  error: string | null;
  /** False when the CLI is missing, logged out or on an API key; null until checked. */
  connected: boolean | null;
}

/** The limit closest to running out. Windows that have reset since they were read no longer count. */
export function tightestWindow(windows: LimitWindow[], now = Date.now()): LimitWindow | null {
  const current = windows.filter((w) => !w.resetsAt || new Date(w.resetsAt).getTime() > now);
  return current.reduce<LimitWindow | null>((top, w) => (!top || w.utilization > top.utilization ? w : top), null);
}
