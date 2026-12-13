import type { BookFormat, ExtractResult, ProgressFn } from '../types';

export function detectFormat(file: File): BookFormat | null {
  const name = file.name.toLowerCase();
  if (name.endsWith('.pdf') || file.type === 'application/pdf') return 'pdf';
  if (name.endsWith('.epub') || file.type === 'application/epub+zip') return 'epub';
  if (name.endsWith('.txt') || name.endsWith('.md') || file.type.startsWith('text/')) return 'txt';
  return null;
}

/** Extrae el texto. Los lectores se cargan solo cuando hacen falta. */
export async function extractFile(file: File, format: BookFormat, onProgress: ProgressFn): Promise<ExtractResult> {
  const data = await file.arrayBuffer();
  if (format === 'pdf') return (await import('./pdf')).extractPdf(data, onProgress);
  if (format === 'epub') return (await import('./epub')).extractEpub(data, onProgress);
  return (await import('./txt')).extractTxt(data);
}
