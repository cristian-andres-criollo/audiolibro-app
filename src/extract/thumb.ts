/** Miniaturas de portada (JPEG en data URL, ~30 KB) para guardar junto al libro. */
const W = 360;

export function canvasToThumb(src: CanvasImageSource, w: number, h: number): string {
  if (!w || !h) return '';
  const c = document.createElement('canvas');
  c.width = W;
  c.height = Math.round((W * h) / w);
  const g = c.getContext('2d');
  if (!g) return '';
  g.fillStyle = '#fff';
  g.fillRect(0, 0, c.width, c.height);
  g.drawImage(src, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.82);
}

export async function blobToThumb(blob: Blob): Promise<string> {
  try {
    const bmp = await createImageBitmap(blob);
    const out = canvasToThumb(bmp, bmp.width, bmp.height);
    bmp.close();
    return out;
  } catch {
    return '';
  }
}
