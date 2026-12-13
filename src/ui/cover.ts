import type { BookMeta } from '../types';

const PALETTES: [string, string][] = [
  ['#ff7a59', '#6a2ff0'], ['#f6c065', '#e0533d'], ['#3fc9a5', '#1b4f8f'], ['#f29bb0', '#3b2b7a'],
  ['#b77cf5', '#f06aa8'], ['#13a397', '#1e2a5e'], ['#f58a5b', '#7a1f4b'], ['#5aa9f7', '#2b3a9e'],
  ['#e8a33d', '#4a2b5e'], ['#8fb3ff', '#4a2f9c'], ['#5fd0c0', '#2f6d9e'], ['#ff9a8b', '#c0397a'],
];

function hash(s: string): number {
  let n = 2166136261;
  for (const ch of s) n = Math.imul(n ^ ch.charCodeAt(0), 16777619) >>> 0;
  return n;
}

/** Portada generada a partir del título (los PDF no traen portada utilizable). */
export function coverEl(book: Pick<BookMeta, 'id' | 'title' | 'format'>, size: 'sm' | 'md' | 'lg' = 'md'): HTMLElement {
  const h = hash(book.id + book.title);
  const [a, b] = PALETTES[h % PALETTES.length];
  const angle = 120 + (h % 60);
  const el = document.createElement('div');
  el.className = `cover cover-${size}`;
  el.style.background = `radial-gradient(circle at ${20 + (h % 50)}% ${15 + ((h >> 3) % 40)}%, rgba(255,255,255,.28), transparent 45%), linear-gradient(${angle}deg, ${a}, ${b})`;

  const fmt = document.createElement('span');
  fmt.className = 'cover-fmt';
  fmt.textContent = book.format.toUpperCase();

  const title = document.createElement('span');
  title.className = 'cover-title';
  title.textContent = book.title;

  const ring = document.createElement('span');
  ring.className = 'cover-ring';
  ring.style.right = `${-20 + (h % 30)}%`;
  ring.style.top = `${-25 + ((h >> 5) % 30)}%`;

  el.append(ring, fmt, title);
  return el;
}
