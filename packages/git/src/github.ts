import { ExecError, findBinary, run } from './exec';
import { parseDiff, type FileDiff } from './diff';

/**
 * GitHub pull requests through the `gh` CLI, using the login you already have (`gh auth login`).
 * Kaizen never sees or stores a token. Only read-only `gh pr list/view/diff` commands run.
 */
const GH_ENV = { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1', CLICOLOR: '0', GH_PAGER: 'cat' };

export type GhAvailability = { available: true } | { available: false; reason: string };

async function gh(cwd: string, args: string[], maxBuffer = 4 * 1024 * 1024): Promise<string> {
  const bin = findBinary('gh');
  if (!bin) throw new ExecError('GitHub CLI (gh) is not installed', 'ENOENT', '');
  return run(bin, args, { cwd, env: GH_ENV, timeoutMs: 20_000, maxBuffer });
}

function friendly(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/not installed/.test(msg)) return 'Install the GitHub CLI (brew install gh) to see pull requests.';
  if (/auth login|not logged|authentication/i.test(msg)) return 'Run `gh auth login` in a terminal to see pull requests.';
  if (/no git remotes|not a git repository|none of the git remotes/i.test(msg)) return 'This repo has no GitHub remote.';
  return msg.split('\n')[0] ?? msg;
}

export interface PullRequest {
  number: number;
  title: string;
  author: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft: boolean;
  url: string;
  headRefName: string;
  baseRefName: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  reviewDecision: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PullRequestDetail extends PullRequest {
  body: string;
  files: FileDiff[];
}

const FIELDS =
  'number,title,author,state,isDraft,url,headRefName,baseRefName,additions,deletions,changedFiles,reviewDecision,createdAt,updatedAt';

type RawPr = Omit<PullRequest, 'author'> & { author: { login: string } | null };
const toPr = (r: RawPr): PullRequest => ({ ...r, author: r.author?.login ?? 'unknown', reviewDecision: r.reviewDecision || null });

export async function listPullRequests(
  cwd: string,
  state: 'open' | 'closed' | 'merged' | 'all' = 'open',
): Promise<{ ok: true; prs: PullRequest[] } | { ok: false; reason: string }> {
  try {
    const out = await gh(cwd, ['pr', 'list', '--state', state, '--limit', '30', '--json', FIELDS]);
    return { ok: true, prs: (JSON.parse(out) as RawPr[]).map(toPr) };
  } catch (err) {
    return { ok: false, reason: friendly(err) };
  }
}

export async function pullRequest(cwd: string, number: number): Promise<PullRequestDetail> {
  if (!Number.isInteger(number) || number <= 0) throw new Error('Invalid pull request number');
  try {
    const [view, diff] = await Promise.all([
      gh(cwd, ['pr', 'view', String(number), '--json', `${FIELDS},body`]),
      gh(cwd, ['pr', 'diff', String(number), '--color=never'], 16 * 1024 * 1024),
    ]);
    const raw = JSON.parse(view) as RawPr & { body: string };
    return { ...toPr(raw), body: raw.body ?? '', files: parseDiff(diff) };
  } catch (err) {
    throw new Error(friendly(err));
  }
}
