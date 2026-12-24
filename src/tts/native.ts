import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { NEURAL_MODEL, type Engine, type EngineEvent, type LoadOptions, type NeuralStatus, type NowPlaying, type VoiceInfo } from './engine';

interface NativeVoice {
  name: string;
  lang: string;
  quality: number; // android.speech.tts.Voice.QUALITY_* (100–500)
  network: boolean;
  installed: boolean;
}

interface ReaderPlugin {
  getVoices(): Promise<{ voices: NativeVoice[] }>;
  load(o: {
    bookId: string; title: string; chunks: string[]; index: number; rate: number; voice: string | null;
    audioFiles?: string[]; chunkFile?: number[]; chunkStart?: number[];
  }): Promise<void>;
  writeAudio(o: { path: string; data: string; append: boolean }): Promise<void>;
  deleteAudio(o: { bookId: string }): Promise<void>;
  play(): Promise<void>;
  pause(): Promise<void>;
  seek(o: { index: number }): Promise<void>;
  setRate(o: { rate: number }): Promise<void>;
  setVoice(o: { voice: string | null }): Promise<void>;
  setSleepTimer(o: { minutes: number; smooth?: boolean }): Promise<void>;
  setAmbient(o: { kind: string; volume: number }): Promise<void>;
  setStopAt(o: { index: number }): Promise<void>;
  getState(): Promise<{ bookId: string | null; index: number; playing: boolean }>;
  openTtsSettings(): Promise<void>;
  setNowPlaying(o: NowPlaying): Promise<void>;
  getNeuralStatus(o?: { model: string }): Promise<{ installed: boolean; downloading: boolean; sizeBytes: number }>;
  downloadVoice(o: { model: string }): Promise<void>;
  cancelDownload(): Promise<void>;
  deleteVoice(o: { model: string }): Promise<void>;
  preview(o: { voice: string | null; text: string }): Promise<void>;
  setNeuralQuality(o: { steps: number }): Promise<void>;
  addListener(event: 'buffering', cb: (d: { buffering: boolean }) => void): Promise<PluginListenerHandle>;
  addListener(event: 'download', cb: (d: { done: number; total: number }) => void): Promise<PluginListenerHandle>;
  checkPermissions(): Promise<{ notifications: string }>;
  requestPermissions(): Promise<{ notifications: string }>;
  releaseIncoming(): Promise<void>;
  shareFile(o: { name: string; data: string; mime: string }): Promise<void>;
  savedPosition(o: { bookId: string }): Promise<{ index: number }>;
  setColab(o: { url: string; key: string; voz: string }): Promise<void>;
  setServer(o: { url: string; key: string }): Promise<void>;
  http(o: HttpOpts): Promise<{ status: number; data: string }>;
  downloadFile(o: { url: string; headers?: Record<string, string>; name: string }): Promise<{ path: string; size: number }>;
  deleteDownload(o: { path: string }): Promise<void>;
  addListener(event: 'fileDownload', cb: (d: { name: string; done: number; total: number }) => void): Promise<PluginListenerHandle>;
  prefetchColab(o: { from: number; to: number }): Promise<{ total: number; pending: number }>;
  cancelColabPrefetch(): Promise<void>;
  colabCacheInfo(o: { from: number; to: number }): Promise<{ bytes: number; have: number; total: number }>;
  clearColabCache(): Promise<void>;
  addListener(event: 'colabPrefetch', cb: (d: { done: number; total: number; finished?: boolean; failed?: number; cancelled?: boolean }) => void): Promise<PluginListenerHandle>;
  forgetPosition(o: { bookId: string; index: number }): Promise<void>;
  fetchUrl(o: { url: string }): Promise<{ html: string; url: string; type: string }>;
  ocr(o: { image: string }): Promise<{ lines: { text: string; top: number; height: number }[]; width: number }>;
  copyIncomingAudio(o: { src: string; path: string; start: number; length: number }): Promise<void>;
  addListener(event: 'incomingFile', cb: (d: IncomingFile) => void): Promise<PluginListenerHandle>;
  addListener(event: 'progress', cb: (d: { bookId: string; index: number }) => void): Promise<PluginListenerHandle>;
  addListener(event: 'state', cb: (d: { playing: boolean; reason?: string; message?: string }) => void): Promise<PluginListenerHandle>;
}

/** Archivo que llegó de otra app con «Abrir con Audiolibro» (copiado por el plugin a la caché). */
export interface IncomingFile { path?: string; name?: string; type?: string | null; error?: string; text?: string; images?: string[] }

const Reader = registerPlugin<ReaderPlugin>('Reader');

export interface HttpOpts { url: string; method?: string; headers?: Record<string, string>; body?: string; bodyBase64?: string; responseBase64?: boolean; timeout?: number }
/** Red desde Android (el navegador de la app no deja hablar con http:// del servidor de la casa). */
export const nativeNet = {
  http: (o: HttpOpts) => Reader.http(o),
  download: (o: { url: string; headers?: Record<string, string>; name: string }) => Reader.downloadFile(o),
  remove: (path: string) => Reader.deleteDownload({ path }),
  onDownload: (cb: (d: { name: string; done: number; total: number }) => void) => Reader.addListener('fileDownload', cb),
};

/**
 * Avisa cada vez que llega un archivo por «Abrir con» / «Compartir», también el que abrió la app.
 * `release` borra la copia temporal cuando ya se importó.
 */
export const incomingFiles = {
  listen: (cb: (d: IncomingFile) => void) => Reader.addListener('incomingFile', cb),
  release: () => Reader.releaseIncoming(),
};

/** Menú «Compartir» de Android con un archivo. */
export const fetchPage = (url: string) => Reader.fetchUrl({ url });
export const ocrImage = (image: string) => Reader.ocr({ image });
export const shareFile = (name: string, data: string, mime: string) => Reader.shareFile({ name, data, mime });

/** Archivos de audio de los audiolibros grabados, guardados por el plugin en files/audiobooks. */
export const nativeAudio = {
  write: (path: string, data: string, append: boolean) => Reader.writeAudio({ path, data, append }),
  remove: (bookId: string) => Reader.deleteAudio({ bookId }),
  copy: (src: string, path: string, start: number, length: number) => Reader.copyIncomingAudio({ src, path, start, length }),
};

/** Motor nativo: un servicio de Android que sigue leyendo con la pantalla apagada. */
export class NativeEngine implements Engine {
  readonly kind = 'native' as const;
  private listeners: ((e: EngineEvent) => void)[] = [];
  private askedPermission = false;

  async init() {
    await Reader.addListener('progress', d => this.emit({ type: 'progress', index: d.index }));
    await Reader.addListener('buffering', d => this.emit({ type: 'buffering', buffering: d.buffering }));
    await Reader.addListener('download', d => this.emit({ type: 'download', done: d.done, total: d.total }));
    await Reader.addListener('colabPrefetch', d => this.emit({ type: 'prefetch', ...d }));
    await Reader.addListener('state', d =>
      this.emit({ type: 'state', playing: d.playing, reason: d.reason as never, message: d.message }),
    );
  }

  on(l: (e: EngineEvent) => void) { this.listeners.push(l); }
  private emit(e: EngineEvent) { this.listeners.forEach(l => l(e)); }

  async voices(): Promise<VoiceInfo[]> {
    const { voices } = await Reader.getVoices();
    return voices.map(v => ({
      id: v.name,
      name: prettyName(v),
      lang: v.lang,
      // QUALITY_VERY_HIGH = 500 … QUALITY_VERY_LOW = 100
      quality: Math.round(v.quality / 5) - (v.installed ? 0 : 30),
      network: v.network,
      installed: v.installed,
    }));
  }

  load(o: LoadOptions) {
    return Reader.load({
      bookId: o.bookId, title: o.title, chunks: o.chunks, index: o.index, rate: o.rate, voice: o.voiceId,
      audioFiles: o.audio?.sources, chunkFile: o.audio?.chunkFile, chunkStart: o.audio?.chunkStart,
    });
  }

  async play() {
    if (!this.askedPermission) {
      // Android 13+: sin este permiso no se ven los controles en la notificación.
      this.askedPermission = true;
      try {
        const p = await Reader.checkPermissions();
        if (p.notifications !== 'granted') await Reader.requestPermissions();
      } catch { /* no es obligatorio para leer */ }
    }
    return Reader.play();
  }
  pause() { return Reader.pause(); }
  seek(index: number) { return Reader.seek({ index }); }
  setRate(rate: number) { return Reader.setRate({ rate }); }
  setVoice(voice: string | null) { return Reader.setVoice({ voice }); }
  setSleepTimer(minutes: number, smooth = true) { return Reader.setSleepTimer({ minutes, smooth }); }
  setAmbient(kind: string, volume: number) { return Reader.setAmbient({ kind, volume }); }
  setStopAt(index: number) { return Reader.setStopAt({ index }); }
  state() { return Reader.getState(); }
  openVoiceSettings() { return Reader.openTtsSettings(); }
  setColab(url: string, key: string, voz: string) { return Reader.setColab({ url, key, voz }); }
  setServer(url: string, key: string) { return Reader.setServer({ url, key }); }
  prefetchColab(from: number, to: number) { return Reader.prefetchColab({ from, to }); }
  cancelColabPrefetch() { return Reader.cancelColabPrefetch(); }
  colabCacheInfo(from: number, to: number) { return Reader.colabCacheInfo({ from, to }); }
  clearColabCache() { return Reader.clearColabCache(); }
  async savedPosition(bookId: string) { return (await Reader.savedPosition({ bookId }).catch(() => ({ index: -1 }))).index; }
  forgetPosition(bookId: string, index: number) { return Reader.forgetPosition({ bookId, index }).catch(() => undefined); }
  async neuralStatus(model = NEURAL_MODEL): Promise<NeuralStatus> {
    const s = await Reader.getNeuralStatus({ model });
    return { available: true, ...s };
  }
  downloadNeural(model = NEURAL_MODEL) { return Reader.downloadVoice({ model }); }
  cancelDownload() { return Reader.cancelDownload(); }
  setNowPlaying(o: NowPlaying) { return Reader.setNowPlaying(o).catch(() => undefined); }
  deleteNeural(model = NEURAL_MODEL) { return Reader.deleteVoice({ model }); }
  preview(voice: string | null, text: string) { return Reader.preview({ voice, text }); }
  setQuality(steps: number) { return Reader.setNeuralQuality({ steps }); }
}

const REGION: Record<string, string> = {
  ES: 'España', MX: 'México', US: 'EE. UU.', CO: 'Colombia', AR: 'Argentina', CL: 'Chile', PE: 'Perú', VE: 'Venezuela',
};

/** "es-us-x-esd-network" → "Español EE. UU. · esd · en línea" */
function prettyName(v: NativeVoice): string {
  const [, region] = v.lang.split('-');
  const tag = v.name.match(/-x-([a-z]+)/i)?.[1] ?? '';
  const parts = [`Español ${REGION[region?.toUpperCase()] ?? region ?? ''}`.trim()];
  if (tag) parts.push(tag.toUpperCase());
  if (v.network) parts.push('en línea');
  if (!v.installed) parts.push('no descargada');
  return v.lang.toLowerCase().startsWith('es') ? parts.join(' · ') : v.name;
}
