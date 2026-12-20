import { useEffect, useRef } from 'react';
import type { ClientModule } from '@kaizen/module-sdk/client';
import { navigate } from '../router';

function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
}

/** ⌘K palette, ⌘\ activity panel, and `g <key>` navigation (vim/Linear style). */
export function useHotkeys(opts: {
  modules: ClientModule[];
  onPalette(): void;
  onToggleActivity(): void;
}) {
  const ref = useRef(opts);
  ref.current = opts;

  useEffect(() => {
    let leader = 0;
    function onKeyDown(e: KeyboardEvent) {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        ref.current.onPalette();
        return;
      }
      if (mod && e.key === '\\') {
        e.preventDefault();
        ref.current.onToggleActivity();
        return;
      }
      if (mod || e.altKey || isTyping(e.target)) return;

      if (leader && Date.now() - leader < 1000) {
        leader = 0;
        const target = ref.current.modules.find((m) => m.page && m.nav?.shortcut === e.key);
        if (target) {
          e.preventDefault();
          navigate(`/${target.id}`);
        }
        return;
      }
      if (e.key === 'g') leader = Date.now();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
}
