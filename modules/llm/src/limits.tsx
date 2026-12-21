import { useEffect } from 'react';
import { useKaizenEvents, useShell } from '@kaizen/module-sdk/client';
import { relativeTime, useQuery } from '@kaizen/ui';
import { PROVIDERS, tightestWindow, type LimitWindow, type PlanLimits, type ProviderId } from '@kaizen/llm/types';
import { llmApi as api, providerName } from './run';

const REFRESH_MS = 5 * 60_000;
const SHORT_NAME: Record<ProviderId, string> = { 'claude-code': 'Claude', codex: 'Codex' };

/** Last known plan usage, kept current as new readings arrive. */
export function useLimits(): Record<ProviderId, PlanLimits> | undefined {
  const q = useQuery(() => api.limits(), []);
  useKaizenEvents((e) => e.type === 'llm.limits' && q.reload());
  return q.data;
}

const percent = (w: LimitWindow) => Math.round(w.utilization * 100);
const barTone = (pct: number) => (pct >= 90 ? 'bg-red-400' : pct >= 70 ? 'bg-amber-400' : 'bg-accent');
const textTone = (pct: number) => (pct >= 90 ? 'text-red-400' : pct >= 70 ? 'text-amber-400' : 'text-fg');

function resetIn(iso: string): string {
  const minutes = Math.round((new Date(iso).getTime() - Date.now()) / 60_000);
  if (minutes <= 0) return 'now';
  const h = Math.floor(minutes / 60);
  return h >= 24 ? `in ${Math.round(h / 24)}d` : h > 0 ? `in ${h}h ${minutes % 60}m` : `in ${minutes}m`;
}

export function LimitBars({ windows }: { windows: LimitWindow[] }) {
  return (
    <div className="space-y-1.5">
      {windows.map((w) => {
        const hasReset = Boolean(w.resetsAt && new Date(w.resetsAt).getTime() <= Date.now());
        const pct = percent(w);
        return (
          <div key={w.name} title={w.resetsAt ? `Resets ${new Date(w.resetsAt).toLocaleString()}` : undefined}>
            <div className="flex justify-between gap-3 text-[11px] text-muted">
              <span>{w.name} limit</span>
              <span>{hasReset ? 'reset since last check' : `${pct}% used${w.resetsAt ? ` · resets ${resetIn(w.resetsAt)}` : ''}`}</span>
            </div>
            <div className="mt-0.5 h-1.5 overflow-hidden rounded-full bg-raised">
              {!hasReset && pct > 0 && <div className={`h-full ${barTone(pct)}`} style={{ width: `${Math.max(2, pct)}%` }} />}
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function LimitsAge({ limits }: { limits: PlanLimits }) {
  return (
    <p className="mt-1 text-[11px] text-muted">
      {limits.error ? `${limits.error}. Last reading` : 'Checked'} {relativeTime(limits.at)}.
    </p>
  );
}

function Meter({ id, limits }: { id: ProviderId; limits?: PlanLimits }) {
  const { navigate } = useShell();
  const usable = limits && limits.connected !== false ? limits : null;
  const top = usable ? tightestWindow(usable.windows) : null;
  const pct = top ? percent(top) : null;
  const summary = pct === null ? 'usage unknown' : `${pct}% of ${top!.name} limit used`;
  return (
    <button
      onClick={() => navigate('/llm')}
      aria-label={`${providerName(id)}: ${summary}`}
      className="group relative flex w-12 flex-col items-center gap-1 rounded-md py-1.5 hover:bg-raised/60"
    >
      <span className="text-[10px] leading-none text-muted">{SHORT_NAME[id]}</span>
      <span className="h-1 w-9 overflow-hidden rounded-full bg-border">
        {pct !== null && pct > 0 && <span className={`block h-full ${barTone(pct)}`} style={{ width: `${Math.max(4, pct)}%` }} />}
      </span>
      <span className={`text-[10px] font-medium leading-none tabular-nums ${pct === null ? 'text-muted' : textTone(pct)} ${usable?.error ? 'opacity-60' : ''}`}>
        {pct === null ? '–' : `${pct}%`}
      </span>
      <span className="pointer-events-none invisible absolute bottom-0 left-full z-50 ml-2 block w-72 rounded-lg border border-border bg-panel p-3 text-left shadow-xl group-hover:visible group-focus-visible:visible">
        <span className="mb-2 block text-xs font-medium text-fg">{providerName(id)}</span>
        {usable && usable.windows.length > 0 ? (
          <>
            <LimitBars windows={usable.windows} />
            <LimitsAge limits={usable} />
          </>
        ) : (
          <span className="block text-[11px] text-muted">
            {limits?.connected === false ? 'Not connected. Click to set it up.' : (limits?.error ?? 'Checking plan usage…')}
          </span>
        )}
      </span>
    </button>
  );
}

/** Left-bar meters. Always on screen, so this is also what keeps plan usage fresh for the whole app. */
export function UsageMeters() {
  const limits = useLimits();
  useEffect(() => {
    const refresh = () => void api.refreshLimits({}).catch(() => {});
    refresh();
    const t = setInterval(() => document.visibilityState === 'visible' && refresh(), REFRESH_MS);
    window.addEventListener('focus', refresh);
    return () => {
      clearInterval(t);
      window.removeEventListener('focus', refresh);
    };
  }, []);
  return (
    <div className="mb-1 flex flex-col items-center gap-0.5 border-b border-border pb-2">
      {PROVIDERS.map((p) => (
        <Meter key={p} id={p} limits={limits?.[p]} />
      ))}
    </div>
  );
}
