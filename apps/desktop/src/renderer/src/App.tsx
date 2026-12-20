import { useEffect, useMemo, useState } from 'react';
import { ShellContext, moduleClient } from '@kaizen/module-sdk/client';
import type { SystemModule } from '@kaizen/core';
import { clientModules } from './modules';
import { navigate, parsePath, usePath } from './router';
import { NavRail } from './shell/NavRail';
import { TopBar } from './shell/TopBar';
import { CommandPalette } from './shell/CommandPalette';
import { ActivityPanel } from './shell/ActivityPanel';
import { useHotkeys } from './shell/useHotkeys';

const system = moduleClient<SystemModule>('system');

export function App() {
  const path = usePath();
  const { moduleId, subpath } = parsePath(path);
  const active = clientModules.find((m) => m.id === moduleId && m.page);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [activityOpen, setActivityOpen] = useState(true);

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

  useHotkeys({
    modules: clientModules,
    onPalette: () => setPaletteOpen((o) => !o),
    onToggleActivity: toggleActivity,
  });

  const shell = useMemo(() => ({ modules: clientModules, navigate }), []);
  const Page = active?.page;

  return (
    <ShellContext.Provider value={shell}>
      <div className="flex h-full flex-col">
        <TopBar
          module={active}
          subpath={subpath}
          onPalette={() => setPaletteOpen(true)}
          activityOpen={activityOpen}
          onToggleActivity={toggleActivity}
        />
        <div className="flex min-h-0 flex-1">
          <NavRail modules={clientModules} activeId={active?.id} />
          <main className="min-w-0 flex-1 overflow-y-auto">
            {Page ? (
              <Page subpath={subpath} />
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
      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} modules={clientModules} />
    </ShellContext.Provider>
  );
}
