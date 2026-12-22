import { describe, expect, it } from 'vitest';
import { iconScore, linkedIcons } from './icon';

describe('project icons', () => {
  it('prefers the app icon over logos, examples and unrelated images', () => {
    const order = ['public/favicon.svg', 'app/icon.png', 'app/favicon.ico', 'public/logo.png', 'examples/a/favicon.png', 'src/arrow-icon.svg'];
    expect([...order].reverse().sort((a, b) => iconScore(b) - iconScore(a))).toEqual(order);
    expect(iconScore('src/arrow-icon.svg')).toBe(0);
  });

  it('reads the icon a page links to', () => {
    expect(linkedIcons('<link rel="stylesheet" href="/a.css"><link href="/crm.png?v=2" rel="shortcut icon">', 'apps/web/index.html')).toEqual(['apps/web/crm.png', 'apps/web/public/crm.png']);
    expect(linkedIcons('<link rel="icon" href="https://x.com/a.png"><link rel="icon" href="/vite.svg"><link rel="icon" href="../../x.png">', 'index.html')).toEqual([]);
  });
});
