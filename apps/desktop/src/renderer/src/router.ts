import { useSyncExternalStore } from 'react';

export const HOME = '/today';

export function currentPath(): string {
  const path = window.location.hash.replace(/^#/, '');
  return path.startsWith('/') && path.length > 1 ? path : HOME;
}

function subscribe(cb: () => void) {
  window.addEventListener('hashchange', cb);
  return () => window.removeEventListener('hashchange', cb);
}

export function usePath(): string {
  return useSyncExternalStore(subscribe, currentPath);
}

export function navigate(path: string) {
  window.location.hash = path.startsWith('/') ? path : `/${path}`;
}

/** `/projects/payments-api/notes` → `{ moduleId: 'projects', subpath: '/payments-api/notes' }` */
export function parsePath(path: string): { moduleId: string; subpath: string } {
  const [, moduleId = '', ...rest] = path.split('/');
  return { moduleId, subpath: rest.length ? `/${rest.join('/')}` : '' };
}
