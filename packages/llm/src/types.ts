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
  | { type: 'done'; result: string; usage: Usage; durationMs: number; costUsd: number | null; model: string | null }
  | { type: 'error'; message: string };

export type ToolAccess = 'none' | 'read';
