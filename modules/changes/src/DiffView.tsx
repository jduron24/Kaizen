import { memo, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
// Types only: @kaizen/git's runtime code needs Node and must stay out of the renderer.
import type { DiffLine, FileDiff, FileStatus } from '@kaizen/git';

const displayPath = (f: Pick<FileDiff, 'oldPath' | 'newPath'>) => f.newPath ?? f.oldPath ?? '';

export type DiffMode = 'unified' | 'split';

const MODE_KEY = 'kaizen.changes.diffMode';
export const loadDiffMode = (): DiffMode => (localStorage.getItem(MODE_KEY) === 'split' ? 'split' : 'unified');
export const saveDiffMode = (m: DiffMode) => localStorage.setItem(MODE_KEY, m);

const STATUS: Record<FileStatus, { letter: string; cls: string; label: string }> = {
  added: { letter: 'A', cls: 'text-emerald-400', label: 'Added' },
  deleted: { letter: 'D', cls: 'text-red-400', label: 'Deleted' },
  modified: { letter: 'M', cls: 'text-accent', label: 'Modified' },
  renamed: { letter: 'R', cls: 'text-sky-400', label: 'Renamed' },
  copied: { letter: 'C', cls: 'text-sky-400', label: 'Copied' },
  conflict: { letter: 'U', cls: 'text-red-400', label: 'Conflict' },
};

export function StatusLetter({ status, className = '' }: { status: FileStatus; className?: string }) {
  const s = STATUS[status];
  return (
    <span title={s.label} className={`w-3 shrink-0 text-center font-mono text-[11px] font-semibold ${s.cls} ${className}`}>
      {s.letter}
    </span>
  );
}

export function Stat({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <span className="shrink-0 font-mono text-[11px]">
      <span className="text-emerald-400">+{additions}</span> <span className="text-red-400">−{deletions}</span>
    </span>
  );
}

const lineBg = { add: 'bg-emerald-500/10', del: 'bg-red-500/10', context: '' } as const;
const markBg = { add: 'bg-emerald-500/20 text-emerald-300', del: 'bg-red-500/20 text-red-300', context: 'text-muted/50' } as const;
const marker = { add: '+', del: '−', context: ' ' } as const;

function Num({ n }: { n: number | null }) {
  return <td className="w-[1%] select-none whitespace-nowrap px-2 text-right align-top text-muted/60">{n ?? ''}</td>;
}

function Code({ line }: { line: DiffLine | null }) {
  if (!line) return <td className="bg-raised/40" colSpan={2} />;
  return (
    <>
      <td className={`w-[1%] select-none px-1 align-top ${markBg[line.type]}`}>{marker[line.type]}</td>
      <td className={`whitespace-pre-wrap break-all pr-4 align-top ${lineBg[line.type]}`}>
        {line.text || ' '}
        {line.noNewline && <span className="ml-2 select-none text-[10px] text-red-400/80" title="No newline at end of file">⏎̸</span>}
      </td>
    </>
  );
}

type SplitRow = { left: DiffLine | null; right: DiffLine | null };

/** Pair deletions with the additions that replace them, for side-by-side view. */
function toSplitRows(lines: DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let dels: DiffLine[] = [];
  let adds: DiffLine[] = [];
  const flush = () => {
    for (let i = 0; i < Math.max(dels.length, adds.length); i++) rows.push({ left: dels[i] ?? null, right: adds[i] ?? null });
    dels = [];
    adds = [];
  };
  for (const l of lines) {
    if (l.type === 'del') {
      if (adds.length) flush();
      dels.push(l);
    } else if (l.type === 'add') adds.push(l);
    else {
      flush();
      rows.push({ left: l, right: l });
    }
  }
  flush();
  return rows;
}

const RENDER_LIMIT = 1500;

function Notice({ children }: { children: ReactNode }) {
  return <div className="px-4 py-6 text-center text-xs text-muted">{children}</div>;
}

function DiffBody({ file, mode }: { file: FileDiff; mode: DiffMode }) {
  const [limit, setLimit] = useState(RENDER_LIMIT);
  if (file.status === 'conflict') return <Notice>Merge conflict. Resolve it in your editor, then come back to review.</Notice>;
  if (file.binary) return <Notice>Binary file. No text diff to show.</Notice>;
  if (file.truncated && file.hunks.length === 0) {
    return <Notice>Too large to show here (+{file.additions} −{file.deletions}). Open it in your editor.</Notice>;
  }
  if (file.hunks.length === 0) {
    return <Notice>{file.oldMode !== file.newMode && file.newMode ? `Mode changed ${file.oldMode} → ${file.newMode}` : 'No content changes.'}</Notice>;
  }

  let budget = limit;
  let hidden = 0;
  const body: ReactNode[] = [];
  file.hunks.forEach((h, hi) => {
    body.push(
      <tr key={`h${hi}`} className="bg-sky-500/5 text-sky-300/70">
        <td colSpan={mode === 'split' ? 6 : 4} className="select-none px-3 py-1 text-[11px]">
          {h.header.replace(/ @@.*/, ' @@')} <span className="text-muted">{h.section}</span>
        </td>
      </tr>,
    );
    if (mode === 'split') {
      const rows = toSplitRows(h.lines);
      const shown = budget > 0 ? rows.slice(0, budget) : [];
      hidden += rows.length - shown.length;
      budget -= shown.length;
      shown.forEach((r, i) =>
        body.push(
          <tr key={`${hi}-${i}`}>
            <Num n={r.left?.oldNo ?? null} />
            <Code line={r.left} />
            <Num n={r.right?.newNo ?? null} />
            <Code line={r.right} />
          </tr>,
        ),
      );
    } else {
      const shown = budget > 0 ? h.lines.slice(0, budget) : [];
      hidden += h.lines.length - shown.length;
      budget -= shown.length;
      shown.forEach((l, i) =>
        body.push(
          <tr key={`${hi}-${i}`}>
            <Num n={l.oldNo} />
            <Num n={l.newNo} />
            <Code line={l} />
          </tr>,
        ),
      );
    }
  });

  return (
    <div className="overflow-x-auto">
      <table className={`w-full select-text border-collapse font-mono text-[12px] leading-[1.6] ${mode === 'split' ? 'table-fixed' : ''}`}>
        {mode === 'split' && (
          <colgroup>
            <col className="w-12" />
            <col className="w-5" />
            <col />
            <col className="w-12" />
            <col className="w-5" />
            <col />
          </colgroup>
        )}
        <tbody>{body}</tbody>
      </table>
      {(hidden > 0 || file.truncated) && (
        <div className="border-t border-border px-4 py-2 text-center text-xs text-muted">
          {hidden > 0 && (
            <button className="text-accent hover:underline" onClick={() => setLimit((n) => n + 5000)}>
              Show {hidden.toLocaleString()} more lines
            </button>
          )}
          {file.truncated && hidden === 0 && 'File truncated. Open it in your editor to see the rest.'}
        </div>
      )}
    </div>
  );
}

/** One file's diff with a collapsible header. */
export const DiffView = memo(function DiffView({
  file,
  mode,
  defaultCollapsed = false,
  id,
}: {
  file: FileDiff;
  mode: DiffMode;
  defaultCollapsed?: boolean;
  id?: string;
}) {
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const path = displayPath(file);
  const renamed = file.oldPath && file.newPath && file.oldPath !== file.newPath;
  return (
    <section id={id} className="overflow-hidden rounded-lg border border-border bg-panel">
      <button
        onClick={() => setCollapsed((c) => !c)}
        className="sticky top-0 z-10 flex w-full items-center gap-2 border-b border-border bg-panel px-3 py-2 text-left hover:bg-raised/50"
      >
        {collapsed ? <ChevronRight className="h-3.5 w-3.5 text-muted" /> : <ChevronDown className="h-3.5 w-3.5 text-muted" />}
        <StatusLetter status={file.status} />
        <span className="min-w-0 truncate font-mono text-[12px] text-fg">
          {renamed ? (
            <>
              <span className="text-muted">{file.oldPath}</span> → {file.newPath}
            </>
          ) : (
            path
          )}
        </span>
        {file.similarity !== undefined && renamed && <span className="text-[11px] text-muted">{file.similarity}%</span>}
        <span className="ml-auto" />
        {!file.binary && <Stat additions={file.additions} deletions={file.deletions} />}
      </button>
      {!collapsed && <DiffBody file={file} mode={mode} />}
    </section>
  );
});

export function DiffModeToggle({ mode, onChange }: { mode: DiffMode; onChange(m: DiffMode): void }) {
  return (
    <div className="flex rounded-md border border-border p-0.5 text-xs">
      {(['unified', 'split'] as const).map((m) => (
        <button
          key={m}
          onClick={() => {
            saveDiffMode(m);
            onChange(m);
          }}
          className={`rounded px-2 py-0.5 capitalize ${mode === m ? 'bg-raised text-fg' : 'text-muted hover:text-fg'}`}
        >
          {m}
        </button>
      ))}
    </div>
  );
}

/** Total changed lines, for deciding what to collapse by default. */
export const diffSize = (f: FileDiff) => f.hunks.reduce((n, h) => n + h.lines.length, 0);
