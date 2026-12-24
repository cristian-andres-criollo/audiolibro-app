import type { Engine, EngineEvent, LoadOptions, NeuralStatus, NowPlaying, VoiceInfo } from './engine';

function score(v: SpeechSynthesisVoice): number {
  const n = v.name.toLowerCase();
  if (n.includes('neural') || n.includes('online') || n.includes('natural')) return 95;
  if (n.includes('google')) return 75;
  if (['mónica', 'monica', 'paulina', 'jorge', 'diego', 'juan', 'luciana'].some(k => n.includes(k))) return 70;
  if (n.includes('microsoft')) return 55;
  return 40;
}

/** Motor del navegador (Web Speech API). Sirve para probar en el PC. */
export class WebEngine implements Engine {
  readonly kind = 'web' as const;
  private listeners: ((e: EngineEvent) => void)[] = [];
  private opts: LoadOptions | null = null;
  private index = 0;
  private playing = false;
  private generation = 0;
  private sleepTimer: ReturnType<typeof setTimeout> | null = null;
  private stopAt = -1;
  /** Audiolibro grabado: un <audio> que salta entre archivos y frases. */
  private audio: HTMLAudioElement | null = null;
  private audioFile = -1;

  async init() {
    if (!('speechSynthesis' in window)) throw new Error('Este navegador no tiene voz (Web Speech API).');
    await this.waitVoices();
  }

  private waitVoices(): Promise<void> {
    if (speechSynthesis.getVoices().length) return Promise.resolve();
    return new Promise(resolve => {
      const done = () => resolve();
      speechSynthesis.addEventListener('voiceschanged', done, { once: true });
      setTimeout(done, 1500);
    });
  }

  async voices(): Promise<VoiceInfo[]> {
    return speechSynthesis.getVoices().map(v => ({
      id: v.name,
      name: v.name,
      lang: v.lang,
      quality: score(v),
      network: !v.localService,
      installed: true,
    }));
  }

  on(l: (e: EngineEvent) => void) { this.listeners.push(l); }
  private emit(e: EngineEvent) { this.listeners.forEach(l => l(e)); }

  async load(opts: LoadOptions) {
    this.stopSpeech();
    this.opts = { ...opts };
    this.index = opts.index;
    this.playing = false;
    this.audioFile = -1;
  }

  private stopSpeech() {
    this.generation++;
    if ('speechSynthesis' in window) speechSynthesis.cancel();
    this.audio?.pause();
  }

  private player(): HTMLAudioElement {
    if (this.audio) return this.audio;
    const a = new Audio();
    a.preload = 'auto';
    a.addEventListener('timeupdate', () => this.onAudioTime());
    a.addEventListener('ended', () => this.onAudioEnded());
    a.addEventListener('error', () => {
      if (!this.playing) return;
      this.playing = false;
      this.emit({ type: 'state', playing: false, reason: 'error', message: 'No se pudo reproducir el audio del libro.' });
    });
    this.audio = a;
    return a;
  }

  private playAudio(i: number) {
    const o = this.opts!;
    const au = o.audio!;
    const a = this.player();
    const f = au.chunkFile[i];
    if (this.audioFile !== f) {
      a.src = au.sources[f];
      this.audioFile = f;
    }
    a.currentTime = au.chunkStart[i];
    a.playbackRate = o.rate;
    a.play().catch(err => {
      if (!this.playing || (err as DOMException).name === 'AbortError') return;
      this.playing = false;
      this.emit({ type: 'state', playing: false, reason: 'error', message: String((err as Error).message ?? err) });
    });
    this.index = i;
    this.emit({ type: 'progress', index: i });
  }

  /** Avanza el resaltado según el segundo que va sonando. */
  private onAudioTime() {
    const au = this.opts?.audio;
    if (!au || !this.playing || !this.audio) return;
    const t = this.audio.currentTime;
    while (this.index + 1 < au.chunkFile.length && au.chunkFile[this.index + 1] === this.audioFile && t >= au.chunkStart[this.index + 1]) {
      if (this.reachedStop(this.index)) return;
      this.index++;
      this.emit({ type: 'progress', index: this.index });
    }
  }

  private onAudioEnded() {
    const au = this.opts?.audio;
    if (!au || !this.playing) return;
    let next = this.index + 1;
    while (next < au.chunkFile.length && au.chunkFile[next] === this.audioFile) next++;
    if (this.reachedStop(next - 1)) return;
    if (next >= au.chunkFile.length) {
      this.playing = false;
      this.emit({ type: 'state', playing: false, reason: 'ended' });
      return;
    }
    this.playAudio(next);
  }

  /** Fin de capítulo: se detiene al terminar el fragmento i si el siguiente es el tope. */
  private reachedStop(i: number): boolean {
    if (this.stopAt < 0 || i + 1 < this.stopAt) return false;
    this.stopAt = -1;
    this.audio?.pause();
    this.playing = false;
    this.index = i + 1;
    this.emit({ type: 'progress', index: this.index });
    this.emit({ type: 'state', playing: false, reason: 'sleep' });
    return true;
  }

  private speak(i: number) {
    const o = this.opts;
    if (!o) return;
    if (i >= o.chunks.length) {
      this.playing = false;
      this.emit({ type: 'state', playing: false, reason: 'ended' });
      return;
    }
    this.index = i;
    this.emit({ type: 'progress', index: i });
    const gen = this.generation;
    const u = new SpeechSynthesisUtterance(o.chunks[i]);
    u.rate = o.rate;
    u.lang = 'es';
    const voice = speechSynthesis.getVoices().find(v => v.name === o.voiceId);
    if (voice) { u.voice = voice; u.lang = voice.lang; }
    u.onend = () => {
      if (gen !== this.generation || !this.playing) return;
      if (this.stopAt >= 0 && i + 1 >= this.stopAt) {
        this.stopAt = -1;
        this.playing = false;
        this.index = i + 1;
        this.emit({ type: 'progress', index: this.index });
        this.emit({ type: 'state', playing: false, reason: 'sleep' });
        return;
      }
      this.speak(i + 1);
    };
    u.onerror = e => {
      if (gen !== this.generation || e.error === 'interrupted' || e.error === 'canceled') return;
      this.playing = false;
      this.emit({ type: 'state', playing: false, reason: 'error', message: e.error });
    };
    speechSynthesis.speak(u);
  }

  async play() {
    if (!this.opts) return;
    this.stopSpeech();
    this.playing = true;
    this.emit({ type: 'state', playing: true, reason: 'user' });
    if (this.opts.audio) this.playAudio(this.index);
    else this.speak(this.index);
  }

  async pause() {
    this.stopSpeech();
    if (this.playing) {
      this.playing = false;
      this.emit({ type: 'state', playing: false, reason: 'user' });
    }
  }

  async seek(index: number) {
    if (!this.opts) return;
    this.index = Math.max(0, Math.min(this.opts.chunks.length - 1, index));
    if (this.playing && this.opts.audio) this.playAudio(this.index);
    else if (this.playing) { this.stopSpeech(); this.speak(this.index); }
    else this.emit({ type: 'progress', index: this.index });
  }

  async setRate(rate: number) {
    if (!this.opts) return;
    this.opts.rate = rate;
    if (this.opts.audio) { if (this.audio) this.audio.playbackRate = rate; return; }
    if (this.playing) { this.stopSpeech(); this.speak(this.index); }
  }

  async setVoice(voiceId: string | null) {
    if (!this.opts) return;
    this.opts.voiceId = voiceId;
    if (this.opts.audio) return;
    if (this.playing) { this.stopSpeech(); this.speak(this.index); }
  }

  async setSleepTimer(minutes: number) {
    if (this.sleepTimer) clearTimeout(this.sleepTimer);
    this.sleepTimer = null;
    if (minutes > 0) {
      this.sleepTimer = setTimeout(() => {
        this.sleepTimer = null;
        if (!this.playing) return;
        this.stopSpeech();
        this.playing = false;
        this.emit({ type: 'state', playing: false, reason: 'sleep' });
      }, minutes * 60_000);
    }
  }

  async setStopAt(index: number) { this.stopAt = index; }

  // Con ?demo-voces en la URL se simulan las voces naturales para probar la interfaz en el PC.
  private demo = !!import.meta.env.VITE_DEMO_VOCES || new URLSearchParams(location.search).has('demo-voces');

  async neuralStatus(model = 'supertonic-3'): Promise<NeuralStatus> {
    const size = (model === 'supertonic-3' ? 123 : 64) * 1048576;
    if (this.demo) return { available: true, installed: localStorage.getItem(`demo-voces:${model}`) === '1', downloading: false, sizeBytes: size };
    return { available: false, installed: false, downloading: false, sizeBytes: 0 };
  }
  async downloadNeural(model = 'supertonic-3') {
    if (!this.demo) throw new Error('Las voces neuronales solo están en la app de Android.');
    const total = (model === 'supertonic-3' ? 123 : 64) * 1048576;
    for (let d = 0; d <= total; d += total / 10) {
      this.emit({ type: 'download', done: d, total });
      await new Promise(r => setTimeout(r, 120));
    }
    localStorage.setItem(`demo-voces:${model}`, '1');
  }
  async cancelDownload() {}
  async setNowPlaying(o: NowPlaying) {
    if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: o.title, artist: 'Audiolibro',
      artwork: o.art ? [{ src: `data:image/png;base64,${o.art}`, sizes: '512x512', type: 'image/png' }] : [],
    });
  }
  async deleteNeural(model = 'supertonic-3') { localStorage.removeItem(`demo-voces:${model}`); }
  async setQuality() {}

  async preview(voiceId: string | null, text: string) {
    this.stopSpeech();
    if (this.playing) { this.playing = false; this.emit({ type: 'state', playing: false, reason: 'user' }); }
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'es';
    const voice = speechSynthesis.getVoices().find(v => v.name === voiceId);
    if (voice) { u.voice = voice; u.lang = voice.lang; }
    u.rate = this.opts?.rate ?? 1;
    speechSynthesis.speak(u);
  }

  async state() {
    return { bookId: this.opts?.bookId ?? null, index: this.index, playing: this.playing };
  }
}
