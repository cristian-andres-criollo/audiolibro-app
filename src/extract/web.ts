import type { ExtractResult, Section } from '../types';
import { chunkParagraph, tidy } from './chunk';

/** Lo que nunca es parte del artículo. */
const JUNK = 'script,style,noscript,template,svg,canvas,iframe,form,button,input,select,nav,header,footer,aside,figure figcaption,[role=navigation],[role=banner],[role=contentinfo],[aria-hidden=true],.ad,.ads,.advert,.share,.social,.related,.comments,#comments,.newsletter,.cookie,.subscribe';
const NOISE = /(comment|share|social|related|footer|header|nav|menu|sidebar|promo|newsletter|cookie|subscribe|banner|advert|breadcrumb|tags?)\b/i;

function textLen(el: Element): number {
  let n = 0;
  el.querySelectorAll('p').forEach(p => { n += (p.textContent || '').trim().length; });
  return n;
}

/** El bloque con más texto en párrafos (al estilo de «modo lectura»). */
function mainBlock(doc: Document): Element {
  const direct = doc.querySelector('article [itemprop=articleBody], [itemprop=articleBody], article, main, [role=main]');
  if (direct && textLen(direct) > 150) return direct;
  let best: Element = doc.body;
  let bestScore = 0;
  doc.querySelectorAll('article, main, div, section, td').forEach(el => {
    const cls = `${el.className} ${el.id}`;
    if (NOISE.test(cls)) return;
    let score = 0;
    for (const child of Array.from(el.children)) {
      if (child.tagName === 'P') score += Math.min(600, (child.textContent || '').trim().length);
    }
    if (score > bestScore) { bestScore = score; best = el; }
  });
  return best;
}

function metaContent(doc: Document, sel: string): string {
  return doc.querySelector(sel)?.getAttribute('content')?.trim() || '';
}

/** Saca el título y el texto de un artículo web para leerlo en voz alta. */
export function extractArticle(html: string, url: string): ExtractResult & { site: string; image: string } {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const title = tidy(metaContent(doc, 'meta[property="og:title"]') || doc.querySelector('h1')?.textContent || doc.title || '');
  let site = metaContent(doc, 'meta[property="og:site_name"]');
  try { site ||= new URL(url).hostname.replace(/^www\./, ''); } catch { /* sin dominio */ }
  let image = metaContent(doc, 'meta[property="og:image"]');
  try { if (image) image = new URL(image, url).href; } catch { image = ''; }

  doc.querySelectorAll(JUNK).forEach(el => el.remove());
  const root = mainBlock(doc);
  const chunks: string[] = [];
  const sections: Section[] = [];
  if (title) chunks.push(/[.!?…:]$/.test(title) ? title : `${title}.`);
  const seen = new Set<string>();
  root.querySelectorAll('h1, h2, h3, h4, p, li, blockquote, pre').forEach(el => {
    // Un <p> dentro de <li> o <blockquote> ya se cuenta en su padre.
    if (el.tagName !== 'BLOCKQUOTE' && el.parentElement?.closest('li, blockquote') && el.tagName === 'P') return;
    if (NOISE.test(`${el.className} ${el.id}`)) return;
    const t = tidy(el.textContent || '');
    if (!t || seen.has(t)) return;
    seen.add(t);
    if (/^H[1-4]$/.test(el.tagName)) {
      if (t === title) return;
      sections.push({ title: t, chunk: chunks.length, level: el.tagName === 'H1' || el.tagName === 'H2' ? 0 : 1 });
      chunks.push(/[.!?…:]$/.test(t) ? t : `${t}.`);
      return;
    }
    // Líneas sueltas cortas sin punto (botones, créditos de fotos) se ignoran.
    if (el.tagName === 'LI' && t.length < 25) return;
    if (t.length < 3) return;
    for (const c of chunkParagraph(t)) chunks.push(c);
  });
  const warnings: string[] = [];
  const chars = chunks.reduce((n, c) => n + c.length, 0);
  if (chars < 400) warnings.push('Encontré muy poco texto en esa página. Puede que pida iniciar sesión o que el contenido se cargue con JavaScript.');
  return { title: title || site, chunks, sections, pageStarts: [], pageCount: 0, warnings, site, image };
}

/** El primer enlace dentro de un texto compartido («Mira esto https://…»). */
export function findUrl(text: string): string | null {
  const m = text.match(/https?:\/\/[^\s<>"']+/i);
  return m ? m[0].replace(/[),.;:!?»”]+$/, '') : null;
}
