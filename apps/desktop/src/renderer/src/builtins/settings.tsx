import { useEffect, useState, type ReactNode } from 'react';
import { Settings } from 'lucide-react';
import { defineClientModule, moduleClient, useCrumbs, useExtensions } from '@kaizen/module-sdk/client';
import type { SystemModule } from '@kaizen/core';
import type { DesktopModule } from '../../../main/desktopModule';

const system = moduleClient<SystemModule>('system');
const desktop = moduleClient<DesktopModule>('desktop');

type SystemInfo = Awaited<ReturnType<typeof system.info>>;
type DesktopInfo = Awaited<ReturnType<typeof desktop.info>>;

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-6 border-b border-border py-3 last:border-0">
      <span className="text-sm text-muted">{label}</span>
      <span className="text-right text-sm text-fg">{children}</span>
    </div>
  );
}

function SettingsPage() {
  const sections = useExtensions('settings.section');
  useCrumbs([]);
  const [sys, setSys] = useState<SystemInfo | null>(null);
  const [dsk, setDsk] = useState<DesktopInfo | null>(null);
  const [login, setLogin] = useState(false);
  const [loginNote, setLoginNote] = useState('');

  useEffect(() => {
    void system.info().then(setSys);
    void desktop.info().then(setDsk);
    void desktop.getLaunchAtLogin().then(setLogin);
  }, []);

  async function toggleLogin() {
    const res = await desktop.setLaunchAtLogin({ enabled: !login });
    if (res.applied) setLogin(!login);
    else setLoginNote(res.reason);
  }

  return (
    <div className="mx-auto max-w-3xl space-y-8 p-8">
      <h1 className="text-2xl font-semibold tracking-tight">Settings</h1>

      <section className="rounded-lg border border-border bg-panel px-4">
        <Row label="Open at login">
          <label className="flex cursor-pointer items-center gap-2">
            <input type="checkbox" checked={login} onChange={() => void toggleLogin()} className="accent-accent" />
            {loginNote && <span className="text-xs text-muted">{loginNote}</span>}
          </label>
        </Row>
        <Row label="Global hotkey">
          <kbd className="font-mono">{dsk?.hotkey ?? '…'}</kbd>{' '}
          {dsk && !dsk.hotkeyRegistered && <span className="text-xs text-accent">(in use by another app)</span>}
        </Row>
      </section>

      {sections.map((sec) => (
        <section key={sec.id}>
          <h2 className="mb-3 text-xs font-medium uppercase tracking-wider text-muted">{sec.title}</h2>
          <div className="rounded-lg border border-border bg-panel px-4">
            <sec.component />
          </div>
        </section>
      ))}

      <section className="rounded-lg border border-border bg-panel px-4">
        <Row label="Version">{sys?.version ?? '…'}</Row>
        <Row label="Data folder">
          <code className="select-text font-mono text-xs">{sys?.dataDir ?? '…'}</code>
        </Row>
        <Row label="Runtime">
          {dsk ? `Electron ${dsk.electron} · Node ${dsk.node} · ${dsk.platform}` : '…'}
        </Row>
      </section>

      <section>
        <h2 className="mb-3 text-xs font-medium uppercase tracking-wider text-muted">Loaded modules</h2>
        <div className="rounded-lg border border-border bg-panel px-4">
          {sys?.modules.map((m) => (
            <Row key={m.id} label={m.name}>
              <span className="font-mono text-xs text-muted">{m.procedures.join(', ') || '—'}</span>
            </Row>
          ))}
        </div>
      </section>
    </div>
  );
}

export default defineClientModule({
  id: 'settings',
  title: 'Settings',
  icon: Settings,
  nav: { order: 100, position: 'bottom', shortcut: ',' },
  page: SettingsPage,
  commands: [
    { id: 'settings.open', title: 'Open Settings', keywords: ['preferences'], run: ({ navigate }) => navigate('/settings') },
  ],
});
