export interface VoiceInfo {
  id: string;
  name: string;
  lang: string;
  /** 0–100: cuanto más alto, más natural. */
  quality: number;
  network: boolean;
  installed: boolean;
}

export interface LoadOptions {
  bookId: string;
  title: string;
  /** Texto ya preparado para la voz, un elemento por fragmento. */
  chunks: string[];
  index: number;
  rate: number;
  voiceId: string | null;
  /** Audiolibro grabado: se reproducen estos archivos en vez de generar la voz. */
  audio?: {
    /** Web: URL del archivo. Android: ruta relativa a files/audiobooks. */
    sources: string[];
    chunkFile: number[];
    chunkStart: number[];
  };
}

export interface NeuralStatus {
  available: boolean;
  installed: boolean;
  downloading: boolean;
  sizeBytes: number;
}

/** Voces del modelo Supertonic 3 (orden del archivo voice.bin). */
export const NEURAL_VOICES: { sid: number; name: string; gender: 'F' | 'M' }[] = [
  { sid: 0, name: 'Lucía', gender: 'F' },
  { sid: 1, name: 'Sofía', gender: 'F' },
  { sid: 2, name: 'Valentina', gender: 'F' },
  { sid: 3, name: 'Camila', gender: 'F' },
  { sid: 4, name: 'Isabela', gender: 'F' },
  { sid: 5, name: 'Mateo', gender: 'M' },
  { sid: 6, name: 'Santiago', gender: 'M' },
  { sid: 7, name: 'Andrés', gender: 'M' },
  { sid: 8, name: 'Gabriel', gender: 'M' },
  { sid: 9, name: 'Tomás', gender: 'M' },
];
export const NEURAL_MODEL = 'supertonic-3';

/** Voces Piper con acento mexicano: cada una es un modelo aparte (~64 MB). */
export const LATAM_VOICES: { model: string; name: string; gender: 'F' | 'M'; sizeMb: number }[] = [
  { model: 'piper-es-mx-claude', name: 'Clara', gender: 'F', sizeMb: 64 },
  { model: 'piper-es-mx-ald', name: 'Aldo', gender: 'M', sizeMb: 64 },
];

export const neuralVoiceId = (sid: number, model = NEURAL_MODEL) => `neural:${model}:${sid}`;
export const isNeural = (id: string | null) => !!id && id.startsWith('neural:');
/** Modelo de una voz "neural:<modelo>:<sid>". */
export const voiceModel = (id: string | null) => (isNeural(id) ? id!.split(':')[1] : null);
export function neuralVoiceName(id: string | null): string | null {
  if (!isNeural(id)) return null;
  const model = voiceModel(id);
  const latam = LATAM_VOICES.find(v => v.model === model);
  if (latam) return latam.name;
  if (model === 'piper-propia') return 'Tu voz';
  const sid = Number(id!.split(':').pop());
  return NEURAL_VOICES.find(v => v.sid === sid)?.name ?? null;
}

export type EngineEvent =
  | { type: 'progress'; index: number }
  | { type: 'buffering'; buffering: boolean }
  | { type: 'download'; done: number; total: number }
  | { type: 'prefetch'; done: number; total: number; finished?: boolean; failed?: number; cancelled?: boolean }
  | { type: 'state'; playing: boolean; reason?: 'ended' | 'sleep' | 'focus' | 'noisy' | 'error' | 'user'; message?: string };

/** Motor de lectura: el nativo de Android o el del navegador. */
export interface Engine {
  readonly kind: 'native' | 'web';
  init(): Promise<void>;
  voices(): Promise<VoiceInfo[]>;
  load(opts: LoadOptions): Promise<void>;
  play(): Promise<void>;
  pause(): Promise<void>;
  seek(index: number): Promise<void>;
  setRate(rate: number): Promise<void>;
  setVoice(voiceId: string | null): Promise<void>;
  /** Pausa automática a los N minutos (0 = desactivar). */
  setSleepTimer(minutes: number, smooth?: boolean): Promise<void>;
  /** Sonido de fondo: lluvia, fogata, olas, ruido o '' (ninguno). */
  setAmbient?(kind: string, volume: number): Promise<void>;
  /** Pausa al llegar a este fragmento (fin de capítulo). -1 = desactivar. */
  setStopAt(index: number): Promise<void>;
  /** Estado real (el servicio nativo pudo seguir leyendo con la app cerrada). */
  state(): Promise<{ bookId: string | null; index: number; playing: boolean }>;
  openVoiceSettings?(): Promise<void>;
  /** Colab que genera la voz clonada en vivo (solo en la app de Android). */
  setColab?(url: string, key: string, voz: string): Promise<void>;
  /** Servidor de la casa: de ahí se baja tu voz del celular. */
  setServer?(url: string, key: string): Promise<void>;
  /** Guarda en el celular las frases [from, to) del libro abierto con la voz de Colab. */
  prefetchColab?(from: number, to: number): Promise<{ total: number; pending: number }>;
  cancelColabPrefetch?(): Promise<void>;
  colabCacheInfo?(from: number, to: number): Promise<{ bytes: number; have: number; total: number }>;
  clearColabCache?(): Promise<void>;
  /** Posición guardada por el lector nativo (sigue al widget y Android Auto). -1 si no hay. */
  savedPosition?(bookId: string): Promise<number>;
  /** Fija (index ≥ 0) u olvida (index -1, libro borrado) la posición nativa. */
  forgetPosition?(bookId: string, index: number): Promise<void>;
  /** Voz neuronal sin internet (solo en la app de Android). */
  neuralStatus(model?: string): Promise<NeuralStatus>;
  downloadNeural(model?: string): Promise<void>;
  cancelDownload(): Promise<void>;
  deleteNeural(model?: string): Promise<void>;
  preview(voiceId: string | null, text: string): Promise<void>;
  setQuality(steps: number): Promise<void>;
  on(listener: (e: EngineEvent) => void): void;
  /** Portada (PNG en base64) y capítulos para la notificación y la pantalla de bloqueo. */
  setNowPlaying(info: NowPlaying): Promise<void>;
}

export interface NowPlaying {
  title: string;
  art: string;
  sectionStarts: number[];
  sectionTitles: string[];
}

export function sortVoices(list: VoiceInfo[]): VoiceInfo[] {
  const es = list.filter(v => v.lang.toLowerCase().startsWith('es'));
  const pool = es.length ? es : list;
  // Primero las de acento latino (es-US, es-MX, es-CO…), luego las de España; dentro, por calidad.
  return pool.sort((a, b) => Number(isLatam(b)) - Number(isLatam(a)) || b.quality - a.quality || a.name.localeCompare(b.name));
}

/** Voz en español con acento de Latinoamérica (todo lo que no es es-ES). */
export function isLatam(v: { lang: string }): boolean {
  const [lang, region = ''] = v.lang.toLowerCase().split(/[-_]/);
  return lang === 'es' && region !== '' && region !== 'es';
}
