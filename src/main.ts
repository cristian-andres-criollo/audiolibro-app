import './styles.css';
import { Capacitor } from '@capacitor/core';
import type { BookContent, BookFormat, BookMeta, ExtractResult, Section } from './types';
import { detectFormat, extractFile, getOcr, setOcr } from './extract';
import { isAudiobookFile, openAudiobook } from './extract/audiobook';
import { setLexicon, toSpeech, type PronRule } from './extract/chunk';
import { audioSources, copyAudioFromZip, deleteAudio, saveAudioFile } from './storage/audio';
import { deleteBook, exportAll, getBook, getContent, getSetting, importAll, listBooks, requestPersistence, saveBook, setSetting, type Backup } from './storage/db';
import { createEngine } from './tts';
import {
  LATAM_VOICES, NEURAL_MODEL, NEURAL_VOICES, isLatam, isNeural, neuralVoiceId, neuralVoiceName, sortVoices, voiceModel,
  type Engine, type NeuralStatus, type VoiceInfo,
} from './tts/engine';
import { coverColors, coverEl } from './ui/cover';
import { $, bar, btn, clock, h, haptic, humanDuration, hydrateIcons, newId, toast } from './ui/dom';
import { iconEl, type IconName } from './ui/icons';
import { coverPng } from './ui/artwork';
import { groupSeries, nextInSeries } from './ui/series';
import { lastWeek, loadStats, streak, tickListening, todaySeconds } from './ui/stats';


/** Caracteres por segundo aproximados de una voz en español a 1×. */
const CHARS_PER_SEC = 13;

// ─────────────────────────── estado ───────────────────────────
type Tab = 'home' | 'library' | 'settings';
type Filter = 'all' | 'progress' | 'new' | 'done' | 'audio' | 'series';
type Sort = 'recent' | 'title' | 'progress' | 'added';
type Theme = 'system' | 'dark' | 'light' | 'sepia';

let engine: Engine;
let rate = 1;
let voiceId: string | null = null;
let quality = 6;
let viewMode: 'text' | 'cover' = 'cover';
let theme: Theme = 'system';
let readerSize = 1.2;
let readerFont: 'serif' | 'sans' = 'serif';
let neural: NeuralStatus = { available: false, installed: false, downloading: false, sizeBytes: 0 };
let dlProgress = 0;
/** Estado de cada voz latina (Piper) y cuál se está descargando. */
let latam: Record<string, NeuralStatus> = {};
let dlModel = NEURAL_MODEL;

// ─────────── servidor de la casa: graba con tu voz y entrega la voz del celular ───────────
const COLAB_VOICE = 'colab:vivo'; // voz de versiones viejas: ya no se ofrece
const OWN_MODEL = 'piper-propia';
interface HomeServer { url: string; key: string; voz: string; ok: boolean }
interface ServerInfo { muestra: boolean; velocidad: number | null; grabando: string; error: string; celular: { bytes: number; hash: string } | null }
interface Job { id: string; titulo: string; estado: 'en_cola' | 'grabando' | 'armando' | 'listo' | 'error'; hecho: number; total: number; velocidad?: number | null; error?: string }
let serverCode = '';
let server: HomeServer | null = null;
let serverInfo: ServerInfo | null = null;
let serverSearching = false;
let jobs: Job[] = [];
const fetchingJob = new Map<string, number>(); // id → % descargado

function randomTopic() {
  const abc = 'abcdefghijkmnpqrstuvwxyz23456789';
  let t = 'audiolibro-';
  const r = crypto.getRandomValues(new Uint8Array(12));
  for (const x of r) t += abc[x % abc.length];
  return t;
}

/** «http://100.x.y.z:8765#clave» escrito a mano (lo muestra el servidor al instalarlo). */
function parseServerCode(code: string): { url: string; key: string } | null {
  const m = code.trim().match(/^(https?:\/\/[^\s#]+)#([\w-]{8,})$/);
  return m ? { url: m[1].replace(/\/$/, ''), key: m[2] } : null;
}

interface Resp { status: number; data: string }
/** El navegador de la app no deja hablar con http://, así que en el celular el pedido lo hace Android. */
async function serverHttp(url: string, key: string, path: string, o: { method?: string; body?: string; bodyBase64?: string; headers?: Record<string, string>; responseBase64?: boolean; timeout?: number } = {}): Promise<Resp> {
  const headers = { 'X-Clave': key, ...(o.body ? { 'Content-Type': 'application/json' } : {}), ...o.headers };
  if (engine?.kind === 'native') {
    const { nativeNet } = await import('./tts/native');
    return nativeNet.http({ url: url + path, method: o.method ?? (o.body || o.bodyBase64 ? 'POST' : 'GET'), headers, body: o.body, bodyBase64: o.bodyBase64, responseBase64: o.responseBase64, timeout: o.timeout ?? 20000 });
  }
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), o.timeout ?? 20000);
  try {
    const body = o.bodyBase64 ? Uint8Array.from(atob(o.bodyBase64), c => c.charCodeAt(0)) : o.body;
    const r = await fetch(url + path, { method: o.method ?? (body ? 'POST' : 'GET'), headers, body, signal: ctl.signal });
    if (o.responseBase64 && r.ok) {
      const buf = new Uint8Array(await r.arrayBuffer());
      let s = '';
      for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
      return { status: r.status, data: btoa(s) };
    }
    return { status: r.status, data: await r.text() };
  } finally {
    clearTimeout(t);
  }
}

async function api<T>(path: string, o: Parameters<typeof serverHttp>[3] = {}): Promise<T> {
  if (!server) throw new Error('Conecta primero tu servidor.');
  let r: Resp;
  try {
    r = await serverHttp(server.url, server.key, path, o);
  } catch {
    throw new Error('No llego a tu servidor. Revisa que Tailscale esté encendido en el celular.');
  }
  if (r.status >= 400) {
    let msg = `el servidor respondió ${r.status}`;
    try { msg = (JSON.parse(r.data) as { error?: string }).error || msg; } catch { /* texto */ }
    throw new Error(msg.charAt(0).toUpperCase() + msg.slice(1));
  }
  return (o.responseBase64 ? r.data : JSON.parse(r.data || 'null')) as T;
}

async function checkServer(url: string, key: string): Promise<(ServerInfo & { voz: string }) | null> {
  try {
    const r = await serverHttp(url, key, '/estado', { timeout: 8000 });
    if (r.status !== 200) return null;
    const j = JSON.parse(r.data) as ServerInfo & { listo?: boolean; tipo?: string; voz?: string };
    return j.listo && j.tipo === 'casa' ? { ...j, voz: j.voz || 'Tu voz' } : null;
  } catch {
    return null;
  }
}

/** Busca el servidor: el último conocido y el que se anunció en el código de la app (ntfy). */
async function findServer(announce = false): Promise<boolean> {
  if (serverSearching) return !!server?.ok;
  serverSearching = true;
  refreshServerUI();
  try {
    const candidates: { url: string; key: string }[] = [];
    if (server) candidates.push({ url: server.url, key: server.key });
    if (serverCode) {
      try {
        const r = await fetch(`https://ntfy.sh/${encodeURIComponent(serverCode)}/json?poll=1&since=30d`);
        const lines = (await r.text()).trim().split('\n').reverse();
        for (const line of lines) {
          try {
            const ev = JSON.parse(line) as { event?: string; message?: string };
            const m = ev.event === 'message' && ev.message ? JSON.parse(ev.message) as { audiolibro?: string; tipo?: string; url?: string; clave?: string } : null;
            if (m?.audiolibro === 'servidor' && m.tipo === 'casa' && m.url && m.clave) {
              if (!candidates.some(c => c.url === m.url && c.key === m.clave)) candidates.unshift({ url: m.url, key: m.clave });
              break;
            }
          } catch { /* otro aviso */ }
        }
      } catch { /* sin internet */ }
    }
    for (const c of candidates) {
      const st = await checkServer(c.url, c.key);
      if (st) {
        server = { url: c.url, key: c.key, voz: st.voz, ok: true };
        serverInfo = st;
        await setSetting('server', server);
        await engine.setServer?.(c.url, c.key);
        if (announce) toast(`Conectado a tu servidor`);
        void pollJobs();
        return true;
      }
    }
    if (server) { server.ok = false; await setSetting('server', server); }
    if (announce) toast(candidates.length ? 'No llego a tu servidor. ¿Está prendido y Tailscale encendido en el celular?' : 'Todavía no encuentro tu servidor.', 5000);
    return false;
  } finally {
    serverSearching = false;
    refreshServerUI();
  }
}

async function connectServerCode(code: string) {
  const c = parseServerCode(code);
  if (!c) { toast('Ese código no se ve bien. Debe ser como http://100.1.2.3:8765#clave'); return; }
  server = { ...c, voz: 'Tu voz', ok: false };
  await findServer(true);
}

function refreshServerUI() {
  if (sheetKind === 'voice') refreshVoiceSheet();
  if (sheetKind === 'own') openOwnVoiceSheet();
  if (sheetKind === 'server') openServerSheet();
  if (tab === 'settings') void renderSettings();
}

// ─── libros grabados en el servidor ───

function jobText(j: Job): string {
  const pct = j.total ? Math.min(99, Math.floor((j.hecho / j.total) * 100)) : 0;
  const dl = fetchingJob.get(j.id);
  if (dl !== undefined) return `Bajando tu voz HD · ${dl}%`;
  if (j.estado === 'en_cola') return 'En fila para grabar con tu voz';
  if (j.estado === 'armando') return 'Grabado · armando el audio';
  if (j.estado === 'listo') return 'Grabado con tu voz · descargando';
  if (j.estado === 'error') return `No se pudo grabar: ${j.error || 'error'}`;
  const v = j.velocidad;
  const left = v ? (j.total - j.hecho) / 14.5 / v : 0;
  return `Grabando con tu voz · ${pct}%${left > 60 ? ` · faltan ~${humanDuration(left)}` : ''}`;
}

let pollTimer: ReturnType<typeof setTimeout> | null = null;
async function pollJobs() {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = null;
  if (!server?.ok) return;
  try {
    jobs = await api<Job[]>('/libros');
    serverInfo = { ...(serverInfo as ServerInfo), ...(await api<ServerInfo>('/estado')) };
  } catch {
    return;
  }
  for (const j of jobs) {
    if (j.estado === 'listo' && !fetchingJob.has(j.id)) void fetchJob(j);
  }
  if (tab === 'settings') void renderSettings(); else if (tab === 'home') renderHome(); else renderLibrary();
  if (sheetKind === 'own') openOwnVoiceSheet();
  if (jobs.some(j => j.estado !== 'error') && document.visibilityState === 'visible') pollTimer = setTimeout(() => void pollJobs(), 60_000);
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && server) void findServer(); });

/** Baja el audiolibro grabado y reemplaza el libro de texto, sin perder dónde iba. */
async function fetchJob(j: Job) {
  if (!server) return;
  const meta = books.find(b => b.id === j.id);
  if (!meta) { await api(`/libros/${j.id}`, { method: 'DELETE' }).catch(() => {}); return; }
  if (meta.format === 'audio') { await api(`/libros/${j.id}`, { method: 'DELETE' }).catch(() => {}); return; }
  fetchingJob.set(j.id, 0);
  if (engine.kind !== 'native') {
    // Navegador (vista previa): se baja directo.
    try {
      const r = await fetch(`${server.url}/libros/${j.id}/paquete`, { headers: { 'X-Clave': server.key } });
      if (!r.ok) throw new Error(`el servidor respondió ${r.status}`);
      if (await importAudiobook(new File([await r.blob()], `${j.id}.zip`, { type: 'application/zip' }), undefined, meta)) {
        await api(`/libros/${j.id}`, { method: 'DELETE' }).catch(() => {});
        jobs = jobs.filter(x => x.id !== j.id);
        toast(`«${meta.title}» ya suena con tu voz HD`, 5000);
      }
    } catch (err) {
      toast((err as Error).message, 5000);
    } finally {
      fetchingJob.delete(j.id);
      await refreshBooks();
    }
    return;
  }
  const { nativeNet } = await import('./tts/native');
  const off = await nativeNet.onDownload(d => {
    if (d.name !== `${j.id}.zip`) return;
    fetchingJob.set(j.id, d.total ? Math.floor((d.done / d.total) * 100) : 0);
    document.querySelectorAll<HTMLElement>(`[data-job="${j.id}"]`).forEach(el => { el.textContent = jobText(j); });
  });
  try {
    const r = await nativeNet.download({ url: `${server.url}/libros/${j.id}/paquete`, headers: { 'X-Clave': server.key }, name: `${j.id}.zip` });
    const blob = await (await fetch(Capacitor.convertFileSrc(r.path))).blob();
    const ok = await importAudiobook(new File([blob], `${j.id}.zip`, { type: 'application/zip' }), r.path, meta);
    await nativeNet.remove(r.path).catch(() => {});
    if (ok) {
      await api(`/libros/${j.id}`, { method: 'DELETE' }).catch(() => {});
      jobs = jobs.filter(x => x.id !== j.id);
      toast(`«${meta.title}» ya suena con tu voz HD`, 5000);
    }
  } catch (err) {
    toast((err as Error).message, 5000);
  } finally {
    fetchingJob.delete(j.id);
    await off.remove();
    await refreshBooks();
  }
}

async function recordWithMyVoice(b: BookMeta) {
  if (!server?.ok && !(await findServer())) { openServerSheet(); return; }
  if (!serverInfo?.muestra) { toast('Primero sube una nota de voz con tu voz.'); openOwnVoiceSheet(); return; }
  const c = await getContent(b.id);
  if (!c) return;
  try {
    toast('Mandando el libro a tu servidor…');
    await api('/libros', {
      body: JSON.stringify({
        id: b.id, titulo: b.title, autor: '',
        chunks: c.chunks.map(t => ({ text: t, speech: toSpeech(t) })),
        sections: c.sections.map(s => ({ title: s.title, chunk: s.chunk, level: s.level })),
      }),
      timeout: 120_000,
    });
    toast('Listo: tu servidor lo está grabando. Te lo traigo solo cuando termine (puede tardar una noche).', 6000);
    await pollJobs();
  } catch (err) {
    toast((err as Error).message, 5000);
  }
}

// ─── tu voz ───

function readAsBase64(f: Blob): Promise<string> {
  return new Promise((ok, fail) => {
    const r = new FileReader();
    r.onload = () => ok(String(r.result).split(',')[1] ?? '');
    r.onerror = () => fail(r.error);
    r.readAsDataURL(f);
  });
}

const voiceSampleInput = h('input', { type: 'file', accept: 'audio/*', hidden: true } as never) as HTMLInputElement;
document.body.append(voiceSampleInput);
voiceSampleInput.addEventListener('change', async () => {
  const f = voiceSampleInput.files?.[0];
  voiceSampleInput.value = '';
  if (!f) return;
  if (f.size > 30 * 1048576) { toast('Ese audio es muy largo. Usa una nota de voz de 15 a 30 segundos.'); return; }
  const name = (prompt('¿Cómo se llama esta voz?', server?.voz && server.voz !== 'Tu voz' ? server.voz : 'Mi voz') || 'Mi voz').trim();
  const p = importProgress('Tu voz');
  p.set('Enseñándole tu voz al servidor… (la primera vez tarda unos minutos)', 40);
  try {
    await api('/voz', { bodyBase64: await readAsBase64(f), headers: { 'Content-Type': f.type || 'audio/ogg', 'X-Nombre': encodeURIComponent(name) }, timeout: 600_000 });
    if (server) server.voz = name;
    await setSetting('server', server);
    p.done();
    toast('Listo: tu servidor ya tiene tu voz.', 4000);
    await findServer();
  } catch (err) {
    p.done();
    toast((err as Error).message, 6000);
  }
});

let trying = false;
async function tryMyVoice() {
  if (trying) return;
  trying = true;
  toast('Tu servidor está diciendo una frase… (sin GPU tarda un poco)', 8000);
  try {
    const wav = await api<string>('/frase', { body: JSON.stringify({ texto: 'Hola. Así sueno leyendo tus libros, con mi propia voz.' }), responseBase64: true, timeout: 300_000 });
    await new Audio(`data:audio/wav;base64,${wav}`).play();
  } catch (err) {
    toast((err as Error).message, 5000);
  } finally {
    trying = false;
  }
}

function ownInstalled() { return !!latam[OWN_MODEL]?.installed; }
function ownUpdate() { return ownInstalled() && serverInfo?.celular && serverInfo.celular.hash !== ownHash; }
let ownHash = '';

async function downloadOwnVoice() {
  if (!serverInfo?.celular) return;
  if (ownInstalled()) await engine.deleteNeural?.(OWN_MODEL).catch(() => {});
  latam[OWN_MODEL] = { available: true, installed: false, downloading: false, sizeBytes: serverInfo.celular.bytes };
  await startLatamDownload(OWN_MODEL);
  if (latam[OWN_MODEL]?.installed) {
    ownHash = serverInfo.celular.hash;
    await setSetting('ownHash', ownHash);
  }
  refreshServerUI();
}

function openOwnVoiceSheet() {
  const step = (n: string, title: string, ...body: (Node | null)[]) =>
    h('div', { class: 'dl-card' }, h('strong', { textContent: `${n}. ${title}` }), ...body.filter(Boolean) as Node[]);
  const nodes: Node[] = [h('h3', { textContent: 'Tu voz' }),
    h('p', { class: 'hint', textContent: 'Tus libros leídos con tu propia voz. Lo hace tu servidor de la casa: no hay que pasar archivos.' })];
  if (!server?.ok) {
    nodes.push(h('div', { class: 'dl-card' },
      h('p', { textContent: serverSearching ? 'Buscando tu servidor…' : 'Primero conecta tu servidor.' }),
      btn('btn primary sm', [iconEl('refresh', 16), 'Conectar'], () => openServerSheet())));
  } else {
    nodes.push(step('1', 'Tu muestra de voz',
      h('p', { class: 'hint', textContent: serverInfo?.muestra ? `Ya tengo tu voz «${server.voz}».` : 'Una nota de voz de 15 a 30 s leyendo con calma, sin ruido ni música (sirve una de WhatsApp).' }),
      h('div', { class: 'row', style: 'gap:.5rem;flex-wrap:wrap' } as never,
        btn(`btn ${serverInfo?.muestra ? 'ghost' : 'primary'} sm`, [iconEl('upload', 16), serverInfo?.muestra ? 'Cambiar' : 'Elegir nota de voz'], () => voiceSampleInput.click()),
        serverInfo?.muestra ? btn('btn ghost sm', [iconEl('play', 16), 'Escuchar cómo sueno'], () => void tryMyVoice()) : null as never),
    ));
    const cel = serverInfo?.celular;
    const st = latam[OWN_MODEL];
    nodes.push(step('2', 'Tu voz en el celular',
      h('p', { class: 'hint', textContent: ownInstalled() ? (ownUpdate() ? 'Hay una versión nueva, más parecida a ti.' : 'Lista: lee cualquier libro al momento, sin internet.')
        : st?.downloading ? `Descargando… ${Math.round(dlProgress * 100)}%`
        : cel ? `Lista para descargar (${Math.round(cel.bytes / 1048576)} MB). Lee al momento y sin internet.`
        : serverInfo?.muestra ? 'Se está preparando una versión liviana de tu voz para el celular. Aparece aquí cuando esté.' : 'Aparece después del paso 1.' }),
      cel && (!ownInstalled() || ownUpdate()) && !st?.downloading ? btn('btn primary sm', [iconEl('download', 16), ownUpdate() ? 'Actualizar' : 'Descargar'], () => void downloadOwnVoice()) : null,
      ownInstalled() ? btn('btn ghost sm', [iconEl('voice', 16), voiceId === neuralVoiceId(0, OWN_MODEL) ? 'En uso' : 'Usar mi voz'], () => void chooseVoice(neuralVoiceId(0, OWN_MODEL))) : null,
    ));
    const list = h('ul', { class: 'list' });
    for (const j of jobs) {
      list.append(h('li', {}, h('div', { class: 'item' },
        h('span', { class: 'grow' }, h('strong', { textContent: j.titulo }), h('small', { data: { job: j.id }, textContent: jobText(j) } as never)),
        j.estado !== 'listo' ? btn('icon-btn', [iconEl('close', 18)], async () => {
          if (!confirm(`¿Dejar de grabar «${j.titulo}»?`)) return;
          await api(`/libros/${j.id}`, { method: 'DELETE' }).catch(e => toast((e as Error).message));
          await pollJobs();
          openOwnVoiceSheet();
        }, 'Cancelar') : null as never,
      )));
    }
    nodes.push(step('3', 'Libros con tu voz HD',
      h('p', { class: 'hint', textContent: 'La mejor calidad. Abre un libro → ⋮ → «Grabar con mi voz». Tu servidor lo graba (sin GPU puede tardar una noche o más) y el libro se convierte solo en audiolibro, sin perder dónde ibas.' }),
      jobs.length ? list : null,
      serverInfo?.velocidad ? h('p', { class: 'hint', textContent: `Tu servidor graba ${serverInfo.velocidad >= 1 ? `${serverInfo.velocidad.toFixed(1)} veces más rápido que el tiempo real` : `1 hora de audio en ~${humanDuration(3600 / serverInfo.velocidad)}`}.` }) : null,
    ));
  }
  openSheet(...nodes);
  sheetKind = 'own';
}

function openServerSheet() {
  const input = h('input', { class: 'field', placeholder: 'http://100.1.2.3:8765#clave', autocomplete: 'off' }) as HTMLInputElement;
  const copy = btn('btn ghost sm', ['Copiar'], async () => {
    try { await navigator.clipboard.writeText(serverCode); toast('Código copiado'); } catch { toast(serverCode); }
  });
  openSheet(
    h('h3', { textContent: 'Mi servidor' }),
    h('p', { class: 'hint', textContent: server?.ok ? `Conectado · ${server.url.replace(/^https?:\/\//, '')}` : serverSearching ? 'Buscando…' : 'Tu computador de la casa graba los libros con tu voz. El celular llega a él por Tailscale.' }),
    h('p', { class: 'hint', textContent: 'Código de esta app (se pone una sola vez al instalar el servidor; después la app lo encuentra sola):' }),
    h('div', { class: 'row', style: 'gap:.5rem;align-items:center;margin:.2rem 0 1rem' } as never,
      h('code', { class: 'code-box', textContent: serverCode }), copy),
    btn('btn primary block', [iconEl('refresh', 18), serverSearching ? 'Buscando…' : 'Buscar mi servidor'], () => void findServer(true)),
    h('h4', { textContent: 'Conectar a mano' }),
    h('p', { class: 'hint', textContent: 'La dirección y la clave que muestra el servidor al instalarlo:' }),
    input,
    btn('btn ghost block', ['Conectar'], () => void connectServerCode(input.value)),
  );
  sheetKind = 'server';
}

// ─────────── diccionario de pronunciación ───────────
let pronRules: PronRule[] = [];

/** Vuelve a mandar el libro al lector con el diccionario nuevo, sin perder la posición. */
async function reloadSpeech() {
  if (!book || !content || content.audio) return;
  const was = playing;
  if (was) await engine.pause();
  await engine.load({ bookId: book.id, title: book.title, chunks: content.chunks.map(toSpeech), index: current, rate, voiceId: usableVoice() });
  if (was) await togglePlay();
}

async function savePron(rules: PronRule[]) {
  pronRules = rules;
  setLexicon(rules);
  await setSetting('lexicon', rules);
  await reloadSpeech();
}

function openPronSheet() {
  const from = h('input', { class: 'field', placeholder: 'Así se escribe (ej. Celes)', autocomplete: 'off' }) as HTMLInputElement;
  const to = h('input', { class: 'field', placeholder: 'Así se lee (ej. Séles)', autocomplete: 'off' }) as HTMLInputElement;
  const list = h('ul', { class: 'list' });
  for (const [i, r] of pronRules.entries()) {
    list.append(h('li', {}, h('div', { class: 'item' },
      h('span', { class: 'grow' }, h('strong', { textContent: r.from }), h('small', { textContent: `se lee «${r.to}»` })),
      btn('icon-btn', [iconEl('play', 18)], () => void engine.preview(usableVoice(), toSpeech(r.from)), `Escuchar ${r.from}`),
      btn('icon-btn', [iconEl('trash', 18)], async () => {
        await savePron(pronRules.filter((_, k) => k !== i));
        openPronSheet();
      }, `Borrar ${r.from}`),
    )));
  }
  openSheet(
    h('h3', { textContent: 'Pronunciación' }),
    h('p', { class: 'hint', textContent: 'Para nombres raros, siglas o palabras en otro idioma. Se aplica en todos los libros y con cualquier voz, también al grabar con tu voz HD.' }),
    pronRules.length ? list : h('p', { class: 'hint', textContent: 'Aún no hay reglas.' }),
    h('h4', { textContent: 'Agregar' }),
    from, to,
    h('div', { class: 'row', style: 'gap:.5rem' } as never,
      btn('btn ghost sm', [iconEl('play', 16), 'Probar'], () => {
        if (to.value.trim()) void engine.preview(usableVoice(), to.value.trim());
      }),
      btn('btn primary sm', [iconEl('plus', 16), 'Guardar'], async () => {
        const f = from.value.trim(), t = to.value.trim();
        if (!f || !t) { toast('Escribe cómo se escribe y cómo se lee.'); return; }
        await savePron([...pronRules.filter(r => r.from.toLowerCase() !== f.toLowerCase()), { from: f, to: t }]);
        toast(`Ahora «${f}» se lee «${t}»`);
        openPronSheet();
      }),
    ),
  );
  sheetKind = 'pron';
}

async function refreshModels() {
  neural = await engine.neuralStatus().catch(() => neural);
  if (!neural.available) return;
  for (const v of LATAM_VOICES) latam[v.model] = await engine.neuralStatus(v.model).catch(() => latam[v.model]);
  latam[OWN_MODEL] = await engine.neuralStatus(OWN_MODEL).catch(() => latam[OWN_MODEL]);
}

function voiceTitle(id: string | null): string | null {
  if (voiceModel(id) === OWN_MODEL) return server?.voz && server.voz !== 'Tu voz' ? `${server.voz} (tu voz)` : 'Tu voz';
  return neuralVoiceName(id);
}

function modelInstalled(model: string | null) {
  if (!model || model === NEURAL_MODEL) return neural.installed;
  return !!latam[model]?.installed;
}
let bannerDismissed = false;

let tab: Tab = 'home';
let libFilter: Filter = 'all';
let libSort: Sort = 'recent';
let libLayout: 'grid' | 'rows' = 'grid';
let libQuery = '';
let books: BookMeta[] = [];

let book: BookMeta | null = null;
let content: BookContent | null = null;
let charOffsets: number[] = [];
/** Audiolibro grabado: segundo (a 1×) donde empieza cada archivo. */
let fileOffsets: number[] = [];
let current = 0;
let playing = false;
/** Cuándo se pausó: al volver tras una pausa larga se retrocede una frase para retomar el hilo. */
let pausedAt = 0;
let buffering = false;
let sleepLabel = '';
let sleepEndsAt = 0;
let sleepTick: ReturnType<typeof setInterval> | null = null;

const pctOf = (b: BookMeta, pos = b.position) => (b.totalChunks > 1 ? Math.round((pos / (b.totalChunks - 1)) * 100) : 0);
const listenTime = (b: BookMeta) => b.duration ?? b.totalChars / CHARS_PER_SEC;
const secondsLeft = (b: BookMeta, pct: number) => (listenTime(b) * (1 - pct / 100)) / rate;
const isNew = (b: BookMeta) => b.position === 0 && !b.finished;
const inProgress = (b: BookMeta) => b.position > 0 && !b.finished;

function bookStatus(b: BookMeta): string {
  if (b.finished) return 'Terminado';
  const pct = pctOf(b);
  return pct ? `${pct}% · quedan ${humanDuration(secondsLeft(b, pct))}` : `${humanDuration(listenTime(b) / rate)} de escucha`;
}

// ─────────────────────────── apariencia ───────────────────────────
function applyAppearance() {
  const root = document.documentElement;
  if (theme === 'system') delete root.dataset.theme;
  else root.dataset.theme = theme;
  root.style.setProperty('--reader-size', `${readerSize}rem`);
  root.style.setProperty('--reader-font', readerFont === 'serif' ? 'var(--serif)' : 'var(--sans)');
  const bg = getComputedStyle(root).getPropertyValue('--bg').trim();
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', bg || '#0e0d12');
}
matchMedia('(prefers-color-scheme: light)').addEventListener('change', applyAppearance);

// ─────────────────────────── navegación ───────────────────────────
function setTab(next: Tab, push = true) {
  if (push && next !== tab) {
    if (tab === 'home' && next !== 'home') history.pushState({ view: 'tab', tab: next }, '');
    else history.replaceState({ view: 'tab', tab: next }, '');
  }
  tab = next;
  document.querySelectorAll<HTMLElement>('.tab').forEach(s => { s.hidden = s.dataset.tab !== next; });
  document.querySelectorAll<HTMLElement>('#nav button').forEach(b => b.classList.toggle('on', b.dataset.go === next));
  window.scrollTo({ top: 0 });
  if (next === 'home') renderHome();
  else if (next === 'library') renderLibrary();
  else void renderSettings();
}
document.querySelectorAll<HTMLElement>('#nav button').forEach(b =>
  b.addEventListener('click', () => { haptic(5); setTab(b.dataset.go as Tab); }));

async function refreshBooks() {
  books = await listBooks();
  if (tab === 'home') renderHome();
  else if (tab === 'library') renderLibrary();
  updateMini();
}

// ─────────────────────────── inicio ───────────────────────────
function greeting(): string {
  const hr = new Date().getHours();
  return hr < 12 ? 'Buenos días' : hr < 19 ? 'Buenas tardes' : 'Buenas noches';
}

function statTile(ic: IconName, value: string, label: string, extra?: Node) {
  return h('div', { class: 'stat' }, iconEl(ic, 20), h('b', { textContent: value }), h('span', { textContent: label }), extra);
}

function renderHome() {
  $('greeting').textContent = greeting();
  const d = new Date().toLocaleDateString('es', { weekday: 'long', day: 'numeric', month: 'long' });
  $('greetDate').textContent = d.charAt(0).toUpperCase() + d.slice(1);
  const empty = books.length === 0;
  $('emptyState').hidden = !empty;
  $('homeContent').hidden = empty;
  renderBanner();
  if (empty) return;

  // Estadísticas
  const today = Math.round(todaySeconds() / 60);
  const week = lastWeek();
  const max = Math.max(...week, 60);
  const bars = h('div', { class: 'week' });
  for (const s of week) {
    const i = h('i', { class: s >= 60 ? 'on' : '' });
    i.style.height = `${Math.max(12, (s / max) * 100)}%`;
    bars.append(i);
  }
  const weekMin = Math.round(week.reduce((a, b) => a + b, 0) / 60);
  const days = streak();
  $('stats').replaceChildren(
    statTile('clock', today < 60 ? `${today} min` : humanDuration(today * 60), 'Hoy'),
    statTile('flame', `${days} ${days === 1 ? 'día' : 'días'}`, 'Racha'),
    h('div', { class: 'stat' }, h('b', { textContent: weekMin < 60 ? `${weekMin} min` : humanDuration(weekMin * 60) }), h('span', { textContent: 'Esta semana' }), bars),
  );

  // Continuar escuchando
  const going = books.filter(inProgress).sort((a, b) => b.lastOpenedAt - a.lastOpenedAt);
  const cont = $('continueShelf');
  cont.replaceChildren();
  if (going.length) {
    const shelf = h('div', { class: 'shelf' });
    for (const b of going.slice(0, 8)) {
      const pct = pctOf(b);
      const card = h('div', { class: 'cont-card card-press', role: 'button', tabIndex: 0 },
        coverEl(b, 'md'),
        h('div', { class: 'info' },
          h('h3', { textContent: b.title }),
          h('p', { class: 'sub', textContent: `Quedan ${humanDuration(secondsLeft(b, pct))}` }),
          h('div', { class: 'row' },
            btn('play-sm', [iconEl(book?.id === b.id && playing ? 'pause' : 'play', 20)], async e => {
              e.stopPropagation();
              haptic();
              if (book?.id === b.id) { await togglePlay(); return; }
              await openBook(b.id, { show: false });
              await togglePlay();
            }, 'Escuchar'),
            bar(pct), h('span', { class: 'pct', textContent: `${pct}%` }),
          ),
        ),
      );
      card.style.setProperty('--a', coverColors(b)[0]);
      card.addEventListener('click', () => openBook(b.id));
      shelf.append(card);
    }
    cont.append(h('div', { class: 'section-head' }, h('h2', { textContent: 'Continuar escuchando' })), shelf);
  }

  // Agregados recientemente
  const recent = [...books].sort((a, b) => b.addedAt - a.addedAt).slice(0, 12);
  const rec = $('recentShelf');
  const shelf = h('div', { class: 'shelf' });
  for (const b of recent) {
    const card = h('div', { class: 'mini-book card-press', role: 'button', tabIndex: 0 },
      coverEl(b, 'md'), h('h4', { textContent: b.title }), h('span', { textContent: b.finished ? 'Terminado' : isNew(b) ? 'Sin empezar' : `${pctOf(b)}%` }));
    card.addEventListener('click', () => openBook(b.id));
    shelf.append(card);
  }
  rec.replaceChildren(
    h('div', { class: 'section-head' }, h('h2', { textContent: 'Agregados recientemente' }), btn('', ['Ver todo'], () => setTab('library'))),
    shelf,
  );

  // Voz clonada
  $('cloneCard').replaceChildren(cloneCard());
}

function cloneCard() {
  return h('div', { class: 'promo' },
    iconEl('wand', 28),
    h('h3', { textContent: ownInstalled() ? 'Tus libros, con tu voz' : 'Escucha tus libros con tu propia voz' }),
    h('p', { textContent: ownInstalled() ? 'Elige «Tu voz» en cualquier libro, o grábalo en HD desde el menú ⋮.' : 'Sube una nota de voz de 20 segundos y tu servidor de la casa la aprende.' }),
    btn('btn sm', [ownInstalled() ? 'Ver mi voz' : 'Empezar'], () => openOwnVoiceSheet()),
  );
}

/** Aviso para descargar la voz natural (solo en Android, si aún no está). */
function renderBanner() {
  const el = $('voiceBanner');
  const show = neural.available && !neural.installed && !LATAM_VOICES.some(v => latam[v.model]?.installed) && !bannerDismissed && books.length > 0;
  el.hidden = !show;
  if (!show) return;
  el.className = 'banner';
  const first = LATAM_VOICES[0];
  const busy = anyDownloading();
  el.replaceChildren(
    h('div', { class: 'banner-top' }, h('span', { class: 'banner-ic' }, iconEl('sparkle', 24)),
      h('div', {}, h('h3', { textContent: 'Activa la voz latina' }),
        h('p', { textContent: `Voz natural con acento latino que lee sin internet. Se descarga una vez (${first.sizeMb} MB).` }))),
    busy ? downloadProgressEl() : h('div', { class: 'row' },
      btn('btn primary sm', [iconEl('download', 18), 'Descargar'], () => void startLatamDownload(first.model)),
      btn('btn ghost sm', ['Ahora no'], () => { bannerDismissed = true; void setSetting('bannerDismissed', true); renderBanner(); }),
    ),
  );
}

function downloadProgressEl() {
  const b = bar(dlProgress * 100);
  (b.firstChild as HTMLElement).dataset.dlBar = '';
  return h('div', { class: 'dl-progress' },
    h('div', { class: 'row', style: 'justify-content:space-between;margin:0 0 .5rem' } as never,
      h('span', { data: { dlText: '' }, style: 'font-size:.85rem;color:var(--muted)', textContent: dlText() } as never),
      btn('btn ghost sm', ['Cancelar'], () => engine.cancelDownload()),
    ),
    b,
  );
}

function dlText() {
  const size = dlModel === NEURAL_MODEL ? neural.sizeBytes : (latam[dlModel]?.sizeBytes ?? 64 * 1048576);
  const mb = (size * dlProgress) / 1048576;
  return dlProgress >= 0.999 ? 'Instalando…' : `Descargando… ${Math.round(dlProgress * 100)}% (${Math.round(mb)} MB)`;
}

function updateDownloadUI() {
  document.querySelectorAll<HTMLElement>('[data-dl-bar]').forEach(el => { el.style.width = `${Math.round(dlProgress * 100)}%`; });
  document.querySelectorAll<HTMLElement>('[data-dl-text]').forEach(el => { el.textContent = dlText(); });
}

function anyDownloading() {
  return neural.downloading || Object.values(latam).some(v => v?.downloading);
}

async function startLatamDownload(model: string) {
  if (anyDownloading()) return toast('Espera a que termine la otra descarga.');
  const st = latam[model] ?? { available: true, installed: false, downloading: false, sizeBytes: 64 * 1048576 };
  latam[model] = { ...st, downloading: true };
  dlModel = model;
  dlProgress = 0;
  renderBanner();
  refreshVoiceSheet();
  try {
    await engine.downloadNeural(model);
    latam[model] = await engine.neuralStatus(model);
    await chooseVoice(neuralVoiceId(0, model), false);
    toast(`Voz ${neuralVoiceName(neuralVoiceId(0, model))} lista: acento latino, sin internet.`, 4500);
  } catch (err) {
    latam[model] = await engine.neuralStatus(model).catch(() => ({ ...st, downloading: false }));
    toast((err as Error).message || 'No se pudo descargar la voz.');
  } finally {
    if (latam[model]) latam[model].downloading = false;
    renderBanner();
    refreshVoiceSheet();
    if (tab === 'settings') void renderSettings();
  }
}

async function removeLatam(model: string) {
  const name = LATAM_VOICES.find(v => v.model === model)?.name ?? 'esta voz';
  if (!confirm(`¿Borrar la voz ${name} del celular?`)) return;
  await engine.deleteNeural(model);
  latam[model] = await engine.neuralStatus(model).catch(() => latam[model]);
  if (voiceModel(voiceId) === model) await chooseVoice(null, false);
  refreshVoiceSheet();
  if (tab === 'settings') void renderSettings();
}

async function startDownload() {
  if (anyDownloading()) return;
  neural.downloading = true;
  dlModel = NEURAL_MODEL;
  dlProgress = 0;
  renderBanner();
  refreshVoiceSheet();
  try {
    await engine.downloadNeural();
    neural = await engine.neuralStatus();
    if (!isNeural(voiceId)) await chooseVoice(neuralVoiceId(0), false);
    toast('Voz natural lista. Elige la que más te guste en “Voz”.', 4500);
  } catch (err) {
    neural = await engine.neuralStatus().catch(() => neural);
    toast((err as Error).message || 'No se pudo descargar la voz.');
  } finally {
    neural.downloading = false;
    renderBanner();
    refreshVoiceSheet();
    if (tab === 'settings') void renderSettings();
  }
}

// ─────────────────────────── biblioteca ───────────────────────────
const FILTERS: [Filter, string][] = [['all', 'Todos'], ['progress', 'Escuchando'], ['new', 'Sin empezar'], ['done', 'Terminados'], ['audio', 'Voz grabada'], ['series', 'Series']];
const SORTS: [Sort, string][] = [['recent', 'Recientes'], ['added', 'Agregados'], ['title', 'Título'], ['progress', 'Progreso']];

let inSeries = new Set<string>();

function filterBooks(): BookMeta[] {
  const q = norm(libQuery.trim());
  const list = books.filter(b => {
    if (libFilter === 'progress' && !inProgress(b)) return false;
    if (libFilter === 'new' && !isNew(b)) return false;
    if (libFilter === 'done' && !b.finished) return false;
    if (libFilter === 'audio' && b.format !== 'audio') return false;
    if (libFilter === 'series' && !inSeries.has(b.id)) return false;
    return !q || norm(b.title).includes(q) || norm(b.fileName).includes(q);
  });
  const by: Record<Sort, (a: BookMeta, b: BookMeta) => number> = {
    recent: (a, b) => b.lastOpenedAt - a.lastOpenedAt,
    added: (a, b) => b.addedAt - a.addedAt,
    title: (a, b) => a.title.localeCompare(b.title, 'es'),
    progress: (a, b) => pctOf(b) - pctOf(a),
  };
  return list.sort(by[libSort]);
}

function renderLibrary() {
  $('libCount').textContent = books.length ? `${books.length} documento${books.length > 1 ? 's' : ''}` : 'Vacía';
  const counts: Record<Filter, number> = {
    all: books.length, progress: books.filter(inProgress).length, new: books.filter(isNew).length,
    done: books.filter(b => b.finished).length, audio: books.filter(b => b.format === 'audio').length,
    series: 0,
  };
  const series = groupSeries(books);
  inSeries = new Set(series.flatMap(g => g.books.map(b => b.id)));
  counts.series = series.length;
  $('libChips').replaceChildren(...FILTERS.filter(([f]) => f === 'all' || counts[f] > 0 || f === libFilter).map(([f, label]) =>
    btn(`chip${libFilter === f ? ' on' : ''}`, [label, h('small', { textContent: String(counts[f]) })], () => {
      libFilter = f;
      void setSetting('libFilter', f);
      renderLibrary();
    })));
  $('sortLabel').textContent = SORTS.find(s => s[0] === libSort)![1];
  $('btnLayout').replaceChildren(iconEl(libLayout === 'grid' ? 'rows' : 'grid', 22));
  $('btnLayout').ariaLabel = libLayout === 'grid' ? 'Ver como lista' : 'Ver como cuadrícula';

  const list = filterBooks();
  $('libResult').textContent = libQuery || libFilter !== 'all' ? `${list.length} resultado${list.length === 1 ? '' : 's'}` : '';
  const empty = $('libEmpty');
  empty.hidden = list.length > 0;
  empty.textContent = !books.length ? 'Todavía no hay documentos. Toca + para agregar el primero.'
    : libQuery ? `Nada coincide con “${libQuery}”.` : 'No hay documentos en esta categoría.';

  const box = $('libList');
  if (libFilter === 'series') {
    const q = norm(libQuery.trim());
    const shown = series.filter(g => !q || norm(g.name).includes(q) || g.books.some(b => norm(b.title).includes(q)));
    empty.hidden = shown.length > 0;
    if (!shown.length) empty.textContent = 'Cuando tengas varios volúmenes de una saga (por ejemplo «Volumen 1», «Volumen 2»), aparecen aquí juntos y en orden.';
    $('libResult').textContent = '';
    box.className = 'series-list';
    box.replaceChildren(...shown.map(g => {
      const done = g.books.filter(b => b.finished).length;
      const next = g.books.find(b => !b.finished) ?? g.books[0];
      return h('section', { class: 'series' },
        h('div', { class: 'series-head' },
          h('div', { class: 'grow' }, h('h3', { textContent: g.name }),
            h('p', { class: 'meta', textContent: `${g.books.length} volúmenes · ${done ? `${done} terminado${done > 1 ? 's' : ''}` : 'sin terminar'}` })),
          btn('btn primary sm', [iconEl('play', 16), done === g.books.length ? 'Repetir' : 'Seguir'], () => void openBook(next.id)),
        ),
        bar((done / g.books.length) * 100),
        h('div', { class: 'shelf' }, ...g.books.map(b => bookCard(b))),
      );
    }));
    return;
  }
  box.className = libLayout === 'grid' ? 'grid' : 'rows';
  box.replaceChildren(...list.map(b => libLayout === 'grid' ? bookCard(b) : bookRow(b)));
}

function bookCard(b: BookMeta) {
  const pct = pctOf(b);
  const card = h('div', { class: 'book-card card-press', role: 'button', tabIndex: 0 },
    coverEl(b, 'md'),
    b.finished ? h('span', { class: 'badge' }, iconEl('check', 12), 'Terminado')
      : isNew(b) && Date.now() - b.addedAt < 3 * 86400_000 ? h('span', { class: 'badge new', textContent: 'Nuevo' }) : null,
    btn('more-btn', [iconEl('more', 18)], e => { e.stopPropagation(); openBookMenu(b); }, 'Opciones'),
    h('h3', { textContent: b.title }),
    h('p', { class: 'meta', textContent: bookStatus(b) }),
    pct && !b.finished ? bar(pct) : null,
  );
  card.addEventListener('click', () => openBook(b.id));
  return card;
}

function bookRow(b: BookMeta) {
  const pct = pctOf(b);
  const row = h('div', { class: 'book-row', role: 'button', tabIndex: 0 },
    coverEl(b, 'md'),
    h('div', { class: 'grow' },
      h('h3', { textContent: b.title }),
      h('p', { class: 'meta', textContent: `${b.format === 'audio' ? 'Voz grabada · ' : ''}${bookStatus(b)}` }),
      bar(b.finished ? 100 : pct),
    ),
    btn('icon-btn', [iconEl('more', 20)], e => { e.stopPropagation(); openBookMenu(b); }, 'Opciones'),
  );
  row.addEventListener('click', () => openBook(b.id));
  return row;
}

const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

let searchTimer: ReturnType<typeof setTimeout>;
$<HTMLInputElement>('libSearch').addEventListener('input', e => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { libQuery = (e.target as HTMLInputElement).value; renderLibrary(); }, 150);
});
$('btnLayout').addEventListener('click', () => {
  libLayout = libLayout === 'grid' ? 'rows' : 'grid';
  void setSetting('libLayout', libLayout);
  renderLibrary();
});
$('btnSort').addEventListener('click', () => {
  openSheet(
    h('h3', { textContent: 'Ordenar por' }),
    h('ul', { class: 'list', style: 'margin-top:.6rem' } as never, ...SORTS.map(([s, label]) => h('li', {},
      btn(`item${libSort === s ? ' active' : ''}`, [h('span', { class: 'grow', textContent: label }), libSort === s ? iconEl('check', 20) : null], () => {
        libSort = s;
        void setSetting('libSort', s);
        closeSheet();
        renderLibrary();
      })))),
  );
});

function openBookMenu(b: BookMeta) {
  const item = (ic: IconName, label: string, fn: () => void, cls = '') =>
    h('li', {}, btn(`item ${cls}`, [iconEl(ic, 22), h('span', { class: 'grow', textContent: label })], fn));
  openSheet(
    h('div', { class: 'sheet-book' }, coverEl(b, 'md'),
      h('div', { class: 'grow' }, h('h3', { textContent: b.title }),
        h('p', { textContent: [b.format === 'audio' ? 'Audiolibro con voz grabada' : b.fileName, b.pageCount ? `${b.pageCount} páginas` : '', humanDuration(listenTime(b))].filter(Boolean).join(' · ') }),
        h('p', { textContent: bookStatus(b) }))),
    h('ul', { class: 'list' },
      item('play', isNew(b) ? 'Empezar a escuchar' : 'Seguir escuchando', async () => {
        closeSheet();
        await openBook(b.id);
        if (!playing) await togglePlay();
      }),
      item('refresh', 'Empezar desde el principio', async () => {
        b.position = 0;
        b.finished = false;
        await saveBook(b);
        await engine.forgetPosition?.(b.id, 0);
        if (book?.id === b.id) await jump(0);
        closeSheet();
        await refreshBooks();
      }),
      b.format !== 'audio' ? (jobs.some(j => j.id === b.id)
        ? item('headphones', 'Ver cómo va la grabación con tu voz', () => { closeSheet(); openOwnVoiceSheet(); })
        : item('headphones', 'Grabar con mi voz HD', () => { closeSheet(); void recordWithMyVoice(b); })) : null,
      item('check', b.finished ? 'Marcar como no terminado' : 'Marcar como terminado', async () => {
        b.finished = !b.finished;
        await saveBook(b);
        closeSheet();
        await refreshBooks();
      }),
      item('trash', 'Eliminar de la biblioteca', async () => {
        if (!confirm(`¿Eliminar "${b.title}"?`)) return;
        const st = await engine.state();
        if (st.bookId === b.id) await engine.pause();
        if (book?.id === b.id) { book = null; content = null; }
        await deleteBook(b.id);
        await engine.forgetPosition?.(b.id, -1);
        if (b.format === 'audio') await deleteAudio(b.id).catch(() => {});
        closeSheet();
        toast('Eliminado de la biblioteca');
        await refreshBooks();
      }, 'danger'),
    ),
  );
}

// ─────────────────────────── importar ───────────────────────────
const fileInput = $<HTMLInputElement>('fileInput');
fileInput.addEventListener('change', async () => {
  const file = fileInput.files?.[0];
  fileInput.value = '';
  if (file) await importFile(file);
});

function importProgress(title: string) {
  if (tab !== 'home') setTab('home');
  const card = $('importCard');
  card.hidden = false;
  $('importTitle').textContent = title;
  $('importLabel').textContent = 'Preparando…';
  $('importBar').style.width = '0%';
  window.scrollTo({ top: 0, behavior: 'smooth' });
  return {
    set(text: string, pct: number) { $('importLabel').textContent = text; $('importBar').style.width = `${Math.round(pct)}%`; },
    done() { card.hidden = true; },
  };
}

async function importFile(file: File, nativePath?: string) {
  if (isAudiobookFile(file)) return importAudiobook(file, nativePath);
  const format = detectFormat(file);
  if (!format) {
    toast('Ese tipo de archivo no lo leo todavía. Usa PDF, EPUB, TXT o un audiolibro .zip.');
    return;
  }
  const p = importProgress(file.name);
  try {
    const res = await extractFile(file, format, (done, total, text) => p.set(text, (done / total) * 100));
    await saveExtracted(res, file.name, format, p);
  } catch (err) {
    p.done();
    console.error(err);
    toast(`No pude abrir el archivo: ${(err as Error).message ?? err}`, 6000);
  }
}

/** Guarda en la biblioteca lo que sacó un extractor y lo abre. */
async function saveExtracted(res: ExtractResult, fileName: string, format: BookFormat, p: { done(): void }, fallbackTitle?: string) {
  if (!res.chunks.length) throw new Error(res.warnings[0] ?? 'No encontré texto para leer en este archivo.');
  const id = newId();
  const title = res.title || fallbackTitle || fileName.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
  const meta: BookMeta = {
    id, title, format, fileName,
    totalChunks: res.chunks.length,
    totalChars: res.chunks.reduce((n, c) => n + c.length, 0),
    pageCount: res.pageCount,
    cover: res.cover || undefined,
    addedAt: Date.now(), lastOpenedAt: Date.now(),
    position: 0, finished: false,
  };
  await saveBook(meta, { id, chunks: res.chunks, sections: res.sections, pageStarts: res.pageStarts });
  await requestPersistence();
  p.done();
  if (res.warnings.length) toast(res.warnings[0], 6000);
  await refreshBooks();
  await openBook(id);
}

/** Un artículo de internet: se descarga la página y se lee solo el texto principal. */
async function importUrl(url: string) {
  const p = importProgress(url.replace(/^https?:\/\/(www\.)?/, '').slice(0, 60));
  try {
    p.set('Descargando la página…', 20);
    let html: string;
    let finalUrl = url;
    if (engine.kind === 'native') {
      const { fetchPage } = await import('./tts/native');
      const r = await fetchPage(url);
      html = r.html;
      finalUrl = r.url || url;
    } else {
      const r = await fetch(url).catch(() => { throw new Error('el navegador no deja descargar esa página; ábrela en la app de Android'); });
      html = await r.text();
    }
    p.set('Sacando el texto…', 70);
    const { extractArticle } = await import('./extract/web');
    const res = extractArticle(html, finalUrl);
    await saveExtracted(res, res.site || 'web', 'txt', p, res.site);
  } catch (err) {
    p.done();
    toast(`No pude leer esa página: ${(err as Error).message ?? err}`, 6000);
  }
}

/** Texto compartido o pegado: si trae un enlace se lee la página; si no, el texto mismo. */
async function importText(text: string, name?: string) {
  const { findUrl } = await import('./extract/web');
  const url = findUrl(text);
  if (url && text.trim().length < url.length + 200) return importUrl(url);
  if (text.trim().length < 20) { toast('Ese texto es muy corto para leerlo.'); return; }
  const firstLine = text.trim().split('\n')[0].slice(0, 60);
  const file = new File([text], `${(name || firstLine || 'Texto').replace(/[\\/:*?"<>|]+/g, ' ').trim()}.txt`, { type: 'text/plain' });
  await importFile(file);
}

/** Fotos de páginas de un libro en papel: OCR dentro del celular. */
async function importPhotos(images: Blob[]) {
  const ocr = getOcr();
  if (!ocr) { toast('Leer fotos funciona en la app de Android.'); return; }
  if (!images.length) return;
  const p = importProgress(`${images.length} ${images.length === 1 ? 'foto' : 'fotos'}`);
  try {
    const { extractPhotos } = await import('./extract/photos');
    const res = await extractPhotos(images, ocr, (done, total, text) => p.set(text, (done / total) * 100));
    const title = prompt('¿Qué título le pongo?', res.chunks[0]?.slice(0, 50) ?? 'Fotos') || 'Fotos';
    await saveExtracted({ ...res, title }, 'fotos', 'txt', p);
  } catch (err) {
    p.done();
    toast(`No pude leer las fotos: ${(err as Error).message ?? err}`, 6000);
  }
}

const photoInput = h('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true } as never) as HTMLInputElement;
document.body.append(photoInput);
photoInput.addEventListener('change', () => {
  const files = Array.from(photoInput.files ?? []).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  photoInput.value = '';
  void importPhotos(files);
});

function openAddSheet() {
  const item = (ic: IconName, label: string, sub: string, fn: () => void) =>
    h('li', {}, btn('item', [iconEl(ic, 22), h('span', { class: 'grow' }, h('strong', { textContent: label }), h('small', { textContent: sub }))], () => { closeSheet(); fn(); }));
  openSheet(
    h('h3', { textContent: 'Agregar para escuchar' }),
    h('ul', { class: 'list' },
      item('books', 'Un archivo', 'PDF, EPUB, TXT o un audiolibro .zip', () => fileInput.click()),
      item('external', 'Una página web', 'Un artículo o noticia: pega el enlace', () => {
        const url = prompt('Pega el enlace de la página');
        if (url?.trim()) void importText(url.trim());
      }),
      engine.kind === 'native' ? item('cover', 'Fotos de un libro en papel', 'Elige las fotos de las páginas, en orden', () => photoInput.click()) : null,
      item('text', 'Pegar un texto', 'Lo que copiaste de otra app', async () => {
        let t = '';
        try { t = await navigator.clipboard.readText(); } catch { /* sin permiso */ }
        if (!t.trim()) t = prompt('Pega aquí el texto') ?? '';
        if (t.trim()) void importText(t);
      }),
    ),
    h('p', { class: 'hint', textContent: 'También puedes compartir con Audiolibro desde Chrome (un enlace) o desde Galería (fotos).' }),
  );
}
document.querySelectorAll<HTMLElement>('label.fab-sm[for="fileInput"]').forEach(el => el.addEventListener('click', e => {
  e.preventDefault();
  openAddSheet();
}));

/** Audiolibro grabado con la voz clonada (paquete .zip del servidor). */
/** nativePath: ruta del .zip ya copiado por Android («Abrir con»): el audio se copia directo, sin base64. */
/** replace: el libro de texto que se grabó con tu voz en el servidor; pasa a ser audiolibro con el mismo id. */
async function importAudiobook(file: File, nativePath?: string, replace?: BookMeta): Promise<boolean> {
  const p = importProgress(replace?.title ?? file.name);
  let id = newId();
  let previous: BookMeta | undefined;
  try {
    const pkg = await openAudiobook(file);
    const m = pkg.manifest;
    // Si ya estaba (p. ej. tras restaurar una copia o generar más partes), se reemplaza y conserva el progreso.
    previous = replace ?? books.find(b => b.format === 'audio' && b.title === (m.title || '') && b.totalChunks === m.chunks.length);
    if (previous) id = previous.id;
    if (replace && book?.id === id && playing) await togglePlay();
    let done = 0;
    const total = file.size || 1;
    for (let i = 0; i < m.files.length; i++) {
      const label = `Guardando el audio · parte ${i + 1} de ${m.files.length}`;
      const range = nativePath ? await pkg.range(i) : null;
      if (range && nativePath) {
        p.set(label, Math.min(100, (done / total) * 100));
        await copyAudioFromZip(id, i, nativePath, range.start, range.length);
        done += range.length;
        continue;
      }
      await saveAudioFile(id, i, await pkg.file(i), n => {
        done += n;
        p.set(label, Math.min(100, (done / total) * 100));
      });
    }
    const chunks = m.chunks.map(c => c.text);
    const meta: BookMeta = {
      id, title: m.title || file.name.replace(/(\.audiolibro)?\.zip$/i, '').replace(/[_-]+/g, ' '),
      format: 'audio', fileName: file.name,
      totalChunks: chunks.length,
      totalChars: chunks.reduce((n, c) => n + c.length, 0),
      pageCount: 0,
      addedAt: Date.now(), lastOpenedAt: Date.now(),
      position: 0, finished: false,
      duration: m.files.reduce((n, f) => n + f.duration, 0),
    };
    if (previous) Object.assign(meta, { position: Math.min(previous.position, chunks.length - 1), finished: previous.finished, addedAt: previous.addedAt, bookmarks: previous.bookmarks });
    if (replace) Object.assign(meta, { title: replace.title, cover: replace.cover, lastOpenedAt: replace.lastOpenedAt });
    const valid = (m.sections ?? []).filter(s => s.chunk >= 0 && s.chunk < chunks.length);
    const minLevel = Math.min(...valid.map(s => s.level ?? 0), 0);
    const sections = valid.map(s => ({ title: s.title, chunk: s.chunk, level: (s.level ?? 0) - minLevel }));
    await saveBook(meta, {
      id, chunks, sections, pageStarts: [],
      audio: { voice: m.voice || 'Voz grabada', files: m.files, chunkFile: m.chunks.map(c => c.file), chunkStart: m.chunks.map(c => c.start) },
    });
    await requestPersistence();
    p.done();
    await refreshBooks();
    if (!replace) await openBook(id);
    else if (book?.id === id) await openBook(id, { show: playerOpen });
    return true;
  } catch (err) {
    p.done();
    console.error(err);
    if (!previous) await deleteAudio(id).catch(() => {});
    toast(`No pude importar el audiolibro: ${(err as Error).message ?? err}`, 7000);
    return false;
  }
}

// ─────────────────────────── ajustes ───────────────────────────
function setting(ic: IconName, color: string, title: string, sub: string, right: Node | string | null, onClick?: () => void) {
  const icon = h('span', { class: 's-ic' }, iconEl(ic, 20));
  icon.style.background = color;
  const body = [icon, h('div', { class: 'grow' }, h('strong', { textContent: title }), sub ? h('small', { textContent: sub }) : null),
    typeof right === 'string' ? h('span', { class: 'val', textContent: right }) : right,
    onClick ? h('span', { class: 'chev' }, iconEl('chevron', 18)) : null];
  if (!onClick) return h('div', { class: 'setting' }, ...body);
  return btn('setting', body, onClick);
}

function themePicker(onChange: () => void) {
  const opts: [Theme, string, string][] = [
    ['system', 'Sistema', 'linear-gradient(135deg,#f7f4ef 50%,#0e0d12 50%)'],
    ['dark', 'Oscuro', '#0e0d12'], ['light', 'Claro', '#f7f4ef'], ['sepia', 'Sepia', '#f3e9d7'],
  ];
  return h('div', { class: 'seg-full' }, ...opts.map(([t, label, bg]) => {
    const sw = h('i');
    sw.style.background = bg;
    return btn(`theme-opt${theme === t ? ' on' : ''}`, [sw, label], () => {
      theme = t;
      void setSetting('theme', t);
      applyAppearance();
      onChange();
    });
  }));
}

function textControls(onChange: () => void) {
  const range = h('input', { type: 'range', min: '0.95', max: '1.75', step: '0.05', value: String(readerSize), ariaLabel: 'Tamaño de letra' });
  const paint = () => range.style.setProperty('--p', `${((readerSize - 0.95) / 0.8) * 100}%`);
  paint();
  range.addEventListener('input', () => {
    readerSize = Number(range.value);
    paint();
    applyAppearance();
  });
  range.addEventListener('change', () => { void setSetting('readerSize', readerSize); onChange(); });
  const fonts = h('div', { class: 'seg' }, ...(['serif', 'sans'] as const).map(f =>
    btn(readerFont === f ? 'on' : '', [f === 'serif' ? 'Clásica' : 'Moderna'], () => {
      readerFont = f;
      void setSetting('readerFont', f);
      applyAppearance();
      onChange();
    })));
  fonts.style.alignSelf = 'start';
  return [
    h('div', { class: 'size-row' }, h('span', { class: 'a-sm', textContent: 'A' }), range, h('span', { class: 'a-lg', textContent: 'A' })),
    fonts,
    h('p', { class: 'preview-text' }, 'Nadie la esperaba, pero ', h('mark', { textContent: 'ella sabía que debía volver.' }), ' La casa seguía en pie.'),
  ];
}

// ─────────────────────────── copia de seguridad ───────────────────────────
const backupInput = h('input', { type: 'file', accept: '.json,application/json', hidden: true } as never) as HTMLInputElement;
document.body.append(backupInput);

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

async function saveBackup() {
  try {
    const data = await exportAll();
    const json = JSON.stringify(data);
    const d = new Date();
    const name = `audiolibro-respaldo-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.json`;
    if (Capacitor.isNativePlatform()) {
      const { shareFile } = await import('./tts/native');
      await shareFile(name, utf8ToBase64(json), 'application/json');
    } else {
      const a = h('a', { href: URL.createObjectURL(new Blob([json], { type: 'application/json' })), download: name } as never) as HTMLAnchorElement;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    }
    await setSetting('lastBackup', Date.now());
    toast(`Copia lista: ${data.books.length} libro${data.books.length === 1 ? '' : 's'}`);
  } catch (err) {
    toast(`No pude hacer la copia: ${(err as Error).message ?? err}`, 6000);
  }
}

async function restoreBackup(file: File) {
  try {
    const data = JSON.parse(await file.text()) as Backup;
    const r = await importAll(data);
    await refreshBooks();
    await loadStats();
    const audio = data.books.filter(b => b.format === 'audio').length;
    toast(`Restaurado: ${r.added} nuevo${r.added === 1 ? '' : 's'}, ${r.updated} actualizado${r.updated === 1 ? '' : 's'}` +
      (audio ? '. Los audiolibros con voz grabada necesitan su .zip otra vez: al importarlo sigue donde ibas.' : ''), 7000);
    void renderSettings();
  } catch (err) {
    toast(`No pude restaurar: ${(err as Error).message ?? err}`, 6000);
  }
}
backupInput.addEventListener('change', () => {
  const f = backupInput.files?.[0];
  backupInput.value = '';
  if (f) void restoreBackup(f);
});

async function renderSettings() {
  const body = $('settingsBody');
  const rerender = () => void renderSettings();
  let used = '';
  try {
    const est = await navigator.storage?.estimate?.();
    if (est?.usage) used = `${Math.round(est.usage / 1048576)} MB usados`;
  } catch { /* opcional */ }

  const voiceName = voiceTitle(usableVoice()) ?? 'Voz del sistema';
  const groups: Node[] = [
    h('p', { class: 'group-title', textContent: 'Lectura' }),
    h('div', { class: 'group' },
      setting('voice', '#e0533d', 'Voz', 'La que lee tus documentos', voiceName, () => void openVoiceSheet()),
      setting('speed', '#d98a1c', 'Velocidad', 'Se aplica a todos los libros', `${+rate.toFixed(2)}×`, () => openRateSheet()),
      engine.setAmbient ? setting('moon', '#3a5fc8', 'Sonido de fondo', 'Lluvia, fogata u olas debajo de la voz', AMBIENTS.find(a => a[0] === ambientKind)?.[1] ?? 'Ninguno', () => openAmbientSheet()) : null,
      setting('text', '#2f9e7a', 'Pronunciación', 'Cómo leer nombres raros y siglas', pronRules.length ? String(pronRules.length) : '', () => openPronSheet()),
    ),
    h('p', { class: 'group-title', textContent: 'Apariencia' }),
    h('div', { class: 'group' },
      h('div', { class: 'setting-block' }, h('strong', { textContent: 'Tema' }), themePicker(rerender)),
      h('div', { class: 'setting-block' }, h('strong', { textContent: 'Letra del texto' }), ...textControls(rerender)),
    ),
    h('p', { class: 'group-title', textContent: 'Tu voz' }),
    h('div', { class: 'group' },
      setting('wand', '#7a3fd1', 'Tu voz', ownInstalled() ? 'En el celular y en HD' : serverInfo?.muestra ? 'Tu servidor ya la tiene' : 'Tus libros leídos con tu propia voz', null, () => openOwnVoiceSheet()),
      setting('storage', '#9b5cf6', 'Mi servidor', server?.ok ? 'Conectado' : serverSearching ? 'Buscando…' : 'Sin conectar', null, () => openServerSheet()),
      setting('download', '#2f7fd8', 'Importar un audiolibro', 'Un archivo .audiolibro.zip', null, () => fileInput.click()),
    ),
    h('p', { class: 'group-title', textContent: 'Copia de seguridad' }),
    h('div', { class: 'group' },
      setting('upload', '#3b82c4', 'Guardar copia', 'Libros, progreso, marcadores y ajustes. Guárdala en Drive.', null, () => void saveBackup()),
      setting('restore', '#5a8f3c', 'Restaurar copia', 'Desde un archivo .json guardado antes', null, () => backupInput.click()),
    ),
    h('p', { class: 'group-title', textContent: 'Almacenamiento' }),
    h('div', { class: 'group' },
      setting('books', '#2f9e7a', 'Documentos', used, String(books.length)),
      neural.available ? setting('sparkle', '#c2408f', 'Voces naturales',
        neural.installed ? 'Instaladas en el celular (~140 MB)' : neural.downloading ? 'Descargando…' : 'No descargadas',
        neural.installed ? btn('btn ghost sm', ['Borrar'], () => void removeNeural()) : neural.downloading ? null : btn('btn primary sm', ['Descargar'], () => void startDownload())) : null,
    ),
    h('p', { class: 'about' }, 'Audiolibro · tu lector personal', h('br'),
      engine.kind === 'native' ? 'Sigue leyendo con la pantalla apagada y responde a los audífonos.' : 'Versión web de prueba: la app de Android lee en segundo plano.'),
  ];
  body.replaceChildren(...groups);
}

async function removeNeural() {
  if (!confirm('¿Borrar las voces naturales del celular?')) return;
  await engine.deleteNeural();
  neural = await engine.neuralStatus();
  if (isNeural(voiceId)) await chooseVoice(null, false);
  refreshVoiceSheet();
  if (tab === 'settings') void renderSettings();
}

// ─────────────────────────── mini reproductor ───────────────────────────
function updateMini() {
  document.body.classList.toggle('is-playing', playing);
  const mini = $('mini');
  const show = !!book && !playerOpen;
  mini.hidden = !show;
  if (!show || !book) return;
  const holder = $('miniCover');
  if (holder.dataset.id !== book.id) {
    holder.replaceChildren(coverEl(book, 'sm'));
    holder.dataset.id = book.id;
  }
  $('miniTitle').textContent = book.title;
  $('miniSub').textContent = sectionAt(current)?.title ?? `${pctOf(book, current)}% escuchado`;
  $('miniBar').style.width = `${pctOf(book, current)}%`;
  const p = $('miniPlay');
  p.replaceChildren(iconEl(playing ? 'pause' : 'play', 20));
  p.ariaLabel = playing ? 'Pausar' : 'Reproducir';
}
$('mini').addEventListener('click', e => {
  if ((e.target as HTMLElement).closest('.mini-btn')) return;
  if (book) void openBook(book.id);
});
$('miniPlay').addEventListener('click', () => { haptic(); void togglePlay(); });
$('miniBack').addEventListener('click', () => jump(current - 1));

// ─────────────────────────── reproductor ───────────────────────────
let playerOpen = false;

function showPlayer() {
  const p = $('player');
  if (playerOpen) return;
  playerOpen = true;
  p.hidden = false;
  document.body.classList.add('locked');
  requestAnimationFrame(() => requestAnimationFrame(() => p.classList.add('open')));
  updateMini();
}

function hidePlayer() {
  const p = $('player');
  if (!playerOpen) return;
  playerOpen = false;
  p.classList.remove('open', 'dragging');
  p.style.transform = '';
  document.body.classList.remove('locked');
  setTimeout(() => { if (!playerOpen) p.hidden = true; }, 380);
  updateMini();
  void refreshBooks();
}

async function openBook(id: string, opts: { fromHistory?: boolean; show?: boolean } = {}) {
  const show = opts.show ?? true;
  const meta = await getBook(id);
  const data = await getContent(id);
  if (!meta || !data) { toast('No encontré ese documento.'); return; }

  const sameBook = book?.id === id;
  book = meta;
  content = data;
  charOffsets = [];
  let acc = 0;
  for (const c of data.chunks) { charOffsets.push(acc); acc += c.length; }
  fileOffsets = [];
  let t = 0;
  for (const f of data.audio?.files ?? []) { fileOffsets.push(t); t += f.duration; }
  book.lastOpenedAt = Date.now();
  await saveBook(book);

  // Si el servicio siguió leyendo este libro con la app cerrada, se respeta su posición.
  const st = await engine.state();
  if (st.bookId === id) {
    current = st.index;
    playing = st.playing;
  } else {
    // Si se escuchó desde el widget o Android Auto, la posición más nueva la tiene el lector nativo.
    const saved = (await engine.savedPosition?.(id)) ?? -1;
    if (saved >= 0 && saved !== meta.position && saved < data.chunks.length) {
      meta.position = saved;
      await saveBook(meta);
    }
    current = Math.min(meta.position, data.chunks.length - 1);
    if (st.playing) await engine.pause();
    playing = false;
    let audio;
    if (data.audio) {
      try {
        audio = { sources: await audioSources(id, data.audio), chunkFile: data.audio.chunkFile, chunkStart: data.audio.chunkStart };
      } catch (err) {
        toast((err as Error).message, 6000);
      }
    }
    await engine.load({ bookId: id, title: meta.title, chunks: data.chunks.map(toSpeech), index: current, rate, voiceId: usableVoice(), audio });
    const tops = data.sections.filter(x => x.level === Math.min(...data.sections.map(y => y.level)));
    void coverPng(meta).then(art => engine.setNowPlaying({
      title: meta.title, art, sectionStarts: tops.map(x => x.chunk), sectionTitles: tops.map(x => x.title),
    })).catch(() => undefined);
  }

  $('pTitle').textContent = meta.title;
  $('cTitle').textContent = meta.title;
  if (!sameBook || !$('bigCover').firstChild) $('bigCover').replaceChildren(coverEl(meta, 'lg'));
  const [a, b] = coverColors(meta);
  $('pBg').style.background = `radial-gradient(120% 70% at 50% 0%, ${a}66, transparent 70%), radial-gradient(90% 60% at 100% 30%, ${b}55, transparent 70%)`;
  $<HTMLInputElement>('seek').max = String(Math.max(0, data.chunks.length - 1));
  if (show) {
    if (!opts.fromHistory && !playerOpen) history.pushState({ view: 'player', id }, '', `#libro-${id}`);
    showPlayer();
  }
  applyViewMode();
  renderReader(true);
  updatePlayer();
  updateMini();
}

/** La voz guardada, salvo que sea neuronal y ya no esté descargada. */
function usableVoice(): string | null {
  if (isNeural(voiceId) && !modelInstalled(voiceModel(voiceId))) return null;
  if (voiceId === COLAB_VOICE) return null;
  return voiceId;
}

function sectionAt(index: number): Section | null {
  if (!content?.sections.length) return null;
  let found: Section | null = null;
  for (const s of content.sections) {
    if (s.chunk <= index) found = s; else break;
  }
  return found;
}

function topSections(): Section[] {
  return content?.sections.filter(s => s.level === 0) ?? [];
}

function pageAt(index: number): number {
  if (!content?.pageStarts.length) return 0;
  let p = 0;
  for (let i = 0; i < content.pageStarts.length; i++) {
    if (content.pageStarts[i] <= index) p = i + 1; else break;
  }
  return p;
}

/** Segundo (a 1×) donde empieza el fragmento i. */
function timeAt(i: number): number {
  if (!content || !book) return 0;
  if (content.audio && book.duration) {
    const a = content.audio;
    if (i >= a.chunkFile.length) return book.duration;
    return (fileOffsets[a.chunkFile[i]] ?? 0) + (a.chunkStart[i] ?? 0);
  }
  return (i >= charOffsets.length ? book.totalChars : charOffsets[i]) / CHARS_PER_SEC;
}

const WINDOW_BEFORE = 12;
const WINDOW_AFTER = 60;
let windowStart = -1;
let windowEnd = -1;

function renderReader(force = false) {
  if (!content) return;
  const reader = $('reader');
  const inWindow = current >= windowStart + 3 && current <= windowEnd - 15;
  if (force || !inWindow) {
    windowStart = Math.max(0, current - WINDOW_BEFORE);
    windowEnd = Math.min(content.chunks.length - 1, current + WINDOW_AFTER);
    const sectionStarts = new Map(content.sections.map(s => [s.chunk, s]));
    const frag = document.createDocumentFragment();
    if (windowStart > 0) frag.append(h('span', { class: 'more-hint', textContent: '• • •' }));
    for (let i = windowStart; i <= windowEnd; i++) {
      const span = h('span', { class: 'c', textContent: content.chunks[i] + ' ' });
      span.dataset.i = String(i);
      if (sectionStarts.get(i)?.level === 0) span.classList.add('sec-title');
      frag.append(span);
    }
    if (windowEnd < content.chunks.length - 1) frag.append(h('span', { class: 'more-hint', textContent: '• • •' }));
    reader.replaceChildren(frag);
  }
  const marked = new Set((book?.bookmarks ?? []).map(m => m.chunk));
  reader.querySelectorAll<HTMLElement>('.c').forEach(el => {
    const i = Number(el.dataset.i);
    el.classList.toggle('marked', marked.has(i));
    el.classList.toggle('now', i === current);
    el.classList.toggle('done', i < current);
  });
  const now = reader.querySelector<HTMLElement>('.c.now');
  if (now && viewMode === 'text' && playerOpen) {
    const r = now.getBoundingClientRect();
    const box = reader.getBoundingClientRect();
    if (force || r.top < box.top + 30 || r.bottom > box.top + box.height * 0.62) {
      reader.scrollTo({ top: now.offsetTop - reader.offsetTop - box.height * 0.22, behavior: force ? 'auto' : 'smooth' });
    }
  }
  $('cSentence').textContent = content.chunks[current] ?? '';
}

let suppressClick = false;
$('reader').addEventListener('click', e => {
  if (suppressClick) { suppressClick = false; return; }
  if (window.getSelection()?.toString()) return;
  const el = (e.target as HTMLElement).closest<HTMLElement>('.c');
  if (el) void jump(Number(el.dataset.i));
});

// Doble toque en la portada: izquierda = frase anterior, derecha = siguiente.
(() => {
  const cover = $('bigCover');
  let last = 0;
  cover.addEventListener('click', e => {
    const now = Date.now();
    if (now - last > 320) { last = now; return; }
    last = 0;
    const r = cover.getBoundingClientRect();
    const back = e.clientX < r.left + r.width / 2;
    haptic();
    void jump(current + (back ? -1 : 1));
    const fx = h('div', { class: `tap-fx ${back ? 'left' : 'right'}` }, iconEl(back ? 'rewind' : 'forward', 34));
    cover.append(fx);
    setTimeout(() => fx.remove(), 650);
  });
})();

function voiceLabel(): string {
  if (content?.audio) return content.audio.voice;
  return voiceTitle(usableVoice()) ?? 'Sistema';
}

function updatePlayer() {
  if (!book || !content) return;
  const total = content.chunks.length;
  const pct = total > 1 ? (current / (total - 1)) * 100 : 0;
  const seek = $<HTMLInputElement>('seek');
  seek.value = String(current);
  seek.style.setProperty('--p', `${pct}%`);
  const full = book.duration ?? book.totalChars / CHARS_PER_SEC;
  const at = timeAt(current);
  $('tElapsed').textContent = clock(at / rate);
  $('tRemaining').textContent = '-' + clock((full - at) / rate);

  const tops = topSections();
  const chIdx = tops.filter(s => s.chunk <= current).length;
  const next = tops.find(s => s.chunk > current);
  const chLeft = ((next ? timeAt(next.chunk) : full) - at) / rate;
  $('tChapter').textContent = tops.length
    ? `Cap. ${Math.max(1, chIdx)} de ${tops.length} · ${chLeft < 60 ? '<1' : Math.round(chLeft / 60)} min`
    : `${Math.round(pct)}%`;

  const sec = sectionAt(current);
  const page = pageAt(current);
  const where = [sec?.title, page ? `pág. ${page}` : ''].filter(Boolean).join(' · ');
  $('pSection').textContent = where || `${Math.round(pct)}% escuchado`;
  $('cSection').textContent = where || (content.audio ? content.audio.voice : '');

  const playBtn = $('btnPlay');
  playBtn.replaceChildren(iconEl(playing ? 'pause' : 'play', 32));
  playBtn.ariaLabel = playing ? 'Pausar' : 'Reproducir';
  playBtn.classList.toggle('buffering', playing && buffering);
  $('player').classList.toggle('is-playing', playing);

  $('rateLabel').textContent = `${+rate.toFixed(2)}×`;
  $('voiceLabel').textContent = voiceLabel();
  const marked = markAt(current) >= 0;
  $('btnMark').classList.toggle('on', marked);
  $('btnMark').replaceChildren(iconEl(marked ? 'bookmarkOn' : 'bookmark', 22));
  $('sleepLabel').textContent = sleepLabel || 'Dormir';
  $('btnSleep').classList.toggle('on', !!sleepLabel);
  $<HTMLButtonElement>('btnPrevChapter').disabled = !tops.length;
  $<HTMLButtonElement>('btnNextChapter').disabled = !next;
}

function applyViewMode() {
  const cover = viewMode === 'cover';
  $('coverMode').hidden = !cover;
  $('reader').hidden = cover;
  $('player').classList.toggle('mode-cover', cover);
  $('player').classList.toggle('mode-text', !cover);
  document.querySelectorAll<HTMLElement>('.seg button[data-mode]').forEach(b => b.classList.toggle('on', b.dataset.mode === viewMode));
}
document.querySelectorAll<HTMLElement>('.seg button[data-mode]').forEach(b => b.addEventListener('click', () => {
  viewMode = b.dataset.mode as 'text' | 'cover';
  void setSetting('viewMode', viewMode);
  applyViewMode();
  renderReader(true);
}));

let saveTimer: ReturnType<typeof setTimeout> | null = null;
function savePosition() {
  if (!book) return;
  book.position = current;
  if (current >= book.totalChunks - 1 && !playing) book.finished = true;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { if (book) void saveBook(book); }, 400);
}

async function jump(index: number) {
  if (!content) return;
  current = Math.max(0, Math.min(content.chunks.length - 1, index));
  await engine.seek(current);
  renderReader();
  updatePlayer();
  updateMini();
  savePosition();
}

async function togglePlay() {
  if (!book) return;
  try {
    if (playing) await engine.pause();
    else {
      if (book.finished && current >= book.totalChunks - 1) { book.finished = false; await jump(0); }
      if (pausedAt && Date.now() - pausedAt > 10 * 60_000 && current > 0) await jump(current - 1);
      pausedAt = 0;
      if (!content?.audio && isNeural(voiceId) && !modelInstalled(voiceModel(voiceId))) toast('La voz natural no está descargada; uso la del sistema.');
      await engine.play();
    }
  } catch (err) {
    toast(`Error: ${(err as Error).message ?? err}`);
  }
}

function jumpChapter(dir: -1 | 1) {
  const tops = topSections();
  if (!tops.length) return;
  if (dir > 0) {
    const next = tops.find(s => s.chunk > current);
    if (next) void jump(next.chunk);
  } else {
    // Si ya avanzó un poco en el capítulo, vuelve a su inicio; si no, al anterior.
    const before = tops.filter(s => s.chunk <= current);
    const cur = before[before.length - 1];
    const target = cur && current - cur.chunk > 2 ? cur : before[before.length - 2] ?? cur;
    void jump(target ? target.chunk : 0);
  }
}

$('btnPlay').addEventListener('click', () => { haptic(); void togglePlay(); });
$('btnBackSentence').addEventListener('click', () => jump(current - 1));
$('btnFwdSentence').addEventListener('click', () => jump(current + 1));
$('btnPrevChapter').addEventListener('click', () => jumpChapter(-1));
$('btnNextChapter').addEventListener('click', () => jumpChapter(1));
const seekEl = $<HTMLInputElement>('seek');
seekEl.addEventListener('input', () => {
  const i = Number(seekEl.value);
  const total = content?.chunks.length ?? 1;
  seekEl.style.setProperty('--p', `${(i / Math.max(1, total - 1)) * 100}%`);
  $('tElapsed').textContent = clock(timeAt(i) / rate);
  const sec = sectionAt(i);
  if (sec) { $('pSection').textContent = sec.title; $('cSection').textContent = sec.title; }
});
seekEl.addEventListener('change', () => jump(Number(seekEl.value)));
$('btnBack').addEventListener('click', () => history.back());

// Deslizar hacia abajo para cerrar el reproductor.
(() => {
  const p = $('player');
  let startY = 0;
  let dy = 0;
  let active = false;
  const startOn = (el: HTMLElement) => {
    el.addEventListener('pointerdown', e => {
      if ((e.target as HTMLElement).closest('button, input')) return;
      active = true;
      startY = e.clientY;
      dy = 0;
    });
  };
  startOn($('pHead'));
  startOn($('coverMode'));
  window.addEventListener('pointermove', e => {
    if (!active) return;
    dy = Math.max(0, e.clientY - startY);
    if (dy > 6) {
      p.classList.add('dragging');
      p.style.transform = `translateY(${dy}px)`;
    }
  });
  const end = () => {
    if (!active) return;
    active = false;
    p.classList.remove('dragging');
    p.style.transform = '';
    if (dy > 110) history.back();
  };
  window.addEventListener('pointerup', end);
  window.addEventListener('pointercancel', end);
})();

// ─────────────────────────── hojas ───────────────────────────
let sheetOpen = false;
let sheetKind = '';
let ignoreNextPop = false;

function openSheet(...children: Node[]) {
  $('sheetBody').replaceChildren(...children);
  $('sheet').hidden = false;
  $('scrim').hidden = false;
  $('sheet').scrollTop = 0;
  if (!sheetOpen) history.pushState({ ...(history.state || {}), sheet: true }, '');
  sheetOpen = true;
  sheetKind = '';
}
function closeSheet(fromHistory = false) {
  if (!sheetOpen) return;
  sheetOpen = false;
  sheetKind = '';
  $('sheet').hidden = true;
  $('scrim').hidden = true;
  if (!fromHistory) {
    ignoreNextPop = true;
    history.back();
  }
}
$('scrim').addEventListener('click', () => closeSheet());

window.addEventListener('popstate', async e => {
  if (ignoreNextPop) { ignoreNextPop = false; return; }
  if (sheetOpen) { closeSheet(true); return; }
  const st = e.state as { view?: string; id?: string; tab?: Tab } | null;
  if (st?.view === 'player' && st.id) {
    if (book?.id === st.id && playerOpen) return;
    await openBook(st.id, { fromHistory: true });
    return;
  }
  if (playerOpen) hidePlayer();
  const t = st?.tab ?? 'home';
  if (t !== tab) setTab(t, false);
});

// Capítulos y páginas
$('btnChapters').addEventListener('click', () => openContents('chapters'));
$('btnMark').addEventListener('click', () => addBookmark());

// Mantener presionada una frase del texto la marca.
(() => {
  const reader = $('reader');
  let timer: ReturnType<typeof setTimeout> | null = null;
  let x = 0, y = 0;
  const cancel = () => { if (timer) clearTimeout(timer); timer = null; };
  reader.addEventListener('pointerdown', e => {
    const el = (e.target as HTMLElement).closest<HTMLElement>('.c');
    if (!el) return;
    x = e.clientX; y = e.clientY;
    cancel();
    timer = setTimeout(() => {
      timer = null;
      suppressClick = true;
      addBookmark(Number(el.dataset.i));
    }, 550);
  });
  reader.addEventListener('pointermove', e => { if (Math.hypot(e.clientX - x, e.clientY - y) > 10) cancel(); });
  reader.addEventListener('pointerup', cancel);
  reader.addEventListener('pointercancel', cancel);
  reader.addEventListener('contextmenu', e => { if ((e.target as HTMLElement).closest('.c')) e.preventDefault(); });
})();

function markAt(index: number): number {
  return (book?.bookmarks ?? []).findIndex(m => Math.abs(m.chunk - index) <= 0);
}

function addBookmark(index = current) {
  if (!book || !content) return;
  haptic();
  const marks = (book.bookmarks ??= []);
  const existing = markAt(index);
  if (existing >= 0) { openContents('marks'); return; }
  marks.push({ chunk: index, at: Date.now() });
  marks.sort((x, y) => x.chunk - y.chunk);
  void saveBook(book);
  updatePlayer();
  renderReader();
  toast('Marcador guardado');
}

function chapterSummary(): Node | null {
  if (!content || !book) return null;
  const tops = topSections();
  const total = timeAt(content.chunks.length);
  const left = Math.max(0, total - timeAt(current)) / rate;
  const boxes: Node[] = [];
  if (tops.length) {
    const before = tops.filter(s => s.chunk <= current);
    const cur = before[before.length - 1];
    const nextStart = tops.find(s => s.chunk > current)?.chunk ?? content.chunks.length;
    const startT = timeAt(cur ? cur.chunk : 0);
    const len = Math.max(1, timeAt(nextStart) - startT);
    const pct = Math.min(100, ((timeAt(current) - startT) / len) * 100);
    const chLeft = Math.max(0, timeAt(nextStart) - timeAt(current)) / rate;
    boxes.push(h('div', {},
      h('b', { textContent: `${Math.max(1, before.length)} de ${tops.length}` }),
      h('span', { textContent: `Capítulo · quedan ${humanDuration(chLeft)}` }),
      h('div', { class: 'ch-bar' }, h('i', { style: `width:${pct.toFixed(1)}%` } as never)),
    ));
  }
  const pctBook = (timeAt(current) / Math.max(1, total)) * 100;
  boxes.push(h('div', {},
    h('b', { textContent: `${Math.round(pctBook)}%` }),
    h('span', { textContent: `Libro · quedan ${humanDuration(left)}` }),
    h('div', { class: 'ch-bar' }, h('i', { style: `width:${pctBook.toFixed(1)}%` } as never)),
  ));
  return h('div', { class: 'ch-summary' }, ...boxes);
}

function openContents(tab: 'chapters' | 'marks') {
  if (!content || !book) return;
  const body = h('div', {});
  const marksCount = book.bookmarks?.length ?? 0;
  const tabs = h('div', { class: 'seg sheet-tabs', role: 'tablist' },
    btn(tab === 'chapters' ? 'on' : '', ['Capítulos'], () => openContents('chapters')),
    btn(tab === 'marks' ? 'on' : '', [marksCount ? `Marcadores · ${marksCount}` : 'Marcadores'], () => openContents('marks')),
  );
  if (tab === 'chapters') fillChapters(body); else fillMarks(body);
  openSheet(h('h3', { textContent: book.title }), chapterSummary() ?? h('div', {}), tabs, body);
  if (tab === 'chapters') setTimeout(() => body.querySelector('.active')?.scrollIntoView({ block: 'center' }), 60);
}

function fillChapters(body: HTMLElement) {
  if (!content || !book) return;
  if (content.pageStarts.length) {
    const input = h('input', { type: 'number', min: '1', max: String(book.pageCount), placeholder: `Ir a la página (1–${book.pageCount})`, inputMode: 'numeric' });
    const go = btn('btn primary', ['Ir'], () => {
      const p = Number(input.value);
      if (p >= 1 && p <= book!.pageCount) { closeSheet(); void jump(content!.pageStarts[p - 1]); }
      else toast(`Escribe una página entre 1 y ${book!.pageCount}`);
    });
    input.addEventListener('keydown', e => { if (e.key === 'Enter') go.click(); });
    body.append(h('div', { class: 'row', style: 'margin-top:.6rem' } as never, input, go));
  }
  if (!content.sections.length) {
    body.append(h('p', { class: 'hint', textContent: 'Este documento no trae índice de capítulos. Puedes saltar por página, buscar una palabra o poner marcadores.' }));
    return;
  }
  const cur = sectionAt(current);
  const list = h('ul', { class: 'list' });
  let n = 0;
  content.sections.forEach((s, idx) => {
    const nextStart = content!.sections[idx + 1]?.chunk ?? content!.chunks.length;
    const mins = Math.max(1, Math.round((timeAt(nextStart) - timeAt(s.chunk)) / rate / 60));
    const meta = content!.pageStarts.length ? `pág. ${pageAt(s.chunk)}` : `${mins} min`;
    const played = nextStart <= current;
    const b = btn(`item level-${s.level}${s === cur ? ' active' : ''}${played ? ' played' : ''}`, [
      s.level === 0 ? h('span', { class: 'ch-num', textContent: String(++n) }) : null,
      h('span', { class: 'grow', textContent: s.title }),
      played ? iconEl('check', 18) : h('span', { class: 'meta', textContent: meta }),
    ], () => { closeSheet(); void jump(s.chunk); });
    list.append(h('li', {}, b));
  });
  body.append(list);
}

function fillMarks(body: HTMLElement) {
  if (!content || !book) return;
  const marks = book.bookmarks ?? [];
  const addBtn = markAt(current) < 0
    ? btn('btn ghost block', [iconEl('bookmark', 18), 'Marcar este punto'], () => { addBookmark(); openContents('marks'); })
    : null;
  if (!marks.length) {
    body.append(h('div', { class: 'empty-mini' }, iconEl('bookmark', 30),
      h('p', { textContent: 'Toca el marcador arriba del reproductor para guardar una parte que te guste y volver a ella cuando quieras.' })));
    if (addBtn) body.append(addBtn);
    return;
  }
  if (addBtn) body.append(h('div', { style: 'margin:.2rem 0 .5rem' } as never, addBtn));
  const list = h('ul', { class: 'list' });
  marks.forEach((m, i) => {
    const sec = sectionAt(m.chunk);
    const where = content!.pageStarts.length ? `pág. ${pageAt(m.chunk)}` : clock(timeAt(m.chunk) / rate);
    const text = content!.chunks[m.chunk] ?? '';
    const go = btn(`item${m.chunk === current ? ' active' : ''}`, [
      h('span', { class: 'grow' },
        h('span', { class: 'mark-time', textContent: `${where}${sec ? ' · ' + sec.title : ''}` }),
        m.note ? h('span', { class: 'mark-note', textContent: m.note }) : null,
        h('span', { class: 'mark-text', textContent: text }),
      ),
    ], () => { closeSheet(); void jump(m.chunk); });
    const note = btn('icon-btn', [iconEl('text', 20)], () => {
      const area = h('textarea', { rows: 3, placeholder: 'Por qué te gustó esta parte…', value: m.note ?? '' } as never) as HTMLTextAreaElement;
      area.className = 'note-area';
      openSheet(
        h('h3', { textContent: 'Nota del marcador' }),
        h('p', { class: 'hint', textContent: text.slice(0, 140) + (text.length > 140 ? '…' : '') }),
        area,
        h('div', { style: 'height:.7rem' } as never),
        btn('btn primary block', ['Guardar'], () => {
          m.note = area.value.trim() || undefined;
          void saveBook(book!);
          openContents('marks');
        }),
      );
      setTimeout(() => area.focus(), 120);
    });
    note.setAttribute('aria-label', 'Escribir nota');
    const del = btn('icon-btn', [iconEl('trash', 20)], () => {
      marks.splice(i, 1);
      void saveBook(book!);
      updatePlayer();
      renderReader();
      toast('Marcador borrado');
      openContents('marks');
    });
    del.setAttribute('aria-label', 'Borrar marcador');
    list.append(h('li', { class: 'mark-item' }, go, note, del));
  });
  body.append(list);
}

// Velocidad
function openRateSheet() {
  const big = h('p', { class: 'rate-big' });
  const grid = h('div', { class: 'opt-grid' });
  const presets = [0.8, 1, 1.15, 1.25, 1.5, 2];
  const set = async (r: number) => {
    rate = Math.round(Math.max(0.5, Math.min(2.5, r)) * 100) / 100;
    await setSetting('rate', rate);
    await engine.setRate(rate);
    paint();
    updatePlayer();
    if (tab === 'settings') void renderSettings();
  };
  const paint = () => {
    big.textContent = `${+rate.toFixed(2)}×`;
    grid.replaceChildren(...presets.map(r => btn(`opt${Math.abs(r - rate) < 0.001 ? ' on' : ''}`, [`${r}×`], () => void set(r))));
  };
  paint();
  openSheet(
    h('h3', { textContent: 'Velocidad' }),
    big,
    h('div', { class: 'rate-row' },
      btn('icon-btn', ['−'], () => void set(rate - 0.05), 'Más lento'),
      h('p', { class: 'hint grow', style: 'text-align:center;margin:0' } as never, 'La voz natural y la grabada mantienen el tono al acelerar.'),
      btn('icon-btn', ['+'], () => void set(rate + 0.05), 'Más rápido'),
    ),
    grid,
  );
}
$('btnRate').addEventListener('click', openRateSheet);

// Letra
$('btnFont').addEventListener('click', () => {
  const build = (): Node[] => [
    h('h3', { textContent: 'Letra y tema' }),
    h('h4', { textContent: 'Tamaño y tipo de letra' }),
    h('div', { class: 'setting-block', style: 'padding:0' } as never, ...textControls(() => { renderReader(true); })),
    h('h4', { textContent: 'Tema' }),
    themePicker(() => { $('sheetBody').replaceChildren(...build()); }),
  ];
  openSheet(...build());
  if (viewMode === 'cover') { viewMode = 'text'; applyViewMode(); renderReader(true); }
});

// Voces
let systemVoices: VoiceInfo[] = [];

async function chooseVoice(id: string | null, announce = true) {
  voiceId = id;
  await setSetting('voiceId', id);
  await engine.setVoice(usableVoice());
  updatePlayer();
  if (announce) toast(`Voz: ${voiceTitle(usableVoice()) ?? 'del sistema'}`);
  if (tab === 'settings') void renderSettings();
}

const AVATAR_F = 'linear-gradient(135deg,#ff8a7a,#c2408f)';
const AVATAR_M = 'linear-gradient(135deg,#5aa9f7,#3a3fa8)';
const AVATAR_S = 'linear-gradient(135deg,#8a8696,#55525f)';

function voiceRow(id: string, name: string, sub: string, initial: string, bg: string, previewText: string) {
  const active = usableVoice() === id || (!usableVoice() && id === '__system_default__');
  const avatar = h('span', { class: 'voice-avatar', textContent: initial });
  avatar.style.background = bg;
  const row = h('div', { class: `voice-row${active ? ' active' : ''}`, role: 'button' },
    avatar,
    h('span', { class: 'grow' }, h('strong', { textContent: name }), h('span', { textContent: sub })),
    btn('icon-btn', [iconEl('play', 18)], e => {
      e.stopPropagation();
      void engine.preview(id === '__system_default__' ? null : id, previewText);
      if (playing) playing = false;
      updatePlayer();
    }, `Escuchar a ${name}`),
  );
  row.addEventListener('click', async () => {
    await chooseVoice(id === '__system_default__' ? null : id);
    refreshVoiceSheet();
  });
  return row;
}

function buildVoiceSheet(): Node[] {
  const nodes: Node[] = [h('h3', { textContent: 'Voz' })];

  // Tu voz: primero, porque es la que más importa.
  nodes.push(h('h4', { textContent: 'Tu voz' }));
  const ownId = neuralVoiceId(0, OWN_MODEL);
  if (ownInstalled()) {
    const name = server?.voz && server.voz !== 'Tu voz' ? server.voz : 'Tu voz';
    const row = voiceRow(ownId, name, 'Tu propia voz · sin internet', name[0] ?? 'T', 'linear-gradient(135deg,#9b5cf6,#5b2bb5)', 'Hola. Así sueno leyendo tus libros, con mi propia voz.');
    row.append(btn('icon-btn', [iconEl('gear', 18)], e => { e.stopPropagation(); openOwnVoiceSheet(); }, 'Ajustes de tu voz'));
    nodes.push(h('div', { class: 'list' }, row));
  } else {
    nodes.push(h('div', { class: 'dl-card' },
      h('p', { textContent: serverInfo?.celular ? 'Tu voz está lista para descargar al celular.' : 'Escucha tus libros con tu propia voz: sube una nota de voz y tu servidor la aprende.' }),
      btn('btn primary sm', [iconEl('wand', 16), serverInfo?.celular ? 'Descargar mi voz' : 'Empezar'], () => serverInfo?.celular ? void downloadOwnVoice() : openOwnVoiceSheet())));
  }
  if (book && book.format !== 'audio') {
    const j = jobs.find(x => x.id === book!.id);
    nodes.push(j ? h('p', { class: 'hint', data: { job: j.id }, textContent: jobText(j) } as never)
      : btn('btn ghost block', [iconEl('headphones', 18), 'Grabar este libro con mi voz HD'], () => { closeSheet(); void recordWithMyVoice(book!); }));
  }

  if (neural.available) {
    nodes.push(h('h4', { textContent: 'Acento latino · sin internet' }));
    const list = h('div', { class: 'list' });
    for (const v of LATAM_VOICES) {
      const st = latam[v.model];
      const id = neuralVoiceId(0, v.model);
      const sample = `Hola, soy ${v.name}. Leo tus libros con acento latino, sin internet.`;
      if (st?.installed) {
        const row = voiceRow(id, v.name, `${v.gender === 'F' ? 'Mujer' : 'Hombre'} · México · natural`, v.name[0], v.gender === 'F' ? AVATAR_F : AVATAR_M, sample);
        row.append(btn('icon-btn', [iconEl('trash', 18)], e => { e.stopPropagation(); void removeLatam(v.model); }, `Borrar a ${v.name}`));
        list.append(row);
      } else if (st?.downloading) {
        list.append(h('div', { class: 'dl-card' }, h('p', { textContent: `${v.name} · ${v.gender === 'F' ? 'mujer' : 'hombre'}, acento mexicano` }), downloadProgressEl()));
      } else {
        const avatar = h('span', { class: 'voice-avatar', textContent: v.name[0] });
        avatar.style.background = v.gender === 'F' ? AVATAR_F : AVATAR_M;
        list.append(h('div', { class: 'voice-row' }, avatar,
          h('span', { class: 'grow' }, h('strong', { textContent: v.name }), h('span', { textContent: `${v.gender === 'F' ? 'Mujer' : 'Hombre'} · México · ${v.sizeMb} MB` })),
          btn('btn primary sm', [iconEl('download', 16), 'Bajar'], () => void startLatamDownload(v.model)),
        ));
      }
    }
    nodes.push(list, h('p', { class: 'hint', textContent: 'Suenan latinas de verdad (seseo, sin la “z” de España). Cada voz se descarga una vez y funciona sin internet.' }));

    nodes.push(h('h4', { textContent: 'Voces naturales · sin internet' }));
    if (!neural.installed) {
      const mb = Math.round(neural.sizeBytes / 1048576);
      nodes.push(h('div', { class: 'dl-card' },
        h('p', { textContent: `10 voces neuronales más expresivas (acento neutro) que suenan humanas. Se generan dentro de tu celular, sin internet y gratis. Se descargan una sola vez (${mb} MB, mejor con wifi).` }),
        neural.downloading ? downloadProgressEl() : btn('btn primary block', [iconEl('download', 18), 'Descargar voces naturales'], () => startDownload()),
      ));
    } else {
      const list = h('div', { class: 'list' });
      for (const v of NEURAL_VOICES) {
        list.append(voiceRow(neuralVoiceId(v.sid), v.name, v.gender === 'F' ? 'Mujer · natural' : 'Hombre · natural',
          v.name[0], v.gender === 'F' ? AVATAR_F : AVATAR_M, `Hola, soy ${v.name}. Así sonaría tu documento conmigo.`));
      }
      nodes.push(list);
      nodes.push(h('h4', { textContent: 'Calidad de la voz natural' }));
      const grid = h('div', { class: 'opt-grid' });
      for (const [label, steps] of [['Rápida', 4], ['Normal', 6], ['Máxima', 10]] as const) {
        grid.append(btn(`opt${quality === steps ? ' on' : ''}`, [label], async () => {
          quality = steps;
          await setSetting('quality', steps);
          await engine.setQuality(steps);
          refreshVoiceSheet();
        }));
      }
      nodes.push(grid, h('p', { class: 'hint', textContent: 'Si la lectura se queda “pensando” entre frases, usa Rápida. Máxima suena un poco mejor pero gasta más batería.' }));
    }
  }

  nodes.push(h('h4', { textContent: neural.available ? 'Voces del sistema' : 'Voces' }));
  const sys = h('div', { class: 'list' });
  sys.append(voiceRow('__system_default__', 'Automática', 'La voz en español del sistema', 'A', AVATAR_S, 'Hola, así sueno leyendo tus documentos.'));
  for (const v of systemVoices.slice(0, 12)) {
    sys.append(voiceRow(v.id, v.name, `${isLatam(v) ? 'Acento latino · ' : ''}${v.quality >= 80 ? 'Alta calidad' : v.quality >= 60 ? 'Calidad media' : 'Básica'}${v.network ? ' · requiere internet' : ''}`,
      v.name.replace(/^Español\s*/, '')[0] ?? 'V', AVATAR_S, 'Hola, así sueno leyendo tus documentos.'));
  }
  nodes.push(sys);

  if (engine.openVoiceSettings) nodes.push(btn('link-btn', ['Abrir ajustes de voz de Android'], () => engine.openVoiceSettings!()));
  return nodes;
}

function refreshVoiceSheet() {
  if (sheetOpen && sheetKind === 'voice') $('sheetBody').replaceChildren(...buildVoiceSheet());
  updatePlayer();
}

async function openVoiceSheet() {
  systemVoices = sortVoices(await engine.voices().catch(() => []));
  await refreshModels();
  openSheet(...buildVoiceSheet());
  sheetKind = 'voice';
}

$('btnVoice').addEventListener('click', async () => {
  if (content?.audio) {
    toast(`Este audiolibro ya viene grabado con «${content.audio.voice}».`, 5000);
    return;
  }
  await openVoiceSheet();
});

// Temporizador para dormir y sonido de fondo
let sleepSmooth = true;
const AMBIENTS: [string, string][] = [['', 'Ninguno'], ['lluvia', 'Lluvia'], ['fogata', 'Fogata'], ['olas', 'Olas del mar'], ['ruido', 'Ruido suave']];
let ambientKind = '';
let ambientVol = 0.25;

function openAmbientSheet() {
  const grid = h('div', { class: 'opt-grid' });
  for (const [k, label] of AMBIENTS) {
    grid.append(btn(`opt${ambientKind === k ? ' on' : ''}`, [label], async () => {
      ambientKind = k;
      await setSetting('ambient', k);
      await engine.setAmbient?.(k, ambientVol);
      openAmbientSheet();
    }));
  }
  const slider = h('input', { type: 'range', min: '0.05', max: '0.6', step: '0.05', value: String(ambientVol) } as never) as HTMLInputElement;
  const paint = () => slider.style.setProperty('--p', `${((+slider.value - 0.05) / 0.55) * 100}%`);
  paint();
  slider.addEventListener('input', () => { paint(); ambientVol = +slider.value; void engine.setAmbient?.(ambientKind, ambientVol); });
  slider.addEventListener('change', () => void setSetting('ambientVol', ambientVol));
  const nodes: Node[] = [
    h('h3', { textContent: 'Sonido de fondo' }),
    h('p', { class: 'hint', textContent: 'Suena bajito debajo de la voz mientras escuchas, y se apaga al pausar.' }),
    grid,
  ];
  if (ambientKind) nodes.push(h('div', { class: 'setting-block' }, h('strong', { textContent: 'Volumen del fondo' }), slider));
  openSheet(...nodes);
}

function nextSectionStart(index: number): number {
  const s = topSections().find(x => x.chunk > index);
  return s ? s.chunk : -1;
}

$('btnSleep').addEventListener('click', () => {
  const grid = h('div', { class: 'opt-grid' });
  const set = async (label: string, minutes: number, endOfChapter = false) => {
    await engine.setSleepTimer(minutes, sleepSmooth);
    await engine.setStopAt(endOfChapter ? nextSectionStart(current) : -1);
    sleepLabel = label;
    sleepEndsAt = minutes ? Date.now() + minutes * 60_000 : 0;
    if (sleepTick) clearInterval(sleepTick);
    sleepTick = null;
    if (minutes) {
      sleepTick = setInterval(() => {
        const left = Math.max(0, Math.ceil((sleepEndsAt - Date.now()) / 60_000));
        sleepLabel = left ? `${left} min` : '';
        if (!left && sleepTick) { clearInterval(sleepTick); sleepTick = null; }
        updatePlayer();
      }, 20_000);
    }
    closeSheet();
    updatePlayer();
    if (label) toast(endOfChapter ? 'Se detendrá al terminar el capítulo' : `Se detendrá en ${minutes} min`);
  };
  for (const m of [5, 10, 15, 30, 45, 60]) grid.append(btn(`opt${sleepLabel === `${m} min` ? ' on' : ''}`, [`${m} min`], () => set(`${m} min`, m)));
  const nodes: Node[] = [h('h3', { textContent: 'Temporizador' }), h('p', { class: 'hint', textContent: 'Para dormirte escuchando sin perder el lugar.' }), grid];
  if (nextSectionStart(current) > 0) nodes.push(h('div', { style: 'height:.6rem' } as never), btn('btn ghost block', ['Al terminar este capítulo'], () => set('Fin cap.', 0, true)));
  if (sleepLabel) nodes.push(h('div', { style: 'height:.5rem' } as never), btn('btn danger block', ['Desactivar'], () => set('', 0)));
  const smooth = btn(`toggle-row${sleepSmooth ? ' on' : ''}`, [h('span', { class: 'grow', textContent: 'Bajar el volumen poco a poco al final' }), h('span', { class: 'switch' })], async () => {
    sleepSmooth = !sleepSmooth;
    smooth.classList.toggle('on', sleepSmooth);
    await setSetting('sleepSmooth', sleepSmooth);
  });
  nodes.push(h('div', { style: 'height:.8rem' } as never), smooth);
  if (engine.setAmbient) nodes.push(btn('btn ghost block', [iconEl('moon', 18), `Sonido de fondo: ${AMBIENTS.find(a => a[0] === ambientKind)?.[1] ?? 'ninguno'}`], () => openAmbientSheet()));
  openSheet(...nodes);
});

// Búsqueda
$('btnSearch').addEventListener('click', () => {
  if (!content) return;
  const input = h('input', { type: 'search', placeholder: 'Palabra o frase…', enterKeyHint: 'search' });
  const results = h('ul', { class: 'list' });
  const info = h('p', { class: 'hint' });
  const run = () => {
    const q = norm(input.value.trim());
    results.replaceChildren();
    if (q.length < 2) { info.textContent = ''; return; }
    const hits: number[] = [];
    content!.chunks.forEach((c, i) => { if (norm(c).includes(q)) hits.push(i); });
    info.textContent = hits.length ? `${hits.length} resultado${hits.length > 1 ? 's' : ''}` : 'Sin resultados.';
    for (const i of hits.slice(0, 80)) {
      const text = content!.chunks[i];
      const pos = norm(text).indexOf(q);
      const b = btn('item', [
        h('span', { class: 'grow' },
          '…' + text.slice(Math.max(0, pos - 40), pos),
          h('mark', { textContent: text.slice(pos, pos + q.length) }),
          text.slice(pos + q.length, pos + q.length + 60) + '…',
        ),
        h('span', { class: 'meta', textContent: content!.pageStarts.length ? `pág. ${pageAt(i)}` : clock(timeAt(i) / rate) }),
      ], () => { closeSheet(); void jump(i); });
      results.append(h('li', {}, b));
    }
  };
  let t: ReturnType<typeof setTimeout>;
  input.addEventListener('input', () => { clearTimeout(t); t = setTimeout(run, 250); });
  openSheet(h('h3', { textContent: 'Buscar en el libro' }), h('div', { class: 'row', style: 'margin-top:.6rem' } as never, input), info, results);
  setTimeout(() => input.focus(), 120);
});

// ─────────────────────────── eventos del motor ───────────────────────────
function attachEngine() {
  engine.on(e => {
    if (e.type === 'progress') {
      tickListening(playing);
      if (!content) return;
      current = e.index;
      renderReader();
      updatePlayer();
      updateMini();
      savePosition();
    } else if (e.type === 'buffering') {
      buffering = e.buffering;
      updatePlayer();
    } else if (e.type === 'prefetch') {
      // (guardado de la voz en vivo: ya no se usa)
    } else if (e.type === 'download') {
      dlProgress = e.total ? e.done / e.total : 0;
      updateDownloadUI();
    } else {
      tickListening(playing);
      playing = e.playing;
      tickListening(playing);
      if (!playing) { buffering = false; pausedAt = Date.now(); }
      if (e.reason === 'ended') {
        if (book) { book.finished = true; void saveBook(book); }
        const next = book ? nextInSeries(book, books) : null;
        if (next) {
          openSheet(
            h('h3', { textContent: '¡Terminaste este volumen!' }),
            h('p', { class: 'hint', textContent: 'El siguiente de la serie ya está en tu biblioteca.' }),
            h('div', { class: 'sheet-book' }, coverEl(next, 'md'), h('div', {}, h('strong', { textContent: next.title }), h('p', { class: 'meta', textContent: bookStatus(next) }))),
            btn('btn primary block', [iconEl('play', 18), 'Escuchar el siguiente'], async () => { closeSheet(); await openBook(next.id); await togglePlay(); }),
          );
        } else toast('Terminaste el libro');
      }
      else if (e.reason === 'sleep') { toast('Pausado por el temporizador'); sleepLabel = ''; }
      else if (e.reason === 'focus') toast('Pausado: otra app está usando el audio');
      else if (e.reason === 'noisy') toast('Pausado: se desconectaron los audífonos');
      else if (e.reason === 'error' && e.message) toast(e.message, 5000);
      updatePlayer();
      updateMini();
      savePosition();
      if (!playerOpen && tab === 'home') renderHome();
    }
  });
  // Mientras suena, suma el tiempo aunque la frase sea larga.
  setInterval(() => { if (playing) tickListening(true); }, 15_000);
}

// Al volver a la app, sincroniza con el servicio (pudo avanzar con la pantalla apagada).
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible' || !book || !engine) return;
  const st = await engine.state();
  if (st.bookId === book.id) {
    current = st.index;
    playing = st.playing;
    renderReader(true);
    updatePlayer();
    updateMini();
    savePosition();
  }
});

// ─────────────────────────── arranque ───────────────────────────
async function start() {
  hydrateIcons();
  rate = await getSetting('rate', 1);
  voiceId = await getSetting<string | null>('voiceId', null);
  quality = await getSetting('quality', 6);
  viewMode = await getSetting<'text' | 'cover'>('viewMode', 'cover');
  bannerDismissed = await getSetting('bannerDismissed', false);
  sleepSmooth = await getSetting('sleepSmooth', true);
  ambientKind = await getSetting('ambient', '');
  ambientVol = await getSetting('ambientVol', 0.25);
  pronRules = await getSetting<PronRule[]>('lexicon', []);
  setLexicon(pronRules);
  serverCode = await getSetting('colabTopic', '');
  if (!serverCode) { serverCode = randomTopic(); await setSetting('colabTopic', serverCode); }
  server = await getSetting<HomeServer | null>('server', null);
  ownHash = await getSetting('ownHash', '');
  theme = await getSetting<Theme>('theme', 'system');
  readerSize = await getSetting('readerSize', 1.2);
  readerFont = await getSetting<'serif' | 'sans'>('readerFont', 'serif');
  libFilter = await getSetting<Filter>('libFilter', 'all');
  libSort = await getSetting<Sort>('libSort', 'recent');
  libLayout = await getSetting<'grid' | 'rows'>('libLayout', 'grid');
  applyAppearance();
  await loadStats();
  try {
    engine = await createEngine();
  } catch (err) {
    toast((err as Error).message, 8000);
    return;
  }
  attachEngine();
  if (engine.kind === 'native') {
    const { ocrImage } = await import('./tts/native');
    setOcr(ocrImage);
  } else if (import.meta.env.VITE_TEST_OCR) {
    (window as unknown as { __setOcr: typeof setOcr }).__setOcr = setOcr; // solo para pruebas automáticas
  }
  await refreshModels();
  if (neural.installed) await engine.setQuality(quality);
  if (server) await engine.setServer?.(server.url, server.key);
  void findServer();

  const st = await engine.state();
  const routeId = location.hash.match(/^#(?:\/libro\/|libro-)(.+)$/)?.[1];
  history.replaceState({ view: 'tab', tab: 'home' }, '', location.pathname);
  books = await listBooks();
  setTab('home', false);
  const target = routeId || (st.playing ? st.bookId : null);
  if (target) await openBook(target);
  else {
    // Deja listo el último libro en el mini reproductor.
    const last = books.find(inProgress);
    if (last) await openBook(last.id, { show: false });
  }
  await listenIncomingFiles();
}

/** «Abrir con Audiolibro» desde Drive o Descargas: importa el archivo y lo abre listo para escuchar. */
async function listenIncomingFiles() {
  if (!Capacitor.isNativePlatform()) return;
  const { incomingFiles } = await import('./tts/native');
  let queue = Promise.resolve();
  await incomingFiles.listen(d => {
    queue = queue.then(async () => {
      if (d.text) { await importText(d.text, d.name); return; }
      if (d.images) {
        try {
          const blobs = await Promise.all(d.images.map(async p => (await fetch(Capacitor.convertFileSrc(p))).blob()));
          await importPhotos(blobs);
        } finally {
          await incomingFiles.release().catch(() => {});
        }
        return;
      }
      if (d.error || !d.path) {
        toast(`No pude recibir el archivo: ${d.error ?? 'llegó vacío'}`, 7000);
        return;
      }
      try {
        // El plugin lo copió a la caché; se lee por el servidor local de Capacitor sin pasar por base64.
        const res = await fetch(Capacitor.convertFileSrc(d.path));
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const blob = await res.blob();
        await importFile(new File([blob], d.name || 'archivo.zip', { type: d.type || blob.type }), d.path);
      } catch (err) {
        console.error(err);
        toast(`No pude abrir el archivo: ${(err as Error).message ?? err}`, 7000);
      } finally {
        await incomingFiles.release().catch(() => {});
      }
    });
  });
}

void start();
