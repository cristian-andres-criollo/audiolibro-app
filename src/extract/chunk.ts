/**
 * Convierte párrafos en fragmentos cortos (una o pocas oraciones) que se
 * leen de corrido. Los fragmentos nunca cruzan el límite de un párrafo, para
 * que la voz haga la pausa natural entre párrafos y títulos.
 */
export const CHUNK_TARGET = 260;
const CHUNK_HARD_MAX = 420;

// Fin de oración: . ! ? … seguido de espacio y algo que inicia oración.
const SENTENCE_SPLIT = /(?<=[.!?…]["»”’)]?)\s+(?=["«“¿¡(\[]?[\p{Lu}\d])/u;

// Abreviaturas comunes en español que no cierran oración.
const ABBREV = /\b(Sr|Sra|Srta|Dr|Dra|Ud|Uds|Vd|Lic|Ing|Prof|Arq|etc|pág|págs|cap|núm|No|art|aprox|Av|vol|ed|fig|EE\.UU|p\.ej|vs|St|Mr|Mrs)\.$/i;

export function splitSentences(paragraph: string): string[] {
  const raw = paragraph.split(SENTENCE_SPLIT);
  const out: string[] = [];
  for (const piece of raw) {
    const s = piece.trim();
    if (!s) continue;
    if (out.length && ABBREV.test(out[out.length - 1])) {
      out[out.length - 1] += ' ' + s;
    } else {
      out.push(s);
    }
  }
  return out;
}

/** Parte una oración demasiado larga por comas/punto y coma, y si no, por palabras. */
function splitLong(sentence: string): string[] {
  if (sentence.length <= CHUNK_HARD_MAX) return [sentence];
  const parts = sentence.split(/(?<=[,;:])\s+/);
  const out: string[] = [];
  let buf = '';
  const push = () => { if (buf.trim()) out.push(buf.trim()); buf = ''; };
  for (const p of parts) {
    if (p.length > CHUNK_HARD_MAX) {
      push();
      for (const w of p.split(/\s+/)) {
        if ((buf + ' ' + w).length > CHUNK_TARGET) push();
        buf = buf ? buf + ' ' + w : w;
      }
      push();
      continue;
    }
    if (buf && (buf + ' ' + p).length > CHUNK_TARGET) push();
    buf = buf ? buf + ' ' + p : p;
  }
  push();
  return out;
}

export function chunkParagraph(paragraph: string): string[] {
  const chunks: string[] = [];
  let buf = '';
  for (const sentence of splitSentences(paragraph)) {
    for (const piece of splitLong(sentence)) {
      if (buf && (buf + ' ' + piece).length > CHUNK_TARGET) {
        chunks.push(buf);
        buf = piece;
      } else {
        buf = buf ? buf + ' ' + piece : piece;
      }
    }
  }
  if (buf) chunks.push(buf);
  return chunks;
}

/** Normaliza espacios y caracteres raros, sin cambiar lo que se ve. */
export function tidy(text: string): string {
  return text
    .replace(/­/g, '')            // guion suave
    .replace(/[​-‍﻿]/g, '') // caracteres invisibles
    .replace(/ﬁ/g, 'fi').replace(/ﬂ/g, 'fl') // ligaduras
    .replace(/[ \t ]+/g, ' ')
    .replace(/\s+([,.;:!?»”])/g, '$1')
    .replace(/([«“¿¡])\s+/g, '$1')
    .trim();
}

/** Texto que se le pasa a la voz (lo que se ve no cambia). */
export function toSpeech(text: string): string {
  return text
    .replace(/https?:\/\/\S+/g, ' enlace ')
    .replace(/www\.\S+/g, ' enlace ')
    .replace(/(\d)\s?%/g, '$1 por ciento')
    .replace(/&/g, ' y ')
    .replace(/@/g, ' arroba ')
    .replace(/[*_#|\\[\]{}<>~^]/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}
