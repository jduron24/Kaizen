import { useExtensions, type ClientModule } from '@kaizen/module-sdk/client';
import { ErrorBoundary } from '@kaizen/ui';
import { navigate } from '../router';

function NavButton({ m, active }: { m: ClientModule; active: boolean }) {
  const Icon = m.icon;
  const hint = m.nav?.shortcut ? `${m.title}  (g ${m.nav.shortcut})` : m.title;
  return (
    <button
      title={hint}
      aria-label={m.title}
      aria-current={active ? 'page' : undefined}
      onClick={() => navigate(`/${m.id}`)}
      className={`relative flex h-10 w-10 shrink-0 items-center justify-center rounded-md transition-colors ${
        active ? 'bg-raised text-fg' : 'text-muted hover:bg-raised/60 hover:text-fg'
      }`}
    >
      {active && <span className="absolute -left-2 h-5 w-0.5 rounded-full bg-accent" />}
      <Icon className="h-[18px] w-[18px]" />
    </button>
  );
}

export function NavRail({ path, modules, activeId }: { path: string; modules: ClientModule[]; activeId?: string }) {
  const lists = useExtensions('nav.list');
  const footer = useExtensions('nav.footer');
  const navs = modules.filter((m) => m.nav && m.page).sort((a, b) => a.nav!.order - b.nav!.order);
  const top = navs.filter((m) => m.nav!.position !== 'bottom');
  const bottom = navs.filter((m) => m.nav!.position === 'bottom');
  return (
    <nav className="flex w-14 shrink-0 flex-col items-center justify-between border-r border-border bg-panel py-3">
      <div className="flex min-h-0 w-full flex-col items-center gap-1 overflow-y-auto [scrollbar-width:none]">
        {top.map((m) => (
          <NavButton key={m.id} m={m} active={m.id === activeId} />
        ))}
        {lists.map((x) => (
          <ErrorBoundary key={x.id} label={x.title}>
            <x.component path={path} />
          </ErrorBoundary>
        ))}
      </div>
      <div className="flex shrink-0 flex-col items-center gap-1">
        {footer.map((x) => (
          <ErrorBoundary key={x.id} label={x.title}>
            <x.component />
          </ErrorBoundary>
        ))}
        {bottom.map((m) => (
          <NavButton key={m.id} m={m} active={m.id === activeId} />
        ))}
      </div>
    </nav>
  );
}
