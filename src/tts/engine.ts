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
}

export type EngineEvent =
  | { type: 'progress'; index: number }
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
  setSleepTimer(minutes: number): Promise<void>;
  /** Pausa al llegar a este fragmento (fin de capítulo). -1 = desactivar. */
  setStopAt(index: number): Promise<void>;
  /** Estado real (el servicio nativo pudo seguir leyendo con la app cerrada). */
  state(): Promise<{ bookId: string | null; index: number; playing: boolean }>;
  openVoiceSettings?(): Promise<void>;
  on(listener: (e: EngineEvent) => void): void;
}

export function sortVoices(list: VoiceInfo[]): VoiceInfo[] {
  const es = list.filter(v => v.lang.toLowerCase().startsWith('es'));
  const pool = es.length ? es : list;
  return pool.sort((a, b) => b.quality - a.quality || a.name.localeCompare(b.name));
}
