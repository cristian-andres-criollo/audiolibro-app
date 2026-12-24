import type { BookMeta } from '../types';

/** Pares de color (claro, oscuro) para las portadas. */
const PALETTES: [string, string][] = [
  ['#ff8a5c', '#5b2bd6'], ['#f6c065', '#d9452f'], ['#46d1ad', '#17457f'], ['#f5a3b7', '#36277a'],
  ['#c28cff', '#e05595'], ['#1fb5a5', '#192654'], ['#ff9f6b', '#6f1945'], ['#6cb6ff', '#25318f'],
  ['#efb04a', '#3e2652'], ['#9cc0ff', '#43299a'], ['#6fdcc7', '#2a5f93'], ['#ffad9e', '#b12f6f'],
  ['#e6d3a3', '#5a3a22'], ['#b7e07a', '#2d5a3c'],
];

const LABEL: Record<BookMeta['format'], string> = { pdf: 'PDF', epub: 'EPUB', txt: 'TEXTO', audio: 'AUDIO' };

function hash(s: string): number {
  let n = 2166136261;
  for (const ch of s) n = Math.imul(n ^ ch.charCodeAt(0), 16777619) >>> 0;
  return n;
}

type BookLike = Pick<BookMeta, 'id' | 'title' | 'format'> & { cover?: string };

/** Colores de la portada: los usa también el fondo del reproductor. */
export function coverColors(book: BookLike): [string, string] {
  return PALETTES[hash(book.id + book.title) % PALETTES.length];
}

/** Portada generada a partir del título, con cuatro estilos distintos según el libro. */
export function coverEl(book: BookLike, size: 'sm' | 'md' | 'lg' = 'md'): HTMLElement {
  const h = hash(book.id + book.title);
  const [a, b] = coverColors(book);
  const style = (h >> 7) % 4;
  const el = document.createElement('div');
  el.className = `cover cover-${size} cv-${style}`;
  el.style.setProperty('--a', a);
  el.style.setProperty('--b', b);
  el.style.setProperty('--ang', `${120 + (h % 60)}deg`);
  el.style.setProperty('--x', `${20 + (h % 50)}%`);
  el.style.setProperty('--y', `${15 + ((h >> 3) % 40)}%`);
  if (book.cover) {
    el.classList.add('has-img');
    const img = document.createElement('img');
    img.className = 'cv-img';
    img.alt = '';
    img.decoding = 'async';
    img.src = book.cover;
    el.append(img);
    return el;
  }
  if (size === 'sm') return el;

  const add = (cls: string, text = '') => {
    const s = document.createElement('span');
    s.className = cls;
    if (text) s.textContent = text;
    el.append(s);
    return s;
  };
  if (style === 0) {
    const ring = add('cv-ring');
    ring.style.right = `${-24 + (h % 30)}%`;
    ring.style.top = `${-20 + ((h >> 5) % 30)}%`;
    add('cv-ring small').style.left = `${-10 + ((h >> 9) % 20)}%`;
  } else if (style === 2) {
    add('cv-letter', [...book.title.trim()][0]?.toUpperCase() ?? 'A');
  } else if (style === 3) {
    add('cv-sun');
  }
  add('cv-label', LABEL[book.format] ?? '');
  const body = add('cv-body');
  const title = document.createElement('span');
  title.className = 'cv-title';
  title.textContent = book.title;
  const rule = document.createElement('span');
  rule.className = 'cv-rule';
  body.append(title, rule);
  return el;
}
