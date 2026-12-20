export type ChangeCode = 'modified' | 'added' | 'deleted' | 'renamed' | 'copied' | 'type-changed' | 'unmerged';

export interface StatusEntry {
  path: string;
  /** Set for renames/copies. */
  origPath?: string;
  /** Change staged in the index, if any. */
  staged: ChangeCode | null;
  /** Change in the working tree not yet staged, if any. */
  unstaged: ChangeCode | null;
  untracked: boolean;
  conflicted: boolean;
}

export interface WorkingTreeStatus {
  branch: string | null;
  head: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  entries: StatusEntry[];
}

const CODES: Record<string, ChangeCode> = {
  M: 'modified',
  A: 'added',
  D: 'deleted',
  R: 'renamed',
  C: 'copied',
  T: 'type-changed',
  U: 'unmerged',
};
const code = (c: string | undefined): ChangeCode | null => (c && c !== '.' ? (CODES[c] ?? 'modified') : null);

/** Parse `git status --porcelain=v2 --branch -z`. */
export function parseStatus(text: string): WorkingTreeStatus {
  const status: WorkingTreeStatus = { branch: null, head: null, upstream: null, ahead: 0, behind: 0, entries: [] };
  const tokens = text.split('\0');
  // Split off the first `n` space-separated fields; the rest is the path (which may contain spaces).
  const fields = (t: string, n: number): [string[], string] => {
    const parts: string[] = [];
    let rest = t;
    for (let i = 0; i < n; i++) {
      const sp = rest.indexOf(' ');
      parts.push(rest.slice(0, sp));
      rest = rest.slice(sp + 1);
    }
    return [parts, rest];
  };

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (!t) continue;
    if (t.startsWith('# ')) {
      const [key = '', ...vals] = t.slice(2).split(' ');
      const val = vals.join(' ');
      if (key === 'branch.head') status.branch = val === '(detached)' ? null : val;
      else if (key === 'branch.oid') status.head = val === '(initial)' ? null : val;
      else if (key === 'branch.upstream') status.upstream = val;
      else if (key === 'branch.ab') {
        const m = /\+(\d+) -(\d+)/.exec(val);
        if (m) {
          status.ahead = Number(m[1]);
          status.behind = Number(m[2]);
        }
      }
    } else if (t.startsWith('1 ')) {
      const [[, xy = '..'], path] = fields(t, 8);
      status.entries.push({ path, staged: code(xy[0]), unstaged: code(xy[1]), untracked: false, conflicted: false });
    } else if (t.startsWith('2 ')) {
      const [[, xy = '..'], path] = fields(t, 9);
      const origPath = tokens[++i] ?? '';
      status.entries.push({ path, origPath, staged: code(xy[0]), unstaged: code(xy[1]), untracked: false, conflicted: false });
    } else if (t.startsWith('u ')) {
      const [, path] = fields(t, 10);
      status.entries.push({ path, staged: null, unstaged: 'unmerged', untracked: false, conflicted: true });
    } else if (t.startsWith('? ')) {
      status.entries.push({ path: t.slice(2), staged: null, unstaged: null, untracked: true, conflicted: false });
    }
  }
  return status;
}
