export type BookFormat = 'pdf' | 'epub' | 'txt' | 'audio';

/** Capítulo o sección navegable dentro del libro. */
export interface Section {
  title: string;
  /** Índice del primer fragmento de la sección. */
  chunk: number;
  /** Nivel de anidación (0 = capítulo principal). */
  level: number;
}

/** Datos ligeros del libro (lo que se lista en la biblioteca). */
export interface BookMeta {
  id: string;
  title: string;
  format: BookFormat;
  fileName: string;
  totalChunks: number;
  totalChars: number;
  pageCount: number;
  addedAt: number;
  lastOpenedAt: number;
  /** Fragmento donde quedó la lectura. */
  position: number;
  finished: boolean;
  /** Audiolibros grabados: duración real en segundos a 1×. */
  duration?: number;
  /** Portada real (JPEG en data URL): la del EPUB o la primera página del PDF. */
  cover?: string;
  /** Marcadores que puso el usuario. */
  bookmarks?: Bookmark[];
}

export interface Bookmark {
  chunk: number;
  /** Cuándo se creó (ms). */
  at: number;
  note?: string;
}

/** Contenido pesado del libro. */
export interface BookContent {
  id: string;
  chunks: string[];
  sections: Section[];
  /** pageStarts[i] = primer fragmento de la página i+1 (solo PDF). */
  pageStarts: number[];
  /** Solo en audiolibros grabados (voz clonada en Colab). */
  audio?: AudioInfo;
}

/** Audio ya grabado: un archivo por capítulo y el segundo donde empieza cada frase. */
export interface AudioInfo {
  voice: string;
  files: { name: string; duration: number }[];
  chunkFile: number[];
  chunkStart: number[];
}

export interface ExtractResult {
  title: string;
  chunks: string[];
  sections: Section[];
  pageStarts: number[];
  pageCount: number;
  warnings: string[];
  /** Portada (JPEG en data URL), si el archivo trae una. */
  cover?: string;
}

export type ProgressFn = (done: number, total: number, label: string) => void;
