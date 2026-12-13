import type { ExtractResult, Section } from '../types';
import { chunkParagraph, tidy } from './chunk';

const HEADING = /^(cap[ií]tulo|chapter|parte|libro|pr[oó]logo|ep[ií]logo|introducci[oó]n)\b.{0,80}$/i;

function decode(data: ArrayBuffer): string {
  const utf8 = new TextDecoder('utf-8').decode(data);
  // Muchos caracteres de reemplazo = archivo en Latin-1/Windows-1252.
  const bad = (utf8.match(/�/g) || []).length;
  return bad > 3 ? new TextDecoder('windows-1252').decode(data) : utf8;
}

export function extractTxt(data: ArrayBuffer): ExtractResult {
  const text = decode(data).replace(/\r\n?/g, '\n');
  const hasBlankLines = /\n\s*\n/.test(text);
  const blocks = hasBlankLines ? text.split(/\n\s*\n/) : text.split('\n');
  const chunks: string[] = [];
  const sections: Section[] = [];
  for (const block of blocks) {
    // Dentro de un bloque, une líneas cortadas (y palabras con guion).
    const p = tidy(block.replace(/(\p{L})-\n(\p{Ll})/gu, '$1$2').replace(/\n/g, ' '));
    if (!p) continue;
    if (HEADING.test(p)) {
      sections.push({ title: p, chunk: chunks.length, level: 0 });
      chunks.push(/[.!?…:]$/.test(p) ? p : p + '.');
      continue;
    }
    for (const c of chunkParagraph(p)) chunks.push(c);
  }
  return { title: '', chunks, sections, pageStarts: [], pageCount: 0, warnings: [] };
}
