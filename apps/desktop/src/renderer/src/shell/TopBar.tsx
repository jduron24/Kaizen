import { PanelRight, Search } from 'lucide-react';
import { useExtensions, type ClientModule } from '@kaizen/module-sdk/client';
import { ErrorBoundary } from '@kaizen/ui';

interface Props {
  /** The current route. */
  path: string;
  module?: ClientModule;
  /** Set by the page; falls back to just the module title. */
  crumbs?: string[];
  onPalette(): void;
  activityOpen: boolean;
  onToggleActivity(): void;
}

export function TopBar({ path, module, crumbs: pageCrumbs, onPalette, activityOpen, onToggleActivity }: Props) {
  const items = useExtensions('topbar.item');
  const isMac = window.kaizen.platform === 'darwin';
  const crumbs = ['Kaizen', module?.title ?? '—', ...(pageCrumbs ?? [])];
  return (
    <header
      className={`drag flex h-11 shrink-0 items-center justify-between border-b border-border bg-panel pr-3 ${
        isMac ? 'pl-[84px]' : 'pl-4'
      }`}
    >
      <ol className="flex items-center gap-1.5 text-[13px]">
        {crumbs.map((c, i) => (
          <li key={i} className="flex items-center gap-1.5">
            {i > 0 && <span className="text-border">/</span>}
            <span className={`max-w-64 truncate ${i === crumbs.length - 1 ? 'text-fg' : 'text-muted'}`}>{c}</span>
          </li>
        ))}
      </ol>
      <div className="no-drag flex items-center gap-2">
        <button
          onClick={onPalette}
          className="flex items-center gap-2 rounded-md border border-border bg-bg px-2.5 py-1 text-xs text-muted hover:text-fg"
        >
          <Search className="h-3.5 w-3.5" />
          <span>Search or run a command</span>
          <kbd className="font-mono text-[11px]">⌘K</kbd>
        </button>
        {items.map((x) => (
          <ErrorBoundary key={x.id} label={x.title}>
            <x.component path={path} />
          </ErrorBoundary>
        ))}
        <button
          onClick={onToggleActivity}
          title="Toggle activity (⌘\)"
          aria-pressed={activityOpen}
          className={`rounded-md p-1.5 hover:bg-raised ${activityOpen ? 'text-fg' : 'text-muted'}`}
        >
          <PanelRight className="h-4 w-4" />
        </button>
      </div>
    </header>
  );
}
