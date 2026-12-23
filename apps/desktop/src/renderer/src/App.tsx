import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ShellContext, moduleClient, useKaizenEvents, type ShellContextValue } from '@kaizen/module-sdk/client';
import type { SystemModule } from '@kaizen/core';
import { ErrorBoundary } from '@kaizen/ui';
import { clientModules } from './modules';
import { navigate, parsePath, usePath } from './router';
import { NavRail } from './shell/NavRail';
import { TopBar } from './shell/TopBar';
import { CommandPalette } from './shell/CommandPalette';
import { ActivityPanel } from './shell/ActivityPanel';
import { Toasts, type Toast } from './shell/Toasts';
import { useHotkeys } from './shell/useHotkeys';

const system = moduleClient<SystemModule>('system');


export function App() {
  const path = usePath();
  const { moduleId, subpath } = parsePath(path);
  const active = clientModules.find((m) => m.id === moduleId && m.page);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [activityOpen, setActivityOpen] = useState(true);
  const [toasts, setToasts] = useState<Toast[]>([]);
  // Breadcrumbs by level; pages clear theirs on unmount, and pages remount when the module changes.
  const [crumbs, setCrumbState] = useState<Record<number, string[]>>({});
  const toastId = useRef(0);

  // Restore the activity panel's state.
  useEffect(() => {
    void system.getSetting({ key: 'activityOpen' }).then((v) => {
      if (typeof v === 'boolean') setActivityOpen(v);
    });
  }, []);

  const toggleActivity = () =>
    setActivityOpen((open) => {
      void system.setSetting({ key: 'activityOpen', value: !open });
      return !open;
    });

  const toast = useCallback<ShellContextValue['toast']>((message, kind = 'info', opts) => {
    const id = ++toastId.current;
    setToasts((t) => [...t.slice(-3), { id, message, kind, onClick: opts?.onClick }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), opts?.onClick ? 8000 : kind === 'error' ? 6000 : 3000);
  }, []);

  // Clicking a system notification opens its page.
  useKaizenEvents((e) => {
    if (e.type === 'app.navigate') navigate((e.payload as { path: string }).path);
  });

  const setCrumbs = useCallback<ShellContextValue['setCrumbs']>((level, parts) => {
    setCrumbState((prev) => {
      const next = { ...prev };
      if (parts) next[level] = parts;
      else delete next[level];
      return next;
    });
  }, []);

  useHotkeys({
    modules: clientModules,
    onPalette: () => setPaletteOpen((o) => !o),
    onToggleActivity: toggleActivity,
  });

  const shell = useMemo<ShellContextValue>(
    () => ({ modules: clientModules, navigate, toast, setCrumbs }),
    [toast, setCrumbs],
  );

  // The deepest breadcrumbs win.
  const pageCrumbs = Object.entries(crumbs).sort(([a], [b]) => Number(b) - Number(a))[0]?.[1];

  const Page = active?.page;

  return (
    <ShellContext.Provider value={shell}>
      <div className="flex h-full flex-col">
        <TopBar
          path={path}
          module={active}
          crumbs={pageCrumbs}
          onPalette={() => setPaletteOpen(true)}
          activityOpen={activityOpen}
          onToggleActivity={toggleActivity}
        />
        <div className="flex min-h-0 flex-1">
          <NavRail path={path} modules={clientModules} activeId={active?.id} />
          <main className="min-w-0 flex-1 overflow-y-auto">
            {Page ? (
              <ErrorBoundary label={active?.title ?? 'This page'} resetKey={path}>
                <Page key={moduleId} subpath={subpath} />
              </ErrorBoundary>
            ) : (
              <div className="p-8 text-sm text-muted">
                Nothing lives at <code className="font-mono">{path}</code>.{' '}
                <button className="text-accent hover:underline" onClick={() => navigate('/today')}>
                  Go to Today
                </button>
              </div>
            )}
          </main>
          {activityOpen && <ActivityPanel />}
        </div>
      </div>
      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} modules={clientModules} toast={toast} />
      <Toasts toasts={toasts} onDismiss={(id) => setToasts((t) => t.filter((x) => x.id !== id))} />
    </ShellContext.Provider>
  );
}
