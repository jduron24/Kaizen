export type DiffLineType = 'context' | 'add' | 'del';

export interface DiffLine {
  type: DiffLineType;
  oldNo: number | null;
  newNo: number | null;
  text: string;
  /** "\ No newline at end of file" applied to this line. */
  noNewline?: boolean;
}

export interface Hunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** Function/section name git shows after the @@ markers. */
  section: string;
  lines: DiffLine[];
}

export type FileStatus = 'added' | 'deleted' | 'modified' | 'renamed' | 'copied' | 'conflict';

export interface FileDiff {
  oldPath: string | null;
  newPath: string | null;
  status: FileStatus;
  binary: boolean;
  additions: number;
  deletions: number;
  hunks: Hunk[];
  similarity?: number;
  oldMode?: string;
  newMode?: string;
  /** Too large to include; only stats are known. */
  truncated?: boolean;
}

/** The path to show for a file diff. */
export const displayPath = (f: Pick<FileDiff, 'oldPath' | 'newPath'>) => f.newPath ?? f.oldPath ?? '';

/** Decode a git C-style quoted path ("caf\303\251.txt" → café.txt). */
export function unquote(s: string): string {
  if (!s.startsWith('"') || !s.endsWith('"')) return s;
  const bytes: number[] = [];
  const body = s.slice(1, -1);
  const esc: Record<string, number> = { n: 10, t: 9, r: 13, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 };
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c !== '\\') {
      bytes.push(...Buffer.from(c, 'utf8'));
      continue;
    }
    const n = body[i + 1] ?? '';
    if (/[0-7]/.test(n)) {
      bytes.push(parseInt(body.slice(i + 1, i + 4), 8));
      i += 3;
    } else {
      bytes.push(esc[n] ?? n.charCodeAt(0));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/** `a/foo` → `foo`, `/dev/null` → null. Handles quoted paths. */
function stripPrefix(raw: string): string | null {
  const p = unquote(raw.trim().replace(/\t.*$/, ''));
  if (p === '/dev/null') return null;
  return p.replace(/^[ab]\//, '');
}

/** Paths from `diff --git a/x b/y` when ---/+++ lines are absent (binary, mode-only, pure renames). */
function headerPaths(rest: string): [string, string] | null {
  if (rest.startsWith('"')) {
    const m = /^("(?:[^"\\]|\\.)*")\s+("(?:[^"\\]|\\.)*"|\S.*)$/.exec(rest);
    if (m) return [stripPrefix(m[1]!) ?? '', stripPrefix(m[2]!) ?? ''];
  }
  // Unquoted: "a/<p> b/<p>". Same path both sides is the common case, so split at the midpoint.
  const len = (rest.length - 5) / 2;
  if (Number.isInteger(len) && rest.startsWith('a/') && rest.slice(2, 2 + len) === rest.slice(5 + len) && rest.slice(2 + len, 5 + len) === ' b/') {
    const p = rest.slice(2, 2 + len);
    return [p, p];
  }
  const i = rest.indexOf(' b/');
  return i > 0 ? [rest.slice(2, i), rest.slice(i + 3)] : null;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/;

/** Parse `git diff` / `git show` unified output (with `a/` `b/` prefixes). */
export function parseDiff(text: string): FileDiff[] {
  const files: FileDiff[] = [];
  const lines = text.split('\n');
  let file: FileDiff | null = null;
  let hunk: Hunk | null = null;
  let oldLeft = 0;
  let newLeft = 0;
  let oldNo = 0;
  let newNo = 0;

  const finishFile = () => {
    if (!file) return;
    if (file.status === 'modified' && file.oldPath !== file.newPath && file.oldPath && file.newPath) file.status = 'renamed';
    files.push(file);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    // Inside a hunk: consume exactly the advertised number of lines.
    if (hunk && file && (oldLeft > 0 || newLeft > 0)) {
      const c = line[0];
      if (c === '+') {
        hunk.lines.push({ type: 'add', oldNo: null, newNo: newNo++, text: line.slice(1) });
        file.additions++;
        newLeft--;
        continue;
      }
      if (c === '-') {
        hunk.lines.push({ type: 'del', oldNo: oldNo++, newNo: null, text: line.slice(1) });
        file.deletions++;
        oldLeft--;
        continue;
      }
      if (c === ' ' || line === '') {
        hunk.lines.push({ type: 'context', oldNo: oldNo++, newNo: newNo++, text: line.slice(1) });
        oldLeft--;
        newLeft--;
        continue;
      }
      if (c === '\\') {
        const last = hunk.lines[hunk.lines.length - 1];
        if (last) last.noNewline = true;
        continue;
      }
      hunk = null; // malformed: fall through to header parsing
    }

    if (line.startsWith('\\') && hunk) {
      const last = hunk.lines[hunk.lines.length - 1];
      if (last) last.noNewline = true;
      continue;
    }

    if (line.startsWith('diff --git ')) {
      finishFile();
      hunk = null;
      const paths = headerPaths(line.slice('diff --git '.length));
      file = {
        oldPath: paths?.[0] ?? null,
        newPath: paths?.[1] ?? null,
        status: 'modified',
        binary: false,
        additions: 0,
        deletions: 0,
        hunks: [],
      };
      continue;
    }
    if (line.startsWith('diff --cc ') || line.startsWith('diff --combined ')) {
      finishFile();
      hunk = null;
      const p = unquote(line.replace(/^diff --(cc|combined) /, ''));
      file = { oldPath: p, newPath: p, status: 'conflict', binary: false, additions: 0, deletions: 0, hunks: [] };
      continue;
    }
    if (!file) continue;
    if (file.status === 'conflict') continue; // combined diffs aren't rendered

    const m = HUNK.exec(line);
    if (m) {
      hunk = {
        header: line,
        oldStart: Number(m[1]),
        oldLines: m[2] === undefined ? 1 : Number(m[2]),
        newStart: Number(m[3]),
        newLines: m[4] === undefined ? 1 : Number(m[4]),
        section: m[5] ?? '',
        lines: [],
      };
      oldLeft = hunk.oldLines;
      newLeft = hunk.newLines;
      oldNo = hunk.oldStart;
      newNo = hunk.newStart;
      file.hunks.push(hunk);
      continue;
    }

    if (line.startsWith('--- ')) file.oldPath = stripPrefix(line.slice(4));
    else if (line.startsWith('+++ ')) file.newPath = stripPrefix(line.slice(4));
    else if (line.startsWith('new file mode ')) {
      file.status = 'added';
      file.newMode = line.slice(14);
      file.oldPath = null;
    } else if (line.startsWith('deleted file mode ')) {
      file.status = 'deleted';
      file.oldMode = line.slice(18);
      file.newPath = null;
    } else if (line.startsWith('old mode ')) file.oldMode = line.slice(9);
    else if (line.startsWith('new mode ')) file.newMode = line.slice(9);
    else if (line.startsWith('rename from ')) {
      file.oldPath = unquote(line.slice(12));
      file.status = 'renamed';
    } else if (line.startsWith('rename to ')) file.newPath = unquote(line.slice(10));
    else if (line.startsWith('copy from ')) {
      file.oldPath = unquote(line.slice(10));
      file.status = 'copied';
    } else if (line.startsWith('copy to ')) file.newPath = unquote(line.slice(8));
    else if (line.startsWith('similarity index ')) file.similarity = parseInt(line.slice(17), 10);
    else if (line.startsWith('Binary files ') || line === 'GIT binary patch') file.binary = true;
  }
  finishFile();
  return files;
}

/** A diff for a file that git doesn't track yet: every line is an addition. */
export function untrackedDiff(path: string, content: Buffer, maxLines = 20_000): FileDiff {
  const base: FileDiff = { oldPath: null, newPath: path, status: 'added', binary: false, additions: 0, deletions: 0, hunks: [] };
  if (content.subarray(0, 8000).includes(0)) return { ...base, binary: true };
  const text = content.toString('utf8');
  if (!text) return base;
  const endsWithNewline = text.endsWith('\n');
  const all = (endsWithNewline ? text.slice(0, -1) : text).split('\n');
  const shown = all.slice(0, maxLines);
  const lines: DiffLine[] = shown.map((t, i) => ({ type: 'add', oldNo: null, newNo: i + 1, text: t }));
  if (!endsWithNewline && shown.length === all.length) lines[lines.length - 1]!.noNewline = true;
  return {
    ...base,
    additions: all.length,
    truncated: shown.length < all.length,
    hunks: [{ header: `@@ -0,0 +1,${all.length} @@`, oldStart: 0, oldLines: 0, newStart: 1, newLines: all.length, section: '', lines }],
  };
}

/** Parse `git diff --numstat -z` (used when a full diff is too large). */
export function parseNumstat(text: string): FileDiff[] {
  const tokens = text.split('\0');
  const out: FileDiff[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (!t) continue;
    const [adds = '0', dels = '0', path = ''] = t.split('\t');
    let oldPath: string = path;
    let newPath: string = path;
    if (path === '') {
      // rename: "adds\tdels\t" NUL old NUL new
      oldPath = tokens[++i] ?? '';
      newPath = tokens[++i] ?? '';
    }
    const binary = adds === '-';
    out.push({
      oldPath,
      newPath,
      status: oldPath !== newPath ? 'renamed' : 'modified',
      binary,
      additions: binary ? 0 : Number(adds),
      deletions: binary ? 0 : Number(dels),
      hunks: [],
      truncated: true,
    });
  }
  return out;
}

/**
 * Render parsed diffs back to unified-diff text (e.g. to give an LLM as context).
 * Stops at `maxChars` and says so, rather than cutting a line in half.
 */
export function formatDiff(files: FileDiff[], maxChars = 150_000): { text: string; truncated: boolean } {
  const out: string[] = [];
  let size = 0;
  let truncated = false;
  const push = (line: string) => {
    if (size + line.length + 1 > maxChars) {
      truncated = true;
      return false;
    }
    out.push(line);
    size += line.length + 1;
    return true;
  };
  outer: for (const f of files) {
    const a = f.oldPath ?? f.newPath ?? '';
    const b = f.newPath ?? f.oldPath ?? '';
    if (!push(`diff --git a/${a} b/${b}`)) break;
    if (f.status === 'added') push('new file');
    if (f.status === 'deleted') push('deleted file');
    if (f.status === 'renamed') push(`rename from ${f.oldPath}\nrename to ${f.newPath}`);
    if (f.binary) {
      push('Binary file changed');
      continue;
    }
    if (f.truncated && f.hunks.length === 0) {
      push(`(diff too large to include: +${f.additions} -${f.deletions})`);
      continue;
    }
    push(`--- ${f.oldPath ? `a/${f.oldPath}` : '/dev/null'}`);
    push(`+++ ${f.newPath ? `b/${f.newPath}` : '/dev/null'}`);
    for (const h of f.hunks) {
      if (!push(h.header)) break outer;
      for (const l of h.lines) {
        if (!push(`${l.type === 'add' ? '+' : l.type === 'del' ? '-' : ' '}${l.text}`)) break outer;
      }
    }
  }
  if (truncated) out.push(`\n[… diff truncated at ${maxChars.toLocaleString()} characters …]`);
  return { text: out.join('\n'), truncated };
}
