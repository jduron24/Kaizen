import { useEffect, useState } from 'react';
import { moduleClient, useKaizenEvents } from '@kaizen/module-sdk/client';
import type { KaizenEvent } from '@kaizen/module-sdk';
import type { SystemModule } from '@kaizen/core';

const system = moduleClient<SystemModule>('system');

function relative(ts: string): string {
  const s = Math.round((Date.now() - new Date(ts).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(ts).toLocaleDateString();
}

export function ActivityPanel() {
  const [events, setEvents] = useState<KaizenEvent[]>([]);
  const [, tick] = useState(0);

  useEffect(() => {
    void system.recentEvents(50).then(setEvents);
    const t = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, []);

  useKaizenEvents((e) => {
    if (e.ephemeral) return; // live-only events (e.g. streamed tokens) aren't activity
    setEvents((prev) => (prev.some((p) => p.id === e.id) ? prev : [e, ...prev].slice(0, 100)));
  });

  return (
    <aside className="flex w-72 shrink-0 flex-col border-l border-border bg-panel">
      <h2 className="px-4 pb-2 pt-4 text-xs font-medium uppercase tracking-wider text-muted">Activity</h2>
      <ol className="flex-1 space-y-1 overflow-y-auto px-2 pb-4">
        {events.length === 0 && <li className="px-2 py-1 text-sm text-muted">Nothing yet.</li>}
        {events.map((e) => (
          <li key={e.id} className="rounded-md px-2 py-1.5 hover:bg-raised">
            <div className="flex items-center gap-2 text-[13px]">
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
              <span className="truncate font-mono text-fg">{e.type}</span>
            </div>
            <div className="ml-3.5 text-[11px] text-muted">
              {e.source} · {relative(e.ts)}
            </div>
          </li>
        ))}
      </ol>
    </aside>
  );
}
