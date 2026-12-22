import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, extname, join, posix, sep } from 'node:path';

const MIME: Record<string, string> = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
};
const SKIP = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', 'vendor', 'target', 'venv', 'Pods', 'DerivedData', '__pycache__']);
const MAX_ENTRIES = 40_000;
const MAX_IMAGES = 1000;
const MAX_BYTES = 5 * 1024 * 1024;

/** How likely an image is the app's own icon; 0 if its name doesn't say so. */
export function iconScore(path: string): number {
  const parts = path.split('/');
  const name = parts.pop()!.toLowerCase();
  const kind = /^favicon\.svg$|^icon\.svg$/.test(name)
    ? 100
    : /^apple-(touch-)?icon.*\.png$/.test(name)
      ? 95
      : /^(app-?)?icon([-_]?\d+(x\d+)?)?\.(png|webp|jpe?g)$/.test(name)
        ? 90
        : /^(favicon|android-chrome)[-_\dx]*\.(png|webp)$/.test(name)
          ? 85
          : name === 'favicon.ico'
            ? 80
            : /^logo[-_]?\d*\.(svg|png|webp|jpe?g)$/.test(name)
              ? 60
              : 0;
  if (!kind) return 0;
  const example = parts.some((p) => /^(examples?|fixtures?|templates?|tests?|__tests__|docs?|demos?|samples?)$/i.test(p));
  return Math.max(1, kind - parts.length * 3 - (example ? 50 : 0));
}

/** The files a page names in `<link rel="icon">`, as project paths. `/x` may be in the page's folder or its `public`. */
export function linkedIcons(html: string, page: string): string[] {
  const dir = posix.dirname(page);
  return (html.match(/<link\b[^>]*>/gi) ?? [])
    .filter((tag) => /\brel\s*=\s*["']?[^"'>]*\bicon\b/i.test(tag))
    .flatMap((tag) => {
      const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1]?.replace(/[?#].*$/, '');
      if (!href || /^(https?:|data:|\/\/)/i.test(href)) return [];
      const file = href.replace('%PUBLIC_URL%', '').replace(/^\/+/, '');
      return [posix.join(dir, file), posix.join(dir, 'public', file)];
    })
    .filter((p) => !p.startsWith('..') && basename(p) !== 'vite.svg'); // the starter template's logo
}

export interface FoundImages {
  /** Project paths, likeliest icons first. */
  images: string[];
  /** The web app's own icon, if there is one. */
  best: string | null;
}

/** Every image in the project, skipping hidden, installed and built folders. Doesn't follow links. */
export async function findImages(root: string): Promise<FoundImages> {
  const images: string[] = [];
  const pages: string[] = [];
  let level = [''];
  let seen = 0;
  // Shallow folders first, so the limits cut the deepest files.
  while (level.length && seen < MAX_ENTRIES && images.length < MAX_IMAGES) {
    const next: string[] = [];
    for (let i = 0; i < level.length && seen < MAX_ENTRIES && images.length < MAX_IMAGES; i += 32) {
      const batch = level.slice(i, i + 32);
      const lists = await Promise.all(batch.map((d) => readdir(join(root, d), { withFileTypes: true }).catch(() => [])));
      lists.forEach((entries, j) => {
        seen += entries.length;
        for (const e of entries) {
          const path = batch[j] ? `${batch[j]}/${e.name}` : e.name;
          if (e.isDirectory()) {
            if (!e.name.startsWith('.') && !SKIP.has(e.name)) next.push(path);
          } else if (e.isFile()) {
            if (MIME[extname(e.name).toLowerCase()]) images.push(path);
            else if (e.name === 'index.html' && pages.length < 20) pages.push(path);
          }
        }
      });
    }
    level = next;
  }
  images.splice(MAX_IMAGES);

  const known = new Set(images);
  let linked: string | null = null;
  for (const page of pages) {
    const html = await readFile(join(root, page), 'utf8').catch(() => '');
    linked = linkedIcons(html, page).find((p) => known.has(p)) ?? null;
    if (linked) break;
  }
  const score = new Map(images.map((p) => [p, p === linked ? 1000 : iconScore(p)]));
  images.sort((a, b) => score.get(b)! - score.get(a)! || a.localeCompare(b));
  // Low scores are icons of examples and tests, not of the app.
  return { images, best: images[0] && score.get(images[0])! >= 40 ? images[0] : null };
}

/** An image inside the project as a data URL. Refuses anything outside it, links included. */
export async function readImage(root: string, path: string): Promise<string> {
  const mime = MIME[extname(path).toLowerCase()];
  if (!mime) throw new Error('Not an image Kaizen can show');
  const base = await realpath(root);
  const file = await realpath(join(base, path)).catch(() => null);
  if (!file) throw new Error(`Image not found: ${path}`);
  if (!dirname(file).concat(sep).startsWith(base.endsWith(sep) ? base : base + sep) || !MIME[extname(file).toLowerCase()]) throw new Error("That image isn't in the project");
  const info = await stat(file);
  if (!info.isFile()) throw new Error(`Image not found: ${path}`);
  if (info.size > MAX_BYTES) throw new Error('That image is over 5 MB');
  return `data:${mime};base64,${(await readFile(file)).toString('base64')}`;
}
