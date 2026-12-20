import { Sun } from 'lucide-react';
import { defineClientModule, useShell, type ClientWidget } from '@kaizen/module-sdk/client';
import { ErrorBoundary } from '@kaizen/ui';

function greeting(now = new Date()): string {
  const h = now.getHours();
  if (h < 12) return 'Good morning';
  if (h < 18) return 'Good afternoon';
  return 'Good evening';
}

function TodayPage() {
  const { modules } = useShell();
  const widgets: ClientWidget[] = modules
    .flatMap((m) => m.widgets ?? [])
    .sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
  const date = new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });

  return (
    <div className="mx-auto max-w-6xl p-8">
      <header className="mb-8">
        <p className="text-sm text-muted">{date}</p>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight">{greeting()}.</h1>
      </header>
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        {widgets.map((w) => (
          <section
            key={w.id}
            className={`rounded-lg border border-border bg-panel p-4 ${
              w.span === 3 ? 'md:col-span-3' : w.span === 2 ? 'md:col-span-2' : ''
            }`}
          >
            <h2 className="mb-3 text-xs font-medium uppercase tracking-wider text-muted">{w.title}</h2>
            <ErrorBoundary label={w.title}>
              <w.component />
            </ErrorBoundary>
          </section>
        ))}
      </div>
    </div>
  );
}

function Kbd({ children }: { children: string }) {
  return (
    <kbd className="rounded border border-border bg-bg px-1.5 py-0.5 font-mono text-[11px] text-fg">{children}</kbd>
  );
}

function WelcomeWidget() {
  return (
    <div className="space-y-2 text-sm leading-relaxed text-fg/90">
      <p>
        Kaizen is your cockpit: you <span className="text-accent">command, review and reflect</span> here. You
        never write code here.
      </p>
      <p className="text-muted">
        Add a project (⌘K → "Add project…"), capture notes and decisions next to it, review your changes, and ask
        Claude or Codex about any commit or diff from the project's Ask tab. Agents plug in here next.
      </p>
    </div>
  );
}

function ShortcutsWidget() {
  const { modules } = useShell();
  const navs = modules.filter((m) => m.nav?.shortcut);
  return (
    <ul className="space-y-2 text-sm">
      <li className="flex items-center justify-between">
        <span className="text-muted">Command palette</span>
        <Kbd>⌘K</Kbd>
      </li>
      <li className="flex items-center justify-between">
        <span className="text-muted">Toggle activity panel</span>
        <Kbd>⌘\</Kbd>
      </li>
      <li className="flex items-center justify-between">
        <span className="text-muted">Show / hide Kaizen (anywhere)</span>
        <Kbd>⌥Space</Kbd>
      </li>
      {navs.map((m) => (
        <li key={m.id} className="flex items-center justify-between">
          <span className="text-muted">Go to {m.title}</span>
          <Kbd>{`g ${m.nav!.shortcut!}`}</Kbd>
        </li>
      ))}
    </ul>
  );
}

export default defineClientModule({
  id: 'today',
  title: 'Today',
  icon: Sun,
  nav: { order: 0, shortcut: 't' },
  page: TodayPage,
  widgets: [
    { id: 'today.welcome', title: 'Welcome', component: WelcomeWidget, span: 2, order: 0 },
    { id: 'today.shortcuts', title: 'Shortcuts', component: ShortcutsWidget, order: 1 },
  ],
  commands: [
    {
      id: 'today.open',
      title: 'Open Today',
      keywords: ['home', 'dashboard'],
      run: ({ navigate }) => navigate('/today'),
    },
  ],
});
