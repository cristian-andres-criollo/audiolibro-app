import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import type { ExtractResult, ProgressFn, Section } from '../types';
import { chunkParagraph, tidy } from './chunk';
import { canvasToThumb } from './thumb';
import type { OcrFn } from './index';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

export interface Line {
  text: string;
  y: number;
  fontSize: number;
}

interface Paragraph {
  text: string;
  heading: boolean;
}

interface TextItemLike {
  str: string;
  transform: number[];
  width: number;
  hasEOL: boolean;
}

/** Reconstruye las líneas de una página a partir de los ítems de PDF.js. */
function buildLines(items: TextItemLike[]): Line[] {
  const lines: Line[] = [];
  let text = '';
  let y = 0;
  let fs = 0;
  let prevEndX: number | null = null;
  let prevY: number | null = null;

  const flush = () => {
    const t = tidy(text);
    if (t) lines.push({ text: t, y, fontSize: fs });
    text = '';
    fs = 0;
    prevEndX = null;
  };

  for (const it of items) {
    if (typeof it.str !== 'string') continue;
    const x = it.transform[4];
    const iy = it.transform[5];
    const size = Math.hypot(it.transform[2], it.transform[3]) || 10;

    // Salto de línea por posición vertical (algunos PDF no marcan hasEOL).
    if (prevY !== null && Math.abs(iy - prevY) > size * 0.6 && text) flush();

    if (it.str) {
      if (!text) y = iy;
      if (prevEndX !== null && text && !/\s$/.test(text) && !/^\s/.test(it.str)) {
        const gap = x - prevEndX;
        // Hueco visible entre palabras, o salto hacia atrás (otra columna).
        if (gap > size * 0.15 || gap < -size) text += ' ';
      }
      text += it.str;
      fs = Math.max(fs, size);
      prevEndX = x + (it.width || 0);
      prevY = iy;
    }
    if (it.hasEOL) flush();
  }
  flush();
  return lines;
}

const keyOf = (s: string) => s.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
const PAGE_NUMBER = /^[\s\-–—·•|]*((p(á|a)g(ina)?\.?|page)\s*)?\d{1,4}(\s*(de|of|\/)\s*\d{1,4})?[\s\-–—·•|]*$/i;

/**
 * Quita encabezados y pies de página: líneas al inicio o final de la página
 * que se repiten en muchas páginas (ignorando los números), y números de página.
 */
function stripHeadersFooters(pages: Line[][]): Line[][] {
  const EDGE = 2;
  const counts = new Map<string, number>();
  for (const lines of pages) {
    const seen = new Set<string>();
    const edge = [...lines.slice(0, EDGE), ...lines.slice(-EDGE)];
    for (const l of edge) {
      const k = keyOf(l.text);
      if (k.length < 2 || seen.has(k)) continue;
      seen.add(k);
      counts.set(k, (counts.get(k) || 0) + 1);
    }
  }
  const threshold = Math.max(3, Math.ceil(pages.length * 0.3));
  return pages.map(lines =>
    lines.filter((l, i) => {
      const atEdge = i < EDGE || i >= lines.length - EDGE;
      if (!atEdge) return true;
      if (PAGE_NUMBER.test(l.text)) return false;
      return (counts.get(keyOf(l.text)) || 0) < threshold;
    }),
  );
}

function median(values: number[]): number {
  if (!values.length) return 10;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

const ENDS_SENTENCE = /[.!?…:»”")\]]$/;
const HEADING_WORDS = /^(cap[ií]tulo|chapter|parte|libro|pr[oó]logo|ep[ií]logo|introducci[oó]n|prefacio|ap[eé]ndice|conclusi[oó]n|anexo)\b/i;

/** Une las líneas de una página en párrafos y detecta títulos. */
function linesToParagraphs(lines: Line[], bodySize: number, bodyLen: number): Paragraph[] {
  const paras: Paragraph[] = [];
  let cur = '';
  let prev: Line | null = null;

  const flush = () => {
    const t = tidy(cur);
    if (t) paras.push({ text: t, heading: false });
    cur = '';
  };

  for (const line of lines) {
    const big = line.fontSize > bodySize * 1.2;
    const named = HEADING_WORDS.test(line.text) && line.text.length < 80;
    if ((big || named) && line.text.length < 120) {
      flush();
      const last = paras[paras.length - 1];
      // Títulos partidos en varias líneas con la misma letra grande.
      if (last?.heading && prev && Math.abs(prev.fontSize - line.fontSize) < 0.5 && big) {
        last.text = tidy(last.text + ' ' + line.text);
      } else {
        paras.push({ text: line.text, heading: true });
      }
      prev = line;
      continue;
    }

    if (cur) {
      // Fin de párrafo: la línea anterior era corta y cerraba una oración.
      const prevShort = prev && prev.text.length < bodyLen * 0.7;
      if (prevShort && ENDS_SENTENCE.test(cur)) {
        flush();
      } else if (/[\p{L}]-$/u.test(cur) && /^\p{Ll}/u.test(line.text)) {
        // Palabra partida con guion al final de la línea.
        cur = cur.slice(0, -1) + line.text;
        prev = line;
        continue;
      } else {
        cur += ' ';
      }
    }
    cur += line.text;
    prev = line;
  }
  flush();
  return paras;
}

async function resolveOutline(
  doc: pdfjs.PDFDocumentProxy,
  pageStarts: number[],
): Promise<Section[]> {
  let outline: Awaited<ReturnType<pdfjs.PDFDocumentProxy['getOutline']>> | null = null;
  try {
    outline = await doc.getOutline();
  } catch {
    return [];
  }
  if (!outline?.length) return [];

  const sections: Section[] = [];
  const walk = async (nodes: typeof outline, level: number) => {
    for (const node of nodes ?? []) {
      try {
        let dest = node.dest as unknown;
        if (typeof dest === 'string') dest = await doc.getDestination(dest);
        if (Array.isArray(dest) && dest[0] != null) {
          const ref = dest[0];
          const pageIndex =
            typeof ref === 'number' ? ref : await doc.getPageIndex(ref as Parameters<typeof doc.getPageIndex>[0]);
          const chunk = pageStarts[pageIndex];
          if (chunk !== undefined && node.title?.trim()) {
            sections.push({ title: tidy(node.title), chunk, level });
          }
        }
      } catch {
        /* destino roto: se ignora */
      }
      if (level < 1 && node.items?.length) await walk(node.items, level + 1);
    }
  };
  await walk(outline, 0);
  return sections.sort((a, b) => a.chunk - b.chunk);
}

export async function extractPdf(data: ArrayBuffer, onProgress: ProgressFn, ocr: OcrFn | null = null): Promise<ExtractResult> {
  const task = pdfjs.getDocument({ data: new Uint8Array(data) });
  const doc = await task.promise;
  const pageCount = doc.numPages;
  const pages: Line[][] = [];
  let ocrPages = 0;
  let ocrFailed = false;

  for (let i = 1; i <= pageCount; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    let lines = buildLines(content.items as unknown as TextItemLike[]);
    const chars = lines.reduce((n, l) => n + l.text.length, 0);
    // Página escaneada (una foto sin texto): se lee con OCR si la app lo tiene.
    if (chars < 25 && ocr && !ocrFailed) {
      onProgress(i, pageCount, `Reconociendo texto de la página ${i} de ${pageCount} (escaneada)`);
      try {
        const found = await ocrPage(page, ocr);
        if (found.length) { lines = found; ocrPages++; }
      } catch (err) {
        console.warn('OCR', err);
        ocrFailed = true;
      }
    } else {
      onProgress(i, pageCount, `Leyendo página ${i} de ${pageCount}`);
    }
    pages.push(lines);
    page.cleanup();
    if (i % 5 === 0) await new Promise(r => setTimeout(r, 0));
  }

  const { chunks, pageStarts, headingSections } = assemblePages(pages, pageCount);

  let sections = await resolveOutline(doc, pageStarts);
  if (!sections.length) sections = dedupeSections(headingSections);

  const cover = await renderCover(doc).catch(() => '');
  const meta = await doc.getMetadata().catch(() => null);
  const info = meta?.info as { Title?: string } | undefined;
  await task.destroy();

  const warnings: string[] = [];
  const chars = chunks.reduce((n, c) => n + c.length, 0);
  if (ocrPages) {
    warnings.push(`${ocrPages === pageCount ? 'Este PDF es escaneado' : `${ocrPages} páginas eran escaneadas`}: el texto se reconoció con OCR y puede tener algún error.`);
  } else if (chars < pageCount * 40) {
    warnings.push(
      'Este PDF casi no tiene texto seleccionable: probablemente es escaneado (fotos de páginas). ' +
        (ocr ? 'No se pudo reconocer su texto.' : 'Ábrelo en la app de Android, que reconoce el texto de páginas escaneadas (OCR).'),
    );
  }

  return {
    title: usefulTitle(info?.Title),
    chunks,
    sections,
    pageStarts,
    pageCount,
    warnings,
    cover,
  };
}

/** Dibuja la página y le pasa la imagen al OCR. Devuelve líneas con el mismo formato que las del PDF. */
async function ocrPage(page: pdfjs.PDFPageProxy, ocr: OcrFn): Promise<Line[]> {
  const base = page.getViewport({ scale: 1 });
  // ~1600 px de ancho: suficiente para letra de libro sin gastar mucha memoria.
  const scale = Math.min(4, 1600 / base.width);
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  const ctx = canvas.getContext('2d');
  if (!ctx) return [];
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvas, canvasContext: ctx, viewport }).promise;
  const jpeg = canvas.toDataURL('image/jpeg', 0.85).split(',')[1];
  const drawnWidth = canvas.width;
  canvas.width = canvas.height = 0;
  const res = await ocr(jpeg);
  const k = base.width / (res.width || drawnWidth);
  const out: Line[] = [];
  for (const l of res.lines) {
    const t = tidy(l.text);
    if (!t) continue;
    // La caja de una línea mide ~1,2 veces el tamaño de letra. y se cuenta desde abajo, como en el PDF.
    out.push({ text: t, y: base.height - l.top * k, fontSize: Math.round((l.height * k / 1.2) * 2) / 2 });
  }
  return out;
}

/**
 * Une las líneas de todas las páginas en frases para leer: quita encabezados y números de página,
 * arma párrafos (también los que siguen en la página siguiente) y detecta títulos.
 * Lo usan el PDF y las fotos de páginas.
 */
export function assemblePages(pages: Line[][], pageCount = pages.length) {
  const cleaned = stripHeadersFooters(pages);
  const allLines = cleaned.flat();
  const bodySize = median(allLines.map(l => l.fontSize));
  const bodyLen = median(allLines.filter(l => Math.abs(l.fontSize - bodySize) < 0.5).map(l => l.text.length));

  const chunks: string[] = [];
  const pageStarts: number[] = [];
  const headingSections: Section[] = [];
  let carry = ''; // párrafo que continúa en la página siguiente

  const pushParagraph = (text: string) => {
    for (const c of chunkParagraph(text)) chunks.push(c);
  };

  cleaned.forEach((lines, pageIdx) => {
    const paras = linesToParagraphs(lines, bodySize, bodyLen);
    let startMarked = false;
    const markStart = () => {
      if (!startMarked) { pageStarts[pageIdx] = chunks.length; startMarked = true; }
    };

    paras.forEach((p, idx) => {
      if (p.heading) {
        if (carry) { pushParagraph(carry); carry = ''; }
        markStart();
        if (HEADING_WORDS.test(p.text) || p.text.length < 80) {
          headingSections.push({ title: p.text, chunk: chunks.length, level: 0 });
        }
        chunks.push(ENDS_SENTENCE.test(p.text) ? p.text : p.text + '.');
        return;
      }
      let text = p.text;
      if (carry) {
        // Si el párrafo anterior no terminó la oración, continúa aquí.
        const joinHyphen = /[\p{L}]-$/u.test(carry) && /^\p{Ll}/u.test(text);
        text = joinHyphen ? carry.slice(0, -1) + text : carry + ' ' + text;
        carry = '';
      } else {
        markStart();
      }
      const isLast = idx === paras.length - 1;
      if (isLast && !ENDS_SENTENCE.test(text)) {
        carry = text; // se completa en la página siguiente
      } else {
        markStart();
        pushParagraph(text);
      }
    });
    if (!startMarked) pageStarts[pageIdx] = chunks.length;
  });
  if (carry) pushParagraph(carry);

  // Páginas vacías apuntan al siguiente contenido disponible.
  for (let i = 0; i < pageCount; i++) {
    if (pageStarts[i] === undefined) pageStarts[i] = chunks.length;
    pageStarts[i] = Math.min(pageStarts[i], Math.max(0, chunks.length - 1));
  }

  return { chunks, pageStarts, headingSections };
}

/** La primera página como portada. */
async function renderCover(doc: pdfjs.PDFDocumentProxy): Promise<string> {
  const page = await doc.getPage(1);
  const base = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: 540 / base.width });
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvas, canvasContext: ctx, viewport }).promise;
  page.cleanup();
  return canvasToThumb(canvas, canvas.width, canvas.height);
}

export function dedupeSections(list: Section[]): Section[] {
  const out: Section[] = [];
  for (const s of list) {
    const last = out[out.length - 1];
    if (last && s.chunk - last.chunk <= 1) continue; // títulos pegados (p. ej. "Capítulo 1" + subtítulo)
    out.push(s);
  }
  // Demasiados "títulos" = no son capítulos de verdad.
  return out.length > 200 ? [] : out;
}

/** Muchos PDF traen títulos basura en los metadatos ("untitled", "Microsoft Word - doc1"). */
function usefulTitle(raw?: string): string {
  const t = (raw || '').trim();
  if (t.length < 3 || /^(untitled|sin t[ií]tulo|documento?\d*|microsoft word|title)\b/i.test(t) || /\.(docx?|pdf|indd|tex)$/i.test(t)) return '';
  return t;
}
