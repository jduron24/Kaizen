import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { errorMessage, useKaizenEvents, useShell } from '@kaizen/module-sdk/client';
import { useQuery } from '@kaizen/ui';
import { ProjectIcon } from '@kaizen/projects/client';
import type { RecentChat } from './server';
import { llmApi as api } from './run';

export const chatPath = (c: Pick<RecentChat, 'id' | 'projectId'>) => `/projects/${c.projectId}/ask/chat/${c.id}`;

/** Chats you messaged in the last 30 minutes, in the left bar. ⌘1–⌘5 open them; ⌘E opens the latest chat of any age that you're not already in. */
export function ActiveChats({ path }: { path: string }) {
  const { navigate, toast } = useShell();
  const q = useQuery(() => api.activeChats(), []);
  /** The chat being pointed at, and where to put its label: the bar scrolls, so it can't hold the label itself. */
  const [hint, setHint] = useState<{ id: string; top: number } | null>(null);
  useKaizenEvents((e) => {
    if (e.type === 'llm.chats' || e.type === 'llm.run.started' || e.type === 'llm.run.finished' || e.type.startsWith('project.')) q.reload();
  });
  const { reload } = q;
  useEffect(() => {
    const t = setInterval(reload, 30_000); // chats leave as they get old
    return () => clearInterval(t);
  }, [reload]);
  const chats = q.data ?? [];
  const isOpen = (c: RecentChat) => path === chatPath(c) || path.startsWith(`${chatPath(c)}/`);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A focused terminal uses ⌘1–⌘9 for its own tabs and has already handled them.
      if (e.defaultPrevented || !e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.repeat) return;
      if (e.key.toLowerCase() === 'e') {
        e.preventDefault();
        void api.recentChats().then((recent) => {
          const latest = recent.find((c) => !isOpen(c));
          if (latest) navigate(chatPath(latest));
        });
        return;
      }
      const target = chats.find((c) => String(c.slot) === e.key);
      if (!target) return;
      e.preventDefault();
      navigate(chatPath(target));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  if (chats.length === 0) return null;
  const hinted = chats.find((c) => c.id === hint?.id);
  return (
    <div role="group" aria-label="Active chats" className="mt-2 flex flex-col items-center gap-0.5 border-t border-border pt-2" onMouseLeave={() => setHint(null)}>
      {chats.map((c) => {
        const show = (el: HTMLElement) => setHint({ id: c.id, top: el.getBoundingClientRect().top });
        return (
          <div key={c.id} className="group relative" onMouseEnter={(e) => show(e.currentTarget)}>
            <button
              aria-label={`Chat ${c.title} in ${c.projectName}${c.running ? ', answering' : ''}`}
              aria-current={isOpen(c) ? 'page' : undefined}
              onClick={() => navigate(chatPath(c))}
              onFocus={(e) => show(e.currentTarget)}
              onBlur={() => setHint(null)}
              className={`relative flex h-11 w-11 flex-col items-center justify-center gap-1 rounded-md ${isOpen(c) ? 'bg-raised text-fg' : 'text-muted hover:bg-raised/60 hover:text-fg'}`}
            >
              {isOpen(c) && <span className="absolute -left-1.5 h-5 w-0.5 rounded-full bg-accent" />}
              <span className="relative">
                <ProjectIcon id={c.projectId} className="h-5 w-5" />
                {c.running && <span className="absolute -right-1 -top-1 h-2 w-2 animate-pulse rounded-full bg-accent ring-2 ring-panel" />}
              </span>
              <kbd className="font-mono text-[10px] leading-none">⌘{c.slot}</kbd>
            </button>
            <button
              aria-label={`Take ${c.title} off the bar`}
              title="Take off the bar until you message it again"
              tabIndex={-1}
              onClick={() => void api.dropActiveChat({ id: c.id }).catch((err: unknown) => toast(errorMessage(err), 'error'))}
              className="absolute -right-0.5 -top-0.5 hidden rounded-full border border-border bg-raised p-0.5 text-muted hover:text-fg group-hover:block"
            >
              <X className="h-2.5 w-2.5" />
            </button>
          </div>
        );
      })}
      {hint && hinted && (
        <div role="tooltip" style={{ top: hint.top }} className="pointer-events-none fixed left-16 z-50 max-w-72 rounded-lg border border-border bg-panel px-3 py-2 shadow-xl">
          <p className="truncate text-[13px] text-fg">{hinted.title}</p>
          <p className="truncate text-[11px] text-muted">
            {hinted.projectName}
            {hinted.running ? ' · answering…' : ''}
          </p>
        </div>
      )}
    </div>
  );
}
