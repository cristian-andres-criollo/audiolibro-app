import { Capacitor } from '@capacitor/core';
import type { AudioInfo } from '../types';
import { deleteAudioOf, getAudio, putAudio } from './db';

const native = () => Capacitor.isNativePlatform();
const PIECE = 3 * 1024 * 1024; // múltiplo de 3: cada pedazo en base64 sin relleno intermedio

const fileKey = (bookId: string, i: number) => `${bookId}/${String(i + 1).padStart(3, '0')}.mp3`;

function toBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).slice(String(r.result).indexOf(',') + 1));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

/** Guarda el MP3 número i del libro. En Android va a archivos; en la web, a IndexedDB. */
export async function saveAudioFile(bookId: string, i: number, blob: Blob, onBytes: (n: number) => void): Promise<void> {
  const key = fileKey(bookId, i);
  if (!native()) {
    await putAudio(key, blob);
    onBytes(blob.size);
    return;
  }
  const { nativeAudio } = await import('../tts/native');
  let off = 0;
  do {
    const part = blob.slice(off, off + PIECE);
    await nativeAudio.write(key, await toBase64(part), off > 0);
    onBytes(part.size);
    off += PIECE;
  } while (off < blob.size);
}

/** Android: copia el MP3 i directo desde el .zip recibido, sin pasar por la web (mucho más rápido). */
export async function copyAudioFromZip(bookId: string, i: number, zipPath: string, start: number, length: number): Promise<void> {
  const { nativeAudio } = await import('../tts/native');
  await nativeAudio.copy(zipPath, fileKey(bookId, i), start, length);
}

const urls = new Map<string, string>();

/** Lo que el motor necesita para reproducir: rutas (Android) o URLs (web). */
export async function audioSources(bookId: string, info: AudioInfo): Promise<string[]> {
  const keys = info.files.map((_, i) => fileKey(bookId, i));
  if (native()) return keys;
  const out: string[] = [];
  for (const k of keys) {
    let u = urls.get(k);
    if (!u) {
      const blob = await getAudio(k);
      if (!blob) throw new Error('Falta el audio de este libro. Vuelve a importarlo.');
      u = URL.createObjectURL(blob);
      urls.set(k, u);
    }
    out.push(u);
  }
  return out;
}

export async function deleteAudio(bookId: string): Promise<void> {
  for (const [k, u] of urls) {
    if (k.startsWith(`${bookId}/`)) { URL.revokeObjectURL(u); urls.delete(k); }
  }
  if (native()) {
    const { nativeAudio } = await import('../tts/native');
    await nativeAudio.remove(bookId);
  } else {
    await deleteAudioOf(bookId);
  }
}
