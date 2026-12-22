/**
 * The xterm screens. They live outside React, one per open terminal, so switching tabs or pages
 * keeps the scrollback and full-screen programs exactly as they were.
 */
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { moduleClient } from '@kaizen/module-sdk/client';
import type server from './server';
import type { TerminalData } from './server';

export const terminalApi = moduleClient<typeof server>('terminal');

export interface Screen {
  term: Terminal;
  fit: FitAddon;
  /** Moved into the page while its tab is showing. */
  element: HTMLDivElement;
  /** Handles app shortcuts (⌘T, ⌘W, ⌘1–9) while its tab is showing. Returns true if it used the key. */
  onShortcut: ((e: KeyboardEvent) => boolean) | null;
  receive(d: TerminalData): void;
}

const screens = new Map<string, Screen>();
let listening = false;

const color = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(`--color-${name}`).trim();

/** Links open in the browser with ⌘-click, as in other macOS terminals. The app window hands them to the browser. */
function openLink(e: MouseEvent, url: string) {
  if (e.metaKey || e.ctrlKey) window.open(url);
}

export function screenFor(id: string): Screen {
  const existing = screens.get(id);
  if (existing) return existing;

  const term = new Terminal({
    cursorBlink: true,
    fontFamily: "ui-monospace, 'SF Mono', Menlo, monospace",
    fontSize: 12.5,
    lineHeight: 1.2,
    scrollback: 10_000,
    linkHandler: { activate: openLink },
    theme: {
      background: color('bg'),
      foreground: color('fg'),
      cursor: color('accent'),
      cursorAccent: color('bg'),
      selectionBackground: `${color('accent')}55`,
    },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new WebLinksAddon(openLink));
  const element = document.createElement('div');
  element.style.height = '100%';

  // Output that arrives before the history does is held back, then deduplicated against it.
  let end: number | null = null;
  let early: TerminalData[] = [];
  let replaying = true;
  const screen: Screen = {
    term,
    fit,
    element,
    onShortcut: null,
    receive(d) {
      if (end === null) early.push(d);
      else if (d.end > end) {
        end = d.end;
        term.write(d.data);
      }
    },
  };
  screens.set(id, screen);

  if (!listening) {
    listening = true;
    window.kaizen.onEvent((e) => {
      if (e.type === 'terminal.data') {
        const d = e.payload as TerminalData;
        screens.get(d.id)?.receive(d);
      }
    });
  }

  // Replaying old output repeats any questions programs asked the terminal; those answers must not be typed into the shell.
  term.onData((data) => {
    if (!replaying) void terminalApi.write({ id, data }).catch(() => {});
  });
  term.onResize(({ cols, rows }) => void terminalApi.resize({ id, cols, rows }).catch(() => {}));
  term.attachCustomKeyEventHandler((e) => {
    if (e.type === 'keydown' && screen.onShortcut?.(e)) {
      e.preventDefault();
      return false;
    }
    return true;
  });

  void terminalApi
    .attach({ id })
    .then((a) => {
      end = a.end;
      term.write(a.history, () => (replaying = false));
      for (const d of early) screen.receive(d);
      early = [];
    })
    .catch(() => {}); // closed meanwhile; the tab goes away by itself

  return screen;
}

/** Drop the screens of a project's terminals that are no longer open. */
export function forgetClosed(openIds: string[], wereOpen: string[]) {
  for (const id of wereOpen) {
    if (openIds.includes(id)) continue;
    screens.get(id)?.term.dispose();
    screens.get(id)?.element.remove();
    screens.delete(id);
  }
}
