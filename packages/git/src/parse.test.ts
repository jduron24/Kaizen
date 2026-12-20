import { describe, expect, it } from 'vitest';
import { parseDiff, parseNumstat, unquote, untrackedDiff } from './diff';
import { parseStatus } from './status';
import { parseLog } from './repo';
import { webUrl } from './summary';
import { assertRef, assertRelPath } from './git';

describe('parseDiff', () => {
  it('parses a modified file with line numbers', () => {
    const [f] = parseDiff(
      [
        'diff --git a/src/app.ts b/src/app.ts',
        'index 1111111..2222222 100644',
        '--- a/src/app.ts',
        '+++ b/src/app.ts',
        '@@ -1,4 +1,5 @@ export function main() {',
        ' const a = 1;',
        '-const b = 2;',
        '+const b = 3;',
        '+const c = 4;',
        ' ',
        ' return a;',
        '',
      ].join('\n'),
    );
    expect(f).toMatchObject({ oldPath: 'src/app.ts', newPath: 'src/app.ts', status: 'modified', additions: 2, deletions: 1 });
    expect(f!.hunks[0]!.section).toBe('export function main() {');
    expect(f!.hunks[0]!.lines.map((l) => [l.type[0], l.oldNo, l.newNo, l.text])).toEqual([
      ['c', 1, 1, 'const a = 1;'],
      ['d', 2, null, 'const b = 2;'],
      ['a', null, 2, 'const b = 3;'],
      ['a', null, 3, 'const c = 4;'],
      ['c', 3, 4, ''],
      ['c', 4, 5, 'return a;'],
    ]);
  });

  it('does not mistake content lines that look like headers', () => {
    const [f] = parseDiff(
      [
        'diff --git a/notes.md b/notes.md',
        '--- a/notes.md',
        '+++ b/notes.md',
        '@@ -1,2 +1,2 @@',
        '--- old rule',
        '+++ new rule',
        ' diff --git looks like a header',
      ].join('\n'),
    );
    expect(f!.hunks[0]!.lines.map((l) => l.type)).toEqual(['del', 'add', 'context']);
    expect(f!.hunks[0]!.lines[0]!.text).toBe('-- old rule');
  });

  it('parses added, deleted, renamed, binary and mode changes', () => {
    const files = parseDiff(
      [
        'diff --git a/new.txt b/new.txt',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/new.txt',
        '@@ -0,0 +1 @@',
        '+hello',
        '\\ No newline at end of file',
        'diff --git a/old.txt b/old.txt',
        'deleted file mode 100644',
        '--- a/old.txt',
        '+++ /dev/null',
        '@@ -1 +0,0 @@',
        '-bye',
        'diff --git a/a.ts b/b.ts',
        'similarity index 90%',
        'rename from a.ts',
        'rename to b.ts',
        'diff --git a/logo.png b/logo.png',
        'Binary files a/logo.png and b/logo.png differ',
        'diff --git a/run.sh b/run.sh',
        'old mode 100644',
        'new mode 100755',
      ].join('\n'),
    );
    expect(files.map((f) => [f.status, f.oldPath, f.newPath])).toEqual([
      ['added', null, 'new.txt'],
      ['deleted', 'old.txt', null],
      ['renamed', 'a.ts', 'b.ts'],
      ['modified', 'logo.png', 'logo.png'],
      ['modified', 'run.sh', 'run.sh'],
    ]);
    expect(files[0]!.hunks[0]!.lines[0]).toMatchObject({ text: 'hello', noNewline: true });
    expect(files[2]!.similarity).toBe(90);
    expect(files[3]!.binary).toBe(true);
    expect(files[4]).toMatchObject({ oldMode: '100644', newMode: '100755' });
  });

  it('handles paths with spaces and quoted unicode paths', () => {
    const files = parseDiff(
      [
        'diff --git a/my file.txt b/my file.txt',
        'new file mode 100644',
        'diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"',
        'new file mode 100644',
      ].join('\n'),
    );
    expect(files.map((f) => f.newPath)).toEqual(['my file.txt', 'café.txt']);
  });

  it('marks combined (conflict) diffs without rendering them', () => {
    const [f] = parseDiff('diff --cc file.txt\nindex 1,2..3\n@@@ -1,1 -1,1 +1,5 @@@\n++<<<<<<< ours\n');
    expect(f).toMatchObject({ status: 'conflict', newPath: 'file.txt', hunks: [] });
  });
});

describe('other parsers', () => {
  it('unquotes git C-style strings', () => {
    expect(unquote('"tab\\there \\"q\\""')).toBe('tab\there "q"');
    expect(unquote('plain')).toBe('plain');
  });

  it('turns an untracked file into an all-added diff', () => {
    const d = untrackedDiff('a.txt', Buffer.from('one\ntwo'));
    expect(d).toMatchObject({ status: 'added', additions: 2 });
    expect(d.hunks[0]!.lines.at(-1)).toMatchObject({ text: 'two', noNewline: true });
    expect(untrackedDiff('x.bin', Buffer.from([1, 0, 2])).binary).toBe(true);
  });

  it('parses numstat with renames and binaries', () => {
    const files = parseNumstat('3\t1\tsrc/a.ts\0-\t-\timg.png\0' + '2\t0\t\0old.ts\0new.ts\0');
    expect(files.map((f) => [f.newPath, f.additions, f.binary, f.status])).toEqual([
      ['src/a.ts', 3, false, 'modified'],
      ['img.png', 0, true, 'modified'],
      ['new.ts', 2, false, 'renamed'],
    ]);
  });

  it('parses porcelain v2 status', () => {
    const s = parseStatus(
      [
        '# branch.oid abc123',
        '# branch.head feature/x',
        '# branch.upstream origin/feature/x',
        '# branch.ab +2 -1',
        '1 M. N... 100644 100644 100644 aaa bbb src/staged.ts',
        '1 .M N... 100644 100644 100644 aaa bbb src/with space.ts',
        '2 R. N... 100644 100644 100644 aaa bbb R100 src/new.ts',
        'src/old.ts',
        'u UU N... 100644 100644 100644 100644 a b c conflict.ts',
        '? notes/todo.md',
        '',
      ].join('\0'),
    );
    expect(s).toMatchObject({ branch: 'feature/x', upstream: 'origin/feature/x', ahead: 2, behind: 1, head: 'abc123' });
    expect(s.entries).toEqual([
      { path: 'src/staged.ts', staged: 'modified', unstaged: null, untracked: false, conflicted: false },
      { path: 'src/with space.ts', staged: null, unstaged: 'modified', untracked: false, conflicted: false },
      { path: 'src/new.ts', origPath: 'src/old.ts', staged: 'renamed', unstaged: null, untracked: false, conflicted: false },
      { path: 'conflict.ts', staged: null, unstaged: 'unmerged', untracked: false, conflicted: true },
      { path: 'notes/todo.md', staged: null, unstaged: null, untracked: true, conflicted: false },
    ]);
  });

  it('parses log records with refs and bodies', () => {
    const rec = (f: string[]) => f.join('\x1f') + '\x1e';
    const [a, b] = parseLog(
      rec(['h1', 'p1 p2', 'Ann', 'a@x', '2026-01-01T00:00:00Z', 'HEAD -> main, origin/main, tag: v1', 'Merge', 'Line 1\nLine 2\n']) +
        '\n' +
        rec(['h2', '', 'Bob', 'b@x', '2026-01-01T00:00:00Z', '', 'Root', '']),
    );
    expect(a).toMatchObject({ hash: 'h1', parents: ['p1', 'p2'], refs: ['main', 'origin/main', 'tag: v1'], body: 'Line 1\nLine 2' });
    expect(b).toMatchObject({ hash: 'h2', parents: [], refs: [], subject: 'Root' });
  });
});

describe('guards', () => {
  it('rejects option-injection refs and escaping paths', () => {
    expect(assertRef('feature/login')).toBe('feature/login');
    for (const bad of ['--output=/tmp/x', '-p', 'a b', 'a..b', 'x@{1}']) expect(() => assertRef(bad)).toThrow('Invalid ref');
    expect(assertRelPath('src/a.ts')).toBe('src/a.ts');
    for (const bad of ['/etc/passwd', '../x', 'a/../../x']) expect(() => assertRelPath(bad)).toThrow('Invalid path');
  });
});

describe('webUrl', () => {
  it.each([
    ['git@github.com:acme/api.git', 'https://github.com/acme/api'],
    ['https://github.com/acme/api.git', 'https://github.com/acme/api'],
    ['https://user:token@gitlab.com/group/sub/api.git', 'https://gitlab.com/group/sub/api'],
    ['ssh://git@bitbucket.org:22/team/api.git', 'https://bitbucket.org/team/api'],
    ['/local/path/repo.git', null],
    ['file:///tmp/repo', null],
  ])('%s → %s', (remote, expected) => {
    expect(webUrl(remote)).toBe(expected);
  });
});

describe('formatDiff', () => {
  it('round-trips through parseDiff', async () => {
    const { formatDiff } = await import('./diff');
    const src = ['diff --git a/x.ts b/x.ts', '--- a/x.ts', '+++ b/x.ts', '@@ -1,2 +1,2 @@', ' keep', '-old', '+new', ''].join('\n');
    const { text, truncated } = formatDiff(parseDiff(src));
    expect(truncated).toBe(false);
    expect(parseDiff(text)[0]!.hunks[0]!.lines.map((l) => l.type)).toEqual(['context', 'del', 'add']);
  });

  it('truncates on a line boundary and says so', async () => {
    const { formatDiff } = await import('./diff');
    const lines = Array.from({ length: 500 }, (_, i) => `+line ${i}`);
    const src = ['diff --git a/big b/big', '--- a/big', '+++ b/big', '@@ -0,0 +1,500 @@', ...lines].join('\n');
    const { text, truncated } = formatDiff(parseDiff(src), 1000);
    expect(truncated).toBe(true);
    expect(text).toContain('diff truncated');
    expect(text.split('\n').every((l) => !l.startsWith('+line') || /^\+line \d+$/.test(l))).toBe(true);
  });
});
