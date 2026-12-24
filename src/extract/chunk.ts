/**
 * Convierte párrafos en fragmentos cortos (una o pocas oraciones) que se
 * leen de corrido. Los fragmentos nunca cruzan el límite de un párrafo, para
 * que la voz haga la pausa natural entre párrafos y títulos.
 */
export const CHUNK_TARGET = 200;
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

const ABBREVIATIONS: [RegExp, string][] = [
  [/\bDra\./g, 'doctora'], [/\bDr\./g, 'doctor'],
  [/\bSrta\./g, 'señorita'], [/\bSra\./g, 'señora'], [/\bSr\./g, 'señor'],
  [/\bSres\./g, 'señores'], [/\bUds\./g, 'ustedes'], [/\bUd\./g, 'usted'],
  [/\bVd\./g, 'usted'], [/\bLic\./g, 'licenciado'], [/\bIng\./g, 'ingeniero'], [/\bProf\./g, 'profesor'],
  [/\bArq\./g, 'arquitecto'], [/\bAv\./g, 'avenida'], [/\bAvda\./g, 'avenida'], [/\bCra\./g, 'carrera'],
  [/\bCl\./g, 'calle'], [/\bpágs?\./g, 'página'], [/\bpp\./g, 'páginas'], [/\bcap\./gi, 'capítulo'],
  [/\b(?:núm|nro|No)\.(?=\s*\d)/g, 'número'], [/\bn\.º/g, 'número'], [/\baprox\./g, 'aproximadamente'],
  [/\betc\.(?=\s*$)/g, 'etcétera.'], [/\betc\./g, 'etcétera'], [/\bEE\.\s?UU\./g, 'Estados Unidos'], [/\bvs\./g, 'contra'],
  [/\bp\.\s?ej\./g, 'por ejemplo'], [/\bvol\./g, 'volumen'], [/\bed\./g, 'edición'],
  [/\bS\.A\.(?=\s|$)/g, 'ese a'], [/\bkm\b/g, 'kilómetros'], [/\bkg\b/g, 'kilos'],
];

const ROMAN: Record<string, number> = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
function romanToInt(r: string): number {
  let n = 0;
  for (let i = 0; i < r.length; i++) {
    const v = ROMAN[r[i]];
    const next = ROMAN[r[i + 1]] ?? 0;
    n += v < next ? -v : v;
  }
  return n;
}
const ORDINALS = ['', 'primero', 'segundo', 'tercero', 'cuarto', 'quinto', 'sexto', 'séptimo', 'octavo', 'noveno', 'décimo'];
const ROMAN_CONTEXT = /^(siglos?|cap[ií]tulos?|tomos?|partes?|libros?|vol[uú]menes|volumen|actos?|escenas?|lecci[oó]n|tema|unidad|art[ií]culo|fase|nivel)$/i;

/** "siglo XXI" → "siglo 21"; "Felipe II" → "Felipe segundo". */
function expandRoman(text: string): string {
  return text.replace(/(\S+)\s+([IVXLCDM]{1,7})\b(?![.'’]?\w)/g, (m, prev: string, roman: string) => {
    if (!/^M{0,3}(CM|CD|D?C{0,3})(XC|XL|L?X{0,3})(IX|IV|V?I{0,3})$/.test(roman)) return m;
    const n = romanToInt(roman);
    if (!n) return m;
    const word = prev.replace(/[^\p{L}]/gu, '');
    if (ROMAN_CONTEXT.test(word)) return `${prev} ${n}`;
    // Nombre propio + número romano (reyes, papas): ordinal hasta décimo.
    if (/^\p{Lu}\p{Ll}+$/u.test(prev)) return `${prev} ${n <= 10 ? ORDINALS[n] : n}`;
    return m;
  });
}

/** Texto que se le pasa a la voz (lo que se ve no cambia). */
export interface PronRule { from: string; to: string }
let lexicon: [RegExp, string][] = [];

/** Reglas «así se escribe → así se lee» del usuario (nombres raros, siglas…). Palabra completa, sin importar mayúsculas. */
export function setLexicon(rules: PronRule[]) {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  lexicon = rules
    .filter(r => r.from.trim() && r.to.trim())
    .sort((a, b) => b.from.length - a.from.length)
    .map(r => [new RegExp(`(?<![\\p{L}\\p{N}])${esc(r.from.trim())}(?![\\p{L}\\p{N}])`, 'giu'), r.to.trim()]);
}

export function toSpeech(text: string): string {
  let t = text;
  for (const [re, rep] of lexicon) t = t.replace(re, rep);
  for (const [re, rep] of ABBREVIATIONS) t = t.replace(re, rep);
  t = expandRoman(t);
  return t
    .replace(/https?:\/\/\S+/g, ' enlace ')
    .replace(/www\.\S+/g, ' enlace ')
    .replace(/(\d)\s?%/g, '$1 por ciento')
    .replace(/&/g, ' y ')
    .replace(/@/g, ' arroba ')
    .replace(/[*_#|\\[\]{}<>~^]/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}
