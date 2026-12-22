import { useEffect } from 'react';
import { useKaizenEvents, useShell } from '@kaizen/module-sdk/client';
import { relativeTime, useQuery } from '@kaizen/ui';
import { PROVIDERS, tightestWindow, type LimitWindow, type PlanLimits, type ProviderId } from '@kaizen/llm/types';
import { ProviderIcon } from './icons';
import { llmApi as api, providerName } from './run';

const REFRESH_MS = 5 * 60_000;

/** Last known plan usage, kept current as new readings arrive. */
export function useLimits(): Record<ProviderId, PlanLimits> | undefined {
  const q = useQuery(() => api.limits(), []);
  useKaizenEvents((e) => e.type === 'llm.limits' && q.reload());
  return q.data;
}

const percent = (w: LimitWindow) => Math.round(w.utilization * 100);
const barTone = (pct: number) => (pct >= 90 ? 'bg-red-400' : pct >= 70 ? 'bg-amber-400' : 'bg-accent');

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

/** The rings around each icon, outermost first. A per-model limit such as "7-day (Opus)" counts toward its ring. */
const RINGS = [
  { window: '5-hour', label: '5-hour', radius: 21, stroke: 'stroke-accent', dot: 'bg-accent' },
  { window: '7-day', label: 'weekly', radius: 16.5, stroke: 'stroke-sky-400', dot: 'bg-sky-400' },
] as const;

/** Fills clockwise from the top. Red from 90%. */
function Ring({ radius, pct, stroke }: { radius: number; pct: number; stroke: string }) {
  return (
    <>
      <circle cx="24" cy="24" r={radius} className="stroke-border" />
      {pct > 0 && (
        <circle
          cx="24"
          cy="24"
          r={radius}
          pathLength={100}
          strokeDasharray={`${Math.min(100, Math.max(2, pct))} 100`}
          transform="rotate(-90 24 24)"
          className={`transition-[stroke-dasharray] duration-500 ${pct >= 90 ? 'stroke-red-400' : stroke}`}
        />
      )}
    </>
  );
}

function Meter({ id, limits }: { id: ProviderId; limits?: PlanLimits }) {
  const { navigate } = useShell();
  const usable = limits && limits.connected !== false ? limits : null;
  const rings = RINGS.map((r) => {
    const windows = usable?.windows.filter((w) => w.name.startsWith(r.window)) ?? [];
    const top = tightestWindow(windows); // null once every window has reset
    return { ...r, pct: top ? percent(top) : windows.length ? 0 : null };
  });
  const summary = rings.map((r) => `${r.label} limit ${r.pct === null ? 'unknown' : `${r.pct}% used`}`).join(', ');
  return (
    <button
      onClick={() => navigate('/llm')}
      aria-label={`${providerName(id)}: ${summary}`}
      className="group relative flex h-12 w-12 items-center justify-center rounded-md hover:bg-raised/60"
    >
      <svg viewBox="0 0 48 48" fill="none" strokeWidth="3" aria-hidden className={`absolute inset-0 ${usable?.error ? 'opacity-60' : ''}`}>
        {rings.map((r) => (
          <Ring key={r.window} radius={r.radius} pct={r.pct ?? 0} stroke={r.stroke} />
        ))}
      </svg>
      <ProviderIcon id={id} className={`h-[18px] w-[18px] ${usable ? '' : 'opacity-40'}`} />
      <span className="pointer-events-none invisible absolute bottom-0 left-full z-50 ml-2 block w-72 rounded-lg border border-border bg-panel p-3 text-left shadow-xl group-hover:visible group-focus-visible:visible">
        <span className="mb-2 block text-xs font-medium text-fg">{providerName(id)}</span>
        {usable && usable.windows.length > 0 ? (
          <>
            <LimitBars windows={usable.windows} />
            <span className="mt-2 flex gap-3 text-[11px] text-muted">
              {RINGS.map((r, i) => (
                <span key={r.window} className="flex items-center gap-1.5">
                  <span className={`h-1.5 w-1.5 rounded-full ${r.dot}`} />
                  {i === 0 ? 'Outer' : 'Inner'} ring: {r.label}
                </span>
              ))}
            </span>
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
    <div className="mb-1 flex flex-col items-center gap-1.5 border-b border-border pb-2">
      {PROVIDERS.map((p) => (
        <Meter key={p} id={p} limits={limits?.[p]} />
      ))}
    </div>
  );
}
