import { useEffect, useRef, useState } from 'react';
import { Bell, BellRing, CircleCheck, CircleX } from 'lucide-react';
import { defineClientModule, errorMessage, moduleClient, useKaizenEvents, useShell } from '@kaizen/module-sdk/client';
import { Spinner, relativeTime, useQuery } from '@kaizen/ui';
import type server from './server';
import type { Notice, NoticeStatus, NotificationSettings } from './server';

const api = moduleClient<typeof server>('notifications');

function StatusIcon({ status }: { status: NoticeStatus }) {
  if (status === 'failed') return <CircleX aria-label="Failed" className="h-4 w-4 shrink-0 text-red-400" />;
  if (status === 'attention') return <BellRing aria-label="Wants your attention" className="h-4 w-4 shrink-0 text-accent" />;
  return <CircleCheck aria-label="Finished" className="h-4 w-4 shrink-0 text-emerald-400" />;
}

/** Tells the server which page is on screen, so it stays quiet about results you're looking at. */
function useReportViewing(path: string) {
  useEffect(() => {
    const report = () => void api.viewing({ path: document.hasFocus() ? path : null }).catch(() => {});
    const away = () => void api.viewing({ path: null }).catch(() => {});
    report();
    window.addEventListener('focus', report);
    window.addEventListener('blur', away);
    return () => {
      window.removeEventListener('focus', report);
      window.removeEventListener('blur', away);
    };
  }, [path]);
}

const row = 'flex w-full items-start gap-2.5 px-3 py-2 text-left hover:bg-raised';

function Panel({ notices, unread, onOpen }: { notices: Notice[]; unread: number; onOpen(path: string, id?: string): void }) {
  const { toast } = useShell();
  const workers = useQuery(() => api.workers(), []);
  const { reload } = workers;
  useEffect(() => {
    const t = setInterval(reload, 2000);
    return () => clearInterval(t);
  }, [reload]);

  return (
    <div role="dialog" aria-label="Notifications" className="absolute right-0 top-full z-50 mt-2 flex max-h-[70vh] w-96 flex-col overflow-hidden rounded-lg border border-border bg-panel shadow-2xl">
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-border px-3">
        <h2 className="text-xs font-medium uppercase tracking-wider text-muted">Workers</h2>
        {unread > 0 && (
          <button className="text-xs text-accent hover:underline" onClick={() => void api.markAllRead().catch((err: unknown) => toast(errorMessage(err), 'error'))}>
            Mark all read
          </button>
        )}
      </div>
      <div className="overflow-y-auto py-1">
        {workers.data?.map((w) => (
          <button key={w.id} className={row} onClick={() => onOpen(w.path)}>
            <Spinner className="mt-0.5 shrink-0" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] text-fg">{w.title}</span>
              <span className="block truncate text-[11px] text-muted">{[w.projectName, w.detail, 'working'].filter(Boolean).join(' · ')}</span>
            </span>
          </button>
        ))}
        {notices.map((n) => (
          <button key={n.id} className={row} onClick={() => onOpen(n.path, n.id)}>
            <span className="mt-0.5">
              <StatusIcon status={n.status} />
            </span>
            <span className="min-w-0 flex-1">
              <span className={`block truncate text-[13px] ${n.read ? 'text-muted' : 'font-medium text-fg'}`}>{n.title}</span>
              <span className={`block truncate text-[11px] ${n.status === 'failed' && !n.read ? 'text-red-400' : 'text-muted'}`} title={n.detail}>
                {[n.projectName, n.detail].filter(Boolean).join(' · ')}
              </span>
            </span>
            <span className="flex shrink-0 items-center gap-1.5 pt-0.5 text-[11px] text-muted">
              {relativeTime(n.createdAt)}
              <span aria-label={n.read ? undefined : 'Unread'} className={`h-1.5 w-1.5 rounded-full ${n.read ? '' : 'bg-accent'}`} />
            </span>
          </button>
        ))}
        {notices.length === 0 && workers.data?.length === 0 && <p className="px-3 py-4 text-sm text-muted">Nothing yet. When an agent, a chat or a long terminal command finishes, it shows up here.</p>}
      </div>
    </div>
  );
}

function BellButton({ path }: { path: string }) {
  const { navigate, toast } = useShell();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const list = useQuery(() => api.list(), []);
  useReportViewing(path);

  function go(to: string, id?: string) {
    setOpen(false);
    if (id) void api.markRead({ id }).catch(() => {});
    navigate(to);
  }

  useKaizenEvents((e) => {
    if (e.type === 'notifications.changed') list.reload();
    if (e.type === 'notifications.added') {
      const n = e.payload as Notice;
      toast([n.title, [n.projectName, n.detail].filter(Boolean).join(' · ')].join('\n'), n.status === 'failed' ? 'error' : 'info', { onClick: () => go(n.path, n.id) });
    }
  });

  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const escape = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('pointerdown', outside);
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('pointerdown', outside);
      window.removeEventListener('keydown', escape);
    };
  }, [open]);

  const unread = list.data?.unread ?? 0;
  return (
    <div ref={box} className="relative">
      <button
        title="Workers and notifications"
        aria-label={unread ? `Notifications, ${unread} unread` : 'Notifications'}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={`relative rounded-md p-1.5 hover:bg-raised ${open || unread ? 'text-fg' : 'text-muted'}`}
      >
        <Bell className="h-4 w-4" />
        {unread > 0 && (
          <span className="absolute -right-0.5 -top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-accent px-1 text-[9px] font-semibold leading-none text-black">{unread > 99 ? '99+' : unread}</span>
        )}
      </button>
      {open && <Panel notices={list.data?.notices ?? []} unread={unread} onOpen={go} />}
    </div>
  );
}

function SettingsSection() {
  const { toast } = useShell();
  const q = useQuery(() => api.settings(), []);
  const toggle = (key: keyof NotificationSettings, value: boolean) =>
    void api.setSettings({ [key]: value }).then(q.setData, (err: unknown) => toast(errorMessage(err), 'error'));
  const options = [
    ['system', 'macOS notifications', 'While Kaizen is hidden or in the background. macOS may ask you to allow them.'],
    ['terminals', 'Terminals', 'When a command that ran for 30 seconds or more ends, or a program rings the bell.'],
  ] as const;
  return (
    <>
      {options.map(([key, label, hint]) => (
        <label key={key} className="flex cursor-pointer items-start justify-between gap-6 border-b border-border py-3 last:border-0">
          <span>
            <span className="block text-sm text-muted">{label}</span>
            <span className="mt-0.5 block text-xs text-muted/70">{hint}</span>
          </span>
          <input type="checkbox" className="mt-1 accent-accent" disabled={!q.data} checked={q.data?.[key] ?? false} onChange={(e) => toggle(key, e.target.checked)} />
        </label>
      ))}
    </>
  );
}

export default defineClientModule({
  id: 'notifications',
  title: 'Notifications',
  icon: Bell,
  extensions: [
    { point: 'topbar.item', id: 'notifications.bell', title: 'Notifications', component: BellButton },
    { point: 'settings.section', id: 'notifications.settings', title: 'Notifications', component: SettingsSection },
  ],
});
