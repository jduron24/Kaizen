import { useEffect, useRef, useState } from 'react';
import { Check, Copy, NotebookPen, Square, Wrench } from 'lucide-react';
import { errorMessage, moduleClient, useKaizenEvents, useShell } from '@kaizen/module-sdk/client';
import { Badge, Button, Spinner, relativeTime } from '@kaizen/ui';
import { MarkdownView } from '@kaizen/notes/markdown';
import { notesApi } from '@kaizen/notes/api';
import { PROVIDER_INFO, type ProviderId } from '@kaizen/llm/types';
import type server from './server';
import { RunChangesView } from './changes';
import type { RunDetail, RunStatus, RunSummary } from './server';

export const llmApi = moduleClient<typeof server>('llm');

export const providerName = (p: ProviderId) => PROVIDER_INFO[p]?.name ?? p;

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

const statusTone: Record<RunStatus, 'green' | 'accent' | 'red' | 'muted'> = {
  running: 'accent',
  done: 'green',
  error: 'red',
  cancelled: 'muted',
};

export function RunStatusBadge({ status }: { status: RunStatus }) {
  return <Badge tone={statusTone[status]}>{status === 'running' ? 'thinking…' : status}</Badge>;
}

/**
 * Follows one run: loads what's there, then stitches streamed deltas by offset so text is
 * never lost or doubled (even when opened halfway through).
 */
export function useRun(runId: string) {
  const [run, setRun] = useState<RunDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const textRef = useRef('');
  const [, force] = useState(0);

  const load = () =>
    llmApi
      .run({ id: runId })
      .then((r) => {
        // Keep streamed text if it's already ahead of the snapshot.
        if (r.status !== 'running' || r.result.length >= textRef.current.length) textRef.current = r.result;
        setRun(r);
        setError(null);
      })
      .catch((e: unknown) => setError(errorMessage(e)));

  useEffect(() => {
    textRef.current = '';
    setRun(null);
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runId]);

  useKaizenEvents((e) => {
    const p = e.payload as { runId?: string; offset?: number; text?: string; name?: string; detail?: string };
    if (p.runId !== runId) return;
    if (e.type === 'llm.run.delta' && typeof p.offset === 'number' && typeof p.text === 'string') {
      const cur = textRef.current;
      if (p.offset === cur.length) textRef.current = cur + p.text;
      else if (p.offset < cur.length) textRef.current = cur.slice(0, p.offset) + p.text; // overlap
      else return void load(); // gap: resync
      force((n) => n + 1);
    } else if (e.type === 'llm.run.tool' && p.name) {
      setRun((r) => (r ? { ...r, tools: [...r.tools, { name: p.name!, detail: p.detail ?? '' }] } : r));
    } else if (e.type === 'llm.run.finished') {
      void load();
    }
  });

  return { run, text: textRef.current, error, reload: load };
}

export function RunView({ runId, projectId }: { runId: string; projectId?: string | null }) {
  const { toast, navigate } = useShell();
  const { run, text, error, reload } = useRun(runId);
  const [copied, setCopied] = useState(false);

  if (error) return <p className="text-sm text-red-400">{error}</p>;
  if (!run) return <Spinner />;

  async function saveNote() {
    if (!run) return;
    try {
      const n = await notesApi.create({
        projectId: run.projectId ?? projectId ?? null,
        title: run.title.slice(0, 200),
        body: `> ${run.prompt.split('\n').join('\n> ')}\n${run.contextLabel ? `\n_Context: ${run.contextLabel}_\n` : ''}\n${text}\n\n---\n_${providerName(run.provider)}${run.model ? ` · ${run.model}` : ''} · ${new Date(run.createdAt).toLocaleString()}_\n`,
      });
      navigate(run.projectId ? `/projects/${run.projectId}/notes/${n.id}` : `/notes/${n.id}`);
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  }

  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-border bg-panel p-4">
        <p className="select-text whitespace-pre-wrap text-[13px] text-fg">{run.prompt}</p>
        <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted">
          <RunStatusBadge status={run.status} />
          <span>
            {providerName(run.provider)}
            {run.model ? ` · ${run.model}` : ''}
          </span>
          {run.agent && <Badge>@{run.agent}</Badge>}
          {run.write && <Badge tone="accent">can edit files</Badge>}
          {run.contextLabel && <Badge tone="blue">{run.contextLabel}</Badge>}
          <span title={run.createdAt}>{relativeTime(run.createdAt)}</span>
          {run.status === 'done' && (
            <span>
              {formatTokens(run.inputTokens)} in · {formatTokens(run.outputTokens)} out
              {run.durationMs ? ` · ${(run.durationMs / 1000).toFixed(1)}s` : ''}
            </span>
          )}
          <span className="ml-auto flex gap-2">
            {run.status === 'running' ? (
              <Button size="sm" variant="danger" icon={Square} onClick={() => void llmApi.cancel({ runId })}>
                Stop
              </Button>
            ) : (
              text && (
                <>
                  <Button
                    size="sm"
                    icon={copied ? Check : Copy}
                    onClick={() =>
                      void navigator.clipboard.writeText(text).then(() => {
                        setCopied(true);
                        setTimeout(() => setCopied(false), 1500);
                      })
                    }
                  >
                    Copy
                  </Button>
                  <Button size="sm" icon={NotebookPen} onClick={() => void saveNote()}>
                    Save as note
                  </Button>
                </>
              )
            )}
          </span>
        </div>
      </div>

      {run.tools.length > 0 && (
        <details className="rounded-md border border-border px-3 py-2 text-xs text-muted" open={run.status === 'running'}>
          <summary className="cursor-pointer select-none">
            <Wrench className="mr-1 inline h-3 w-3" />
            {run.write ? 'Took' : 'Looked at'} {run.tools.length} {run.write ? 'step' : 'thing'}{run.tools.length === 1 ? '' : 's'}
          </summary>
          <ul className="mt-2 space-y-0.5 font-mono">
            {run.tools.map((t, i) => (
              <li key={i} className="truncate">
                <span className="text-fg/70">{t.name}</span> {t.detail}
              </li>
            ))}
          </ul>
        </details>
      )}

      {text ? (
        <div className="prose prose-invert prose-sm max-w-none select-text">
          <MarkdownView source={text} />
        </div>
      ) : run.status === 'running' ? (
        <div className="flex items-center gap-2 text-sm text-muted">
          <Spinner /> Thinking…
        </div>
      ) : null}
      {run.status === 'running' && text && <span className="inline-block h-4 w-1.5 animate-pulse bg-accent/70" />}

      {run.write && run.status !== 'running' && <RunChangesView run={run} onUndone={() => void reload()} />}

      {run.error && (
        <div className="rounded-md border border-red-500/30 bg-red-500/5 px-3 py-2 text-sm text-red-400">
          {run.status === 'cancelled' ? 'Stopped.' : run.error}
        </div>
      )}
    </div>
  );
}

export function RunList({ runs, onOpen, activeId }: { runs: RunSummary[]; onOpen(id: string): void; activeId?: string }) {
  if (runs.length === 0) return <p className="text-sm text-muted">No questions yet.</p>;
  return (
    <ul className="divide-y divide-border rounded-lg border border-border">
      {runs.map((r) => (
        <li key={r.id}>
          <button
            onClick={() => onOpen(r.id)}
            className={`flex w-full items-center gap-3 px-3 py-2 text-left hover:bg-raised ${activeId === r.id ? 'bg-raised' : ''}`}
          >
            <span className="min-w-0 flex-1 truncate text-[13px] text-fg">{r.title}</span>
            {r.status !== 'done' && <RunStatusBadge status={r.status} />}
            <span className="shrink-0 text-xs text-muted">{providerName(r.provider)}</span>
            <span className="w-16 shrink-0 text-right text-xs text-muted">{relativeTime(r.createdAt)}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}
