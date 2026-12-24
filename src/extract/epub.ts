import JSZip from 'jszip';
import type { ExtractResult, ProgressFn, Section } from '../types';
import { chunkParagraph, tidy } from './chunk';
import { blobToThumb } from './thumb';

const BLOCK = new Set([
  'p', 'div', 'section', 'article', 'header', 'footer', 'aside', 'blockquote', 'li', 'ul', 'ol',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'table', 'tr', 'td', 'th', 'dd', 'dt', 'figcaption', 'br', 'hr',
]);
const SKIP = new Set(['script', 'style', 'head', 'svg', 'math', 'nav', 'rt', 'rp']);
const HEADING = /^h[1-6]$/;

function resolvePath(base: string, href: string): string {
  const clean = decodeURIComponent(href.split('#')[0]);
  const parts = (base.includes('/') ? base.slice(0, base.lastIndexOf('/') + 1) + clean : clean).split('/');
  const out: string[] = [];
  for (const p of parts) {
    if (p === '..') out.pop();
    else if (p && p !== '.') out.push(p);
  }
  return out.join('/');
}

function parseXml(text: string, type: DOMParserSupportedType = 'application/xml'): Document {
  return new DOMParser().parseFromString(text, type);
}

const byLocal = (root: Document | Element, name: string) =>
  Array.from(root.getElementsByTagName('*')).filter(e => e.localName === name);

interface Para { text: string; heading: boolean }

function docToParagraphs(doc: Document): Para[] {
  const out: Para[] = [];
  let buf = '';
  let heading = false;
  const flush = () => {
    const t = tidy(buf.replace(/\s+/g, ' '));
    if (t) out.push({ text: t, heading });
    buf = '';
    heading = false;
  };
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      buf += node.nodeValue ?? '';
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    const tag = el.localName.toLowerCase();
    if (SKIP.has(tag)) return;
    const block = BLOCK.has(tag);
    if (block) flush();
    if (HEADING.test(tag)) heading = true;
    for (const child of Array.from(el.childNodes)) walk(child);
    if (block) flush();
  };
  const body = doc.body ?? byLocal(doc, 'body')[0] ?? doc.documentElement;
  walk(body);
  flush();
  return out;
}

async function readToc(zip: JSZip, opfPath: string, opf: Document): Promise<Map<string, string>> {
  const toc = new Map<string, string>();
  const items = byLocal(opf, 'item');
  const navItem = items.find(i => (i.getAttribute('properties') || '').split(/\s+/).includes('nav'));
  const ncxItem = items.find(i => i.getAttribute('media-type') === 'application/x-dtbncx+xml');

  if (navItem) {
    const navPath = resolvePath(opfPath, navItem.getAttribute('href') || '');
    const text = await zip.file(navPath)?.async('string');
    if (text) {
      const nav = parseXml(text, 'application/xhtml+xml');
      const tocNav = byLocal(nav, 'nav').find(n => (n.getAttribute('epub:type') || n.getAttribute('type') || '').includes('toc'))
        ?? byLocal(nav, 'nav')[0];
      for (const a of tocNav ? byLocal(tocNav, 'a') : []) {
        const href = a.getAttribute('href');
        const title = tidy(a.textContent || '');
        const file = href ? resolvePath(navPath, href) : '';
        if (file && title && !toc.has(file)) toc.set(file, title);
      }
    }
  }
  if (!toc.size && ncxItem) {
    const ncxPath = resolvePath(opfPath, ncxItem.getAttribute('href') || '');
    const text = await zip.file(ncxPath)?.async('string');
    if (text) {
      const ncx = parseXml(text);
      for (const np of byLocal(ncx, 'navPoint')) {
        const label = tidy(byLocal(np, 'text')[0]?.textContent || '');
        const src = byLocal(np, 'content')[0]?.getAttribute('src');
        const file = src ? resolvePath(ncxPath, src) : '';
        if (file && label && !toc.has(file)) toc.set(file, label);
      }
    }
  }
  return toc;
}

export async function extractEpub(data: ArrayBuffer, onProgress: ProgressFn): Promise<ExtractResult> {
  const zip = await JSZip.loadAsync(data);
  const container = await zip.file('META-INF/container.xml')?.async('string');
  if (!container) throw new Error('El EPUB no tiene META-INF/container.xml');
  const opfPath = byLocal(parseXml(container), 'rootfile')[0]?.getAttribute('full-path');
  if (!opfPath) throw new Error('No se encontró el índice del EPUB (OPF)');
  const opfText = await zip.file(opfPath)?.async('string');
  if (!opfText) throw new Error('No se pudo leer el OPF del EPUB');
  const opf = parseXml(opfText);

  const title = tidy(byLocal(opf, 'title')[0]?.textContent || '');
  const manifest = new Map<string, { href: string; type: string }>();
  for (const item of byLocal(opf, 'item')) {
    manifest.set(item.getAttribute('id') || '', {
      href: resolvePath(opfPath, item.getAttribute('href') || ''),
      type: item.getAttribute('media-type') || '',
    });
  }
  const spine = byLocal(opf, 'itemref')
    .filter(r => r.getAttribute('linear') !== 'no')
    .map(r => manifest.get(r.getAttribute('idref') || ''))
    .filter((m): m is { href: string; type: string } => !!m && /html|xml/.test(m.type));

  const toc = await readToc(zip, opfPath, opf);
  const chunks: string[] = [];
  const sections: Section[] = [];

  for (let i = 0; i < spine.length; i++) {
    const { href, type } = spine[i];
    onProgress(i + 1, spine.length, `Leyendo capítulo ${i + 1} de ${spine.length}`);
    const text = await zip.file(href)?.async('string');
    if (!text) continue;
    let doc = parseXml(text, type.includes('xhtml') ? 'application/xhtml+xml' : 'text/html');
    if (doc.getElementsByTagName('parsererror').length) doc = parseXml(text, 'text/html');

    const paras = docToParagraphs(doc);
    if (!paras.length) continue;
    const start = chunks.length;
    const tocTitle = toc.get(href);
    const firstHeading = paras.find(p => p.heading)?.text;
    const secTitle = tocTitle || firstHeading;
    if (secTitle) sections.push({ title: secTitle.slice(0, 120), chunk: start, level: 0 });

    for (const p of paras) {
      if (p.heading) chunks.push(/[.!?…:]$/.test(p.text) ? p.text : p.text + '.');
      else for (const c of chunkParagraph(p.text)) chunks.push(c);
    }
  }

  const cover = await epubCover(zip, opf, manifest).catch(() => '');
  return { title, chunks, sections, pageStarts: [], pageCount: 0, warnings: [], cover };
}

/** Busca la portada: EPUB 3 (properties="cover-image"), EPUB 2 (<meta name="cover">) o un archivo llamado cover. */
async function epubCover(zip: JSZip, opf: Document, manifest: Map<string, { href: string; type: string }>): Promise<string> {
  const items = byLocal(opf, 'item');
  const isImg = (t: string | null) => !!t && t.startsWith('image/');
  let href = items.find(i => /\bcover-image\b/.test(i.getAttribute('properties') || ''))?.getAttribute('href');
  let entry = href ? [...manifest.values()].find(m => m.href.endsWith(decodeURIComponent(href!))) : undefined;
  if (!entry) {
    const id = byLocal(opf, 'meta').find(m => m.getAttribute('name') === 'cover')?.getAttribute('content');
    const m = id ? manifest.get(id) : undefined;
    if (m && isImg(m.type)) entry = m;
  }
  if (!entry) entry = [...manifest.entries()].find(([id, m]) => isImg(m.type) && /cover|portada/i.test(id + m.href))?.[1];
  if (!entry) return '';
  const blob = await zip.file(entry.href)?.async('blob');
  return blob ? blobToThumb(new Blob([blob], { type: entry.type })) : '';
}
