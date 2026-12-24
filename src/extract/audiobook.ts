import type { Section } from '../types';

/**
 * Lee un paquete `.audiolibro.zip` hecho por el cuaderno de Colab.
 * El zip viene sin compresión, así que cada MP3 se toma como un pedazo del archivo
 * (Blob.slice) sin cargar cientos de MB en memoria.
 */

export interface AudiobookManifest {
  format: 'audiolibro';
  version: number;
  title: string;
  author?: string;
  voice?: string;
  files: { name: string; duration: number }[];
  sections: Section[];
  chunks: { text: string; file: number; start: number; end: number }[];
}

interface Entry { name: string; method: number; compSize: number; size: number; local: number }

const u16 = (v: DataView, o: number) => v.getUint16(o, true);
const u32 = (v: DataView, o: number) => v.getUint32(o, true);

async function bytes(file: Blob, start: number, end: number): Promise<DataView> {
  return new DataView(await file.slice(start, end).arrayBuffer());
}

async function readEntries(file: Blob): Promise<Map<string, Entry>> {
  const tailStart = Math.max(0, file.size - 65_557);
  const tail = await bytes(file, tailStart, file.size);
  let eocd = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) {
    if (u32(tail, i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('El archivo no es un .zip válido.');
  let count = u16(tail, eocd + 10);
  let cdSize = u32(tail, eocd + 12);
  let cdOffset = u32(tail, eocd + 16);
  if (cdOffset === 0xffffffff || count === 0xffff) {
    // ZIP64 (paquetes de más de 4 GB).
    const loc = eocd - 20;
    if (loc < 0 || u32(tail, loc) !== 0x07064b50) throw new Error('Zip64 sin localizador.');
    const z64 = Number(tail.getBigUint64(loc + 8, true));
    const rec = await bytes(file, z64, z64 + 56);
    count = Number(rec.getBigUint64(32, true));
    cdSize = Number(rec.getBigUint64(40, true));
    cdOffset = Number(rec.getBigUint64(48, true));
  }
  const cd = await bytes(file, cdOffset, cdOffset + cdSize);
  const dec = new TextDecoder();
  const out = new Map<string, Entry>();
  let p = 0;
  for (let n = 0; n < count && p + 46 <= cd.byteLength; n++) {
    if (u32(cd, p) !== 0x02014b50) break;
    const method = u16(cd, p + 10);
    let compSize = u32(cd, p + 20);
    let size = u32(cd, p + 24);
    const nameLen = u16(cd, p + 28);
    const extraLen = u16(cd, p + 30);
    const commentLen = u16(cd, p + 32);
    let local = u32(cd, p + 42);
    const name = dec.decode(new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nameLen));
    // Campos zip64 en el extra, en orden: tamaño, comprimido, offset.
    let e = p + 46 + nameLen;
    const eEnd = e + extraLen;
    while (e + 4 <= eEnd) {
      const id = u16(cd, e), len = u16(cd, e + 2);
      if (id === 0x0001) {
        let q = e + 4;
        if (size === 0xffffffff) { size = Number(cd.getBigUint64(q, true)); q += 8; }
        if (compSize === 0xffffffff) { compSize = Number(cd.getBigUint64(q, true)); q += 8; }
        if (local === 0xffffffff) { local = Number(cd.getBigUint64(q, true)); }
      }
      e += 4 + len;
    }
    out.set(name, { name, method, compSize, size, local });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

async function dataStart(file: Blob, e: Entry): Promise<number> {
  const head = await bytes(file, e.local, e.local + 30);
  if (u32(head, 0) !== 0x04034b50) throw new Error(`Zip dañado en ${e.name}`);
  return e.local + 30 + u16(head, 26) + u16(head, 28);
}

async function entryBlob(file: Blob, e: Entry): Promise<Blob> {
  const start = await dataStart(file, e);
  const raw = file.slice(start, start + e.compSize);
  if (e.method === 0) return raw;
  if (e.method === 8) {
    const stream = raw.stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Response(stream).blob();
  }
  throw new Error(`Compresión no soportada en ${e.name}`);
}

export interface OpenedAudiobook {
  manifest: AudiobookManifest;
  /** El MP3 número i del paquete. */
  file(i: number): Promise<Blob>;
  /** Dónde está el MP3 i dentro del .zip, si viene sin compresión (para copiarlo directo). */
  range(i: number): Promise<{ start: number; length: number } | null>;
}

export async function openAudiobook(file: Blob): Promise<OpenedAudiobook> {
  const entries = await readEntries(file);
  const m = entries.get('manifest.json');
  if (!m) throw new Error('Este .zip no es un audiolibro (no tiene manifest.json).');
  const manifest = JSON.parse(await (await entryBlob(file, m)).text()) as AudiobookManifest;
  if (manifest.format !== 'audiolibro') throw new Error('Este .zip no es un audiolibro de la app.');
  if (manifest.version > 1) throw new Error('El audiolibro es de una versión más nueva: actualiza la app.');
  if (!manifest.chunks?.length || !manifest.files?.length) throw new Error('El audiolibro está vacío.');
  for (const f of manifest.files) {
    if (!entries.has(f.name)) throw new Error(`Falta ${f.name} dentro del paquete.`);
  }
  return {
    manifest,
    file: i => entryBlob(file, entries.get(manifest.files[i].name)!),
    range: async i => {
      const e = entries.get(manifest.files[i].name)!;
      return e.method === 0 ? { start: await dataStart(file, e), length: e.size } : null;
    },
  };
}

export function isAudiobookFile(file: File): boolean {
  return /\.zip$/i.test(file.name) || file.type === 'application/zip' || file.type === 'application/x-zip-compressed';
}
