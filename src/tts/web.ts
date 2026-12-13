import type { Engine, EngineEvent, LoadOptions, NeuralStatus, VoiceInfo } from './engine';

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
  }

  private stopSpeech() {
    this.generation++;
    speechSynthesis.cancel();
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
    this.speak(this.index);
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
    if (this.playing) { this.stopSpeech(); this.speak(this.index); }
    else this.emit({ type: 'progress', index: this.index });
  }

  async setRate(rate: number) {
    if (!this.opts) return;
    this.opts.rate = rate;
    if (this.playing) { this.stopSpeech(); this.speak(this.index); }
  }

  async setVoice(voiceId: string | null) {
    if (!this.opts) return;
    this.opts.voiceId = voiceId;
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

  async neuralStatus(): Promise<NeuralStatus> {
    if (this.demo) return { available: true, installed: localStorage.getItem('demo-voces') === '1', downloading: false, sizeBytes: 123 * 1048576 };
    return { available: false, installed: false, downloading: false, sizeBytes: 0 };
  }
  async downloadNeural() {
    if (!this.demo) throw new Error('Las voces neuronales solo están en la app de Android.');
    const total = 123 * 1048576;
    for (let d = 0; d <= total; d += total / 10) {
      this.emit({ type: 'download', done: d, total });
      await new Promise(r => setTimeout(r, 120));
    }
    localStorage.setItem('demo-voces', '1');
  }
  async cancelDownload() {}
  async deleteNeural() { localStorage.removeItem('demo-voces'); }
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
