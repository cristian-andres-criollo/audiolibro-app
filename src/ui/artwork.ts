import type { BookMeta } from '../types';
import { coverColors } from './cover';

/** Dibuja la portada en un PNG cuadrado para la notificación y la pantalla de bloqueo. */
export async function coverPng(book: Pick<BookMeta, 'id' | 'title' | 'format' | 'cover'>, size = 512): Promise<string> {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  if (!g) return '';
  if (book.cover) {
    // Portada real: se centra sobre un fondo borroso de la misma imagen.
    const img = new Image();
    img.src = book.cover;
    await img.decode();
    g.filter = 'blur(24px) brightness(.7)';
    g.drawImage(img, -40, -40, size + 80, size + 80);
    g.filter = 'none';
    const h = size * 0.92, w = (h * img.width) / img.height;
    g.drawImage(img, (size - w) / 2, (size - h) / 2, w, h);
    return c.toDataURL('image/png').split(',')[1] ?? '';
  }
  const [a, b] = coverColors(book);
  const grad = g.createLinearGradient(0, 0, size, size);
  grad.addColorStop(0, a);
  grad.addColorStop(1, b);
  g.fillStyle = grad;
  g.fillRect(0, 0, size, size);
  // Brillo y círculos decorativos
  const glow = g.createRadialGradient(size * 0.25, size * 0.15, 0, size * 0.25, size * 0.15, size * 0.8);
  glow.addColorStop(0, 'rgba(255,255,255,.28)');
  glow.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = glow;
  g.fillRect(0, 0, size, size);
  g.strokeStyle = 'rgba(255,255,255,.22)';
  g.lineWidth = size * 0.02;
  g.beginPath(); g.arc(size * 0.85, size * 0.18, size * 0.3, 0, Math.PI * 2); g.stroke();
  g.beginPath(); g.arc(size * 0.85, size * 0.18, size * 0.16, 0, Math.PI * 2); g.stroke();
  // Título
  try { await document.fonts.load(`600 ${size * 0.1}px "Literata Variable"`); } catch { /* sin fuente: usa serif */ }
  g.fillStyle = '#fff';
  g.shadowColor = 'rgba(0,0,0,.25)';
  g.shadowBlur = size * 0.02;
  const pad = size * 0.09;
  const maxW = size - pad * 2;
  let fs = size * 0.115;
  let lines: string[] = [];
  for (; fs > size * 0.06; fs *= 0.9) {
    g.font = `600 ${fs}px "Literata Variable", Georgia, serif`;
    lines = wrap(g, book.title.trim() || 'Audiolibro', maxW);
    if (lines.length <= 4) break;
  }
  lines = lines.slice(0, 4);
  const lh = fs * 1.15;
  let y = size - pad - lh * (lines.length - 1) - size * 0.06;
  for (const l of lines) { g.fillText(l, pad, y); y += lh; }
  g.shadowBlur = 0;
  g.fillStyle = 'rgba(255,255,255,.8)';
  g.fillRect(pad, size - pad - size * 0.02, size * 0.14, size * 0.012);
  return c.toDataURL('image/png').split(',')[1] ?? '';
}

function wrap(g: CanvasRenderingContext2D, text: string, maxW: number): string[] {
  const words = text.split(/\s+/);
  const out: string[] = [];
  let cur = '';
  for (const w of words) {
    const t = cur ? `${cur} ${w}` : w;
    if (g.measureText(t).width > maxW && cur) { out.push(cur); cur = w; } else cur = t;
  }
  if (cur) out.push(cur);
  return out;
}
