import type { BookMeta } from '../types';

/** Serie detectada en el título: «Seirei Gensouki Volumen 10», «Dune, libro 2», «Tomo III». */
export interface SeriesInfo { key: string; name: string; num: number }

const ROMAN: Record<string, number> = { I: 1, V: 5, X: 10, L: 50, C: 100 };
function roman(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const v = ROMAN[s[i]], next = ROMAN[s[i + 1]] ?? 0;
    n += v < next ? -v : v;
  }
  return n;
}

const RX = /^(.*?)[\s,.:;\-–—_(#]*\b(?:vol(?:umen|ume)?|tomo|libro|book|parte|part|cap[ií]tulo)\b\.?\s*(\d{1,4}|[IVXLC]{1,7})\b/i;

export function seriesOf(title: string): SeriesInfo | null {
  const t = title.replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  const m = RX.exec(t);
  if (!m) return null;
  const name = m[1].replace(/[\s,.:;\-–—(#]+$/, '').trim();
  if (name.length < 2) return null;
  const raw = m[2].toUpperCase();
  const num = /^\d+$/.test(raw) ? Number(raw) : roman(raw);
  if (!num) return null;
  const key = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return { key, name, num };
}

export interface Series { key: string; name: string; books: BookMeta[] }

/** Agrupa los libros en series (solo las que tienen 2 o más volúmenes), ordenados por número. */
export function groupSeries(books: BookMeta[]): Series[] {
  const map = new Map<string, Series>();
  for (const b of books) {
    const s = seriesOf(b.title);
    if (!s) continue;
    let g = map.get(s.key);
    if (!g) map.set(s.key, (g = { key: s.key, name: s.name, books: [] }));
    g.books.push(b);
  }
  const num = (b: BookMeta) => seriesOf(b.title)?.num ?? 0;
  return [...map.values()]
    .filter(g => g.books.length >= 2)
    .map(g => ({ ...g, books: g.books.sort((a, b) => num(a) - num(b) || a.addedAt - b.addedAt) }))
    .sort((a, b) => Math.max(...b.books.map(x => x.lastOpenedAt)) - Math.max(...a.books.map(x => x.lastOpenedAt)));
}

/** El volumen que sigue a este en su serie, si ya está en la biblioteca. */
export function nextInSeries(book: BookMeta, books: BookMeta[]): BookMeta | null {
  const s = seriesOf(book.title);
  if (!s) return null;
  const group = groupSeries(books).find(g => g.key === s.key);
  if (!group) return null;
  return group.books.find(b => (seriesOf(b.title)?.num ?? 0) > s.num && !b.finished) ?? null;
}
