import type { BookFormat, ExtractResult, ProgressFn } from '../types';

/** Reconocedor de texto en imágenes (OCR). Lo da la app de Android; en el navegador no hay. */
export type OcrFn = (jpegBase64: string) => Promise<{ lines: { text: string; top: number; height: number }[]; width: number }>;
let ocr: OcrFn | null = null;
export function setOcr(fn: OcrFn | null) { ocr = fn; }
export function getOcr() { return ocr; }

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
  if (format === 'pdf') return (await import('./pdf')).extractPdf(data, onProgress, ocr);
  if (format === 'epub') return (await import('./epub')).extractEpub(data, onProgress);
  return (await import('./txt')).extractTxt(data);
}
