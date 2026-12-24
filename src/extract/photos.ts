import type { ExtractResult, ProgressFn } from '../types';
import type { OcrFn } from './index';
import { assemblePages, dedupeSections, type Line } from './pdf';
import { tidy } from './chunk';
import { canvasToThumb } from './thumb';

/** Fotos de las páginas de un libro en papel → texto con OCR, en el orden en que llegan. */
export async function extractPhotos(images: Blob[], ocr: OcrFn, onProgress: ProgressFn): Promise<ExtractResult> {
  const pages: Line[][] = [];
  let cover = '';
  for (let i = 0; i < images.length; i++) {
    onProgress(i, images.length, `Reconociendo el texto de la foto ${i + 1} de ${images.length}`);
    const bmp = await createImageBitmap(images[i]);
    // ~2000 px por el lado largo: suficiente para letra de libro y no satura la memoria.
    const k = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * k);
    canvas.height = Math.round(bmp.height * k);
    const ctx = canvas.getContext('2d');
    if (!ctx) continue;
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    bmp.close();
    if (i === 0) cover = await canvasToThumb(canvas, canvas.width, canvas.height);
    const jpeg = canvas.toDataURL('image/jpeg', 0.88).split(',')[1];
    const H = canvas.height;
    canvas.width = canvas.height = 0;
    const res = await ocr(jpeg);
    const lines: Line[] = [];
    for (const l of res.lines) {
      const t = tidy(l.text);
      if (t) lines.push({ text: t, y: H - l.top, fontSize: Math.round((l.height / 1.2) * 2) / 2 });
    }
    pages.push(lines);
  }
  onProgress(images.length, images.length, 'Armando el libro');
  const { chunks, pageStarts, headingSections } = assemblePages(pages, pages.length);
  const warnings: string[] = [];
  if (!chunks.length) warnings.push('No encontré texto en esas fotos. Tómalas de frente, con buena luz y sin sombras.');
  else warnings.push('El texto se reconoció de fotos: puede tener algún error.');
  return { title: '', chunks, sections: dedupeSections(headingSections), pageStarts, pageCount: pages.length, warnings, cover };
}
