import './styles.css';
import type { BookContent, BookMeta, Section } from './types';
import { detectFormat, extractFile } from './extract';
import { isAudiobookFile, openAudiobook } from './extract/audiobook';
import { audioSources, deleteAudio, saveAudioFile } from './storage/audio';
import { toSpeech } from './extract/chunk';
import { deleteBook, getBook, getContent, getSetting, listBooks, requestPersistence, saveBook, setSetting } from './storage/db';
import { createEngine } from './tts';
import {
  NEURAL_VOICES, isNeural, neuralVoiceId, neuralVoiceName, sortVoices,
  type Engine, type NeuralStatus, type VoiceInfo,
} from './tts/engine';
import { coverEl } from './ui/cover';
import { icon, iconEl, type IconName } from './ui/icons';

// ─────────────────────────── utilidades ───────────────────────────
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

type Child = Node | string | null | false | undefined;
function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> & { class?: string; data?: Record<string, string> } = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  const { class: cls, data, ...rest } = props;
  if (cls) el.className = cls;
  if (data) Object.assign(el.dataset, data);
  Object.assign(el, rest);
  for (const c of children) if (c) el.append(c);
  return el;
}

function btn(cls: string, content: Child[], onClick: (e: MouseEvent) => void, label?: string) {
  const b = h('button', { class: cls }, ...content);
  if (label) b.ariaLabel = label;
  b.addEventListener('click', onClick);
  return b;
}

/** Rellena los elementos con data-icon="nombre". */
function hydrateIcons(root: ParentNode = document) {
  root.querySelectorAll<HTMLElement>('[data-icon]').forEach(el => {
    if (el.querySelector('.ic')) return;
    el.insertAdjacentHTML('afterbegin', icon(el.dataset.icon as IconName, Number(el.dataset.size) || 22));
  });
}

/** Caracteres por segundo aproximados de una voz en español a 1×. */
const CHARS_PER_SEC = 13;

function clock(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return hh ? `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}` : `${mm}:${String(ss).padStart(2, '0')}`;
}

function humanDuration(seconds: number): string {
  const m = Math.round(seconds / 60);
  if (m < 1) return 'menos de 1 min';
  if (m < 60) return `${m} min`;
  const hh = Math.floor(m / 60);
  const mm = m % 60;
  return mm ? `${hh} h ${mm} min` : `${hh} h`;
}

function newId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

let toastTimer: ReturnType<typeof setTimeout> | null = null;
function toast(text: string, ms = 3200) {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

// ─────────────────────────── estado ───────────────────────────
let engine: Engine;
let rate = 1;
let voiceId: string | null = null;
let quality = 6;
let viewMode: 'text' | 'cover' = 'text';
let neural: NeuralStatus = { available: false, installed: false, downloading: false, sizeBytes: 0 };
let dlProgress = 0;
let bannerDismissed = false;

let book: BookMeta | null = null;
let content: BookContent | null = null;
let charOffsets: number[] = [];
let current = 0;
let playing = false;
let buffering = false;
let sleepLabel = '';
let sleepEndsAt = 0;
let sleepTick: ReturnType<typeof setInterval> | null = null;

const pctOf = (b: BookMeta, pos = b.position) => (b.totalChunks > 1 ? Math.round((pos / (b.totalChunks - 1)) * 100) : 0);
const secondsLeft = (b: BookMeta, pct: number) =>
  ((b.duration ?? b.totalChars / CHARS_PER_SEC) * (1 - pct / 100)) / rate;
const listenTime = (b: BookMeta) => b.duration ?? b.totalChars / CHARS_PER_SEC;
/** Audiolibro grabado: segundo (a 1×) donde empieza cada archivo. */
let fileOffsets: number[] = [];

// ─────────────────────────── biblioteca ───────────────────────────
const fileInput = $<HTMLInputElement>('fileInput');

async function renderLibrary() {
  const books = await listBooks();
  $('libCount').textContent = books.length ? `${books.length} documento${books.length > 1 ? 's' : ''}` : 'Tu biblioteca';
  $('emptyState').hidden = books.length > 0;
  $('allTitle').hidden = books.length < 2;
  renderBanner();

  // Continuar escuchando: el último que se abrió y no terminó.
  const cont = books.find(b => !b.finished && b.position > 0) ?? null;
  const wrap = $('continueWrap');
  wrap.replaceChildren();
  if (cont) {
    const pct = pctOf(cont);
    const play = btn('round-btn accent', [iconEl('play', 22)], async e => {
      e.stopPropagation();
      await openBook(cont.id);
      if (!playing) await togglePlay();
    }, 'Seguir escuchando');
    const bar = h('div', { class: 'bar' }, h('div'));
    (bar.firstChild as HTMLElement).style.width = `${pct}%`;
    const hero = h('div', { class: 'hero' },
      coverEl(cont, 'md'),
      h('div', {},
        h('p', { class: 'eyebrow', textContent: 'Continuar escuchando' }),
        h('h3', { textContent: cont.title }),
        h('p', { class: 'meta', textContent: `${pct}% · quedan ${humanDuration(secondsLeft(cont, pct))}` }),
        h('div', { class: 'hero-actions' }, play, bar),
      ),
    );
    hero.addEventListener('click', () => openBook(cont.id));
    wrap.append(hero);
  }

  const grid = $('grid');
  grid.replaceChildren();
  for (const b of books) {
    if (cont && b.id === cont.id && books.length > 1) continue;
    const pct = pctOf(b);
    const bar = h('div', { class: 'bar' }, h('div'));
    (bar.firstChild as HTMLElement).style.width = `${pct}%`;
    const menu = btn('menu', [iconEl('more', 18)], e => { e.stopPropagation(); openBookMenu(b); }, 'Opciones');
    const card = h('div', { class: 'book-card', role: 'button', tabIndex: 0 },
      coverEl(b, 'md'),
      b.finished ? h('span', { class: 'done-badge', textContent: '✓ Terminado' }) : null,
      menu,
      h('h3', { textContent: b.title }),
      h('p', { class: 'meta', textContent: b.finished ? 'Terminado' : pct ? `${pct}% · quedan ${humanDuration(secondsLeft(b, pct))}` : `${humanDuration(secondsLeft(b, 0))} de escucha` }),
      pct && !b.finished ? bar : null,
    );
    card.addEventListener('click', () => openBook(b.id));
    grid.append(card);
  }
  updateMini();
}

/** Aviso para descargar la voz natural (solo en Android, si aún no está). */
function renderBanner() {
  const el = $('voiceBanner');
  const show = neural.available && !neural.installed && !bannerDismissed;
  el.hidden = !show;
  if (!show) return;
  el.className = 'banner';
  const mb = Math.round(neural.sizeBytes / 1048576);
  el.replaceChildren(
    h('div', { class: 'banner-top' }, iconEl('sparkle', 26),
      h('div', {}, h('h3', { textContent: 'Activa la voz natural' }),
        h('p', { textContent: `10 voces que suenan humanas, generadas en tu celular sin internet. Se descarga una vez (${mb} MB).` }))),
    neural.downloading ? downloadProgressEl() : h('div', { class: 'row' },
      btn('btn accent', [iconEl('download', 18), 'Descargar'], () => startDownload()),
      btn('btn ghost', ['Ahora no'], () => { bannerDismissed = true; void setSetting('bannerDismissed', true); renderBanner(); }),
    ),
  );
}

function downloadProgressEl() {
  const bar = h('div', { class: 'bar' }, h('div', { data: { dlBar: '' } }));
  (bar.firstChild as HTMLElement).style.width = `${Math.round(dlProgress * 100)}%`;
  return h('div', { class: 'dl-progress' },
    h('div', { class: 'row', style: 'justify-content:space-between;margin:0 0 .5rem' } as never,
      h('span', { data: { dlText: '' }, style: 'font-size:.85rem;color:var(--muted)', textContent: dlText() } as never),
      btn('btn ghost', ['Cancelar'], () => engine.cancelDownload()),
    ),
    bar,
  );
}

function dlText() {
  const mb = (neural.sizeBytes * dlProgress) / 1048576;
  return dlProgress >= 0.999 ? 'Instalando…' : `Descargando… ${Math.round(dlProgress * 100)}% (${Math.round(mb)} MB)`;
}

function updateDownloadUI() {
  document.querySelectorAll<HTMLElement>('[data-dl-bar]').forEach(el => { el.style.width = `${Math.round(dlProgress * 100)}%`; });
  document.querySelectorAll<HTMLElement>('[data-dl-text]').forEach(el => { el.textContent = dlText(); });
}

async function startDownload() {
  if (neural.downloading) return;
  neural.downloading = true;
  dlProgress = 0;
  renderBanner();
  refreshVoiceSheet();
  try {
    await engine.downloadNeural();
    neural = await engine.neuralStatus();
    if (!isNeural(voiceId)) await chooseVoice(neuralVoiceId(0), false);
    toast('✓ Voz natural lista. Elige la que más te guste en “Voz”.', 4500);
  } catch (err) {
    neural = await engine.neuralStatus().catch(() => neural);
    toast((err as Error).message || 'No se pudo descargar la voz.');
  } finally {
    neural.downloading = false;
    renderBanner();
    refreshVoiceSheet();
  }
}

fileInput.addEventListener('change', async () => {
  const file = fileInput.files?.[0];
  fileInput.value = '';
  if (file) await importFile(file);
});

async function importFile(file: File) {
  if (isAudiobookFile(file)) return importAudiobook(file);
  const format = detectFormat(file);
  if (!format) {
    toast('Ese tipo de archivo no lo leo todavía. Usa PDF, EPUB, TXT o un audiolibro .zip.');
    return;
  }
  const card = $('importCard');
  const label = $('importLabel');
  const bar = $('importBar');
  card.hidden = false;
  label.textContent = `Abriendo ${file.name}…`;
  bar.style.width = '0%';
  window.scrollTo({ top: 0, behavior: 'smooth' });

  try {
    const res = await extractFile(file, format, (done, total, text) => {
      label.textContent = text;
      bar.style.width = `${Math.round((done / total) * 100)}%`;
    });
    if (!res.chunks.length) throw new Error(res.warnings[0] ?? 'No encontré texto para leer en este archivo.');
    const id = newId();
    const title = res.title || file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
    const meta: BookMeta = {
      id, title, format, fileName: file.name,
      totalChunks: res.chunks.length,
      totalChars: res.chunks.reduce((n, c) => n + c.length, 0),
      pageCount: res.pageCount,
      addedAt: Date.now(), lastOpenedAt: Date.now(),
      position: 0, finished: false,
    };
    await saveBook(meta, { id, chunks: res.chunks, sections: res.sections, pageStarts: res.pageStarts });
    await requestPersistence();
    card.hidden = true;
    if (res.warnings.length) toast(res.warnings[0], 6000);
    await renderLibrary();
    await openBook(id);
  } catch (err) {
    card.hidden = true;
    console.error(err);
    toast(`No pude abrir el archivo: ${(err as Error).message ?? err}`, 6000);
  }
}

/** Audiolibro grabado con la voz clonada (paquete .zip del cuaderno de Colab). */
async function importAudiobook(file: File) {
  const card = $('importCard');
  const label = $('importLabel');
  const bar = $('importBar');
  card.hidden = false;
  label.textContent = `Abriendo ${file.name}…`;
  bar.style.width = '0%';
  window.scrollTo({ top: 0, behavior: 'smooth' });
  const id = newId();
  try {
    const pkg = await openAudiobook(file);
    const m = pkg.manifest;
    let done = 0;
    const total = file.size || 1;
    for (let i = 0; i < m.files.length; i++) {
      label.textContent = `Guardando el audio · parte ${i + 1} de ${m.files.length}`;
      await saveAudioFile(id, i, await pkg.file(i), n => {
        done += n;
        bar.style.width = `${Math.min(100, Math.round((done / total) * 100))}%`;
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
    const valid = (m.sections ?? []).filter(s => s.chunk >= 0 && s.chunk < chunks.length);
    const minLevel = Math.min(...valid.map(s => s.level ?? 0), 0);
    const sections = valid.map(s => ({ title: s.title, chunk: s.chunk, level: (s.level ?? 0) - minLevel }));
    await saveBook(meta, {
      id, chunks, sections, pageStarts: [],
      audio: {
        voice: m.voice || 'Voz grabada',
        files: m.files,
        chunkFile: m.chunks.map(c => c.file),
        chunkStart: m.chunks.map(c => c.start),
      },
    });
    await requestPersistence();
    card.hidden = true;
    await renderLibrary();
    await openBook(id);
  } catch (err) {
    card.hidden = true;
    console.error(err);
    await deleteAudio(id).catch(() => {});
    toast(`No pude importar el audiolibro: ${(err as Error).message ?? err}`, 7000);
  }
}

function openBookMenu(b: BookMeta) {
  openSheet(
    h('h3', { textContent: b.title }),
    h('p', { class: 'hint', textContent: `${b.fileName} · ${b.pageCount ? `${b.pageCount} páginas · ` : ''}${humanDuration(listenTime(b))} de escucha` }),
    h('ul', { class: 'list' },
      h('li', {}, btn('item', [iconEl('refresh', 20), h('span', { class: 'grow', textContent: 'Empezar desde el principio' })], async () => {
        b.position = 0;
        b.finished = false;
        await saveBook(b);
        if (book?.id === b.id) await jump(0);
        closeSheet();
        await renderLibrary();
      })),
      h('li', {}, btn('item', [iconEl('trash', 20), h('span', { class: 'grow', textContent: 'Eliminar de la biblioteca' })], async () => {
        if (!confirm(`¿Eliminar "${b.title}"?`)) return;
        const st = await engine.state();
        if (st.bookId === b.id) await engine.pause();
        if (book?.id === b.id) { book = null; content = null; }
        await deleteBook(b.id);
        if (b.format === 'audio') await deleteAudio(b.id).catch(() => {});
        closeSheet();
        await renderLibrary();
      })),
    ),
  );
}

// ─────────────────────────── mini reproductor ───────────────────────────
function updateMini() {
  const mini = $('mini');
  const show = !!book && $('player').hidden;
  mini.hidden = !show;
  if (!show || !book) return;
  const coverHolder = $('miniCover');
  if (coverHolder.dataset.id !== book.id) {
    coverHolder.replaceChildren(coverEl(book, 'sm'));
    coverHolder.dataset.id = book.id;
  }
  $('miniTitle').textContent = book.title;
  $('miniSub').textContent = sectionAt(current)?.title ?? `${pctOf(book, current)}%`;
  $('miniBar').style.width = `${pctOf(book, current)}%`;
  const p = $('miniPlay');
  p.replaceChildren(iconEl(playing ? 'pause' : 'play', 22));
  p.ariaLabel = playing ? 'Pausar' : 'Reproducir';
}
$('mini').addEventListener('click', e => {
  if ((e.target as HTMLElement).closest('#miniPlay')) return;
  if (book) void openBook(book.id);
});
$('miniPlay').addEventListener('click', () => togglePlay());

// ─────────────────────────── reproductor ───────────────────────────
async function openBook(id: string, fromHistory = false) {
  const meta = await getBook(id);
  const data = await getContent(id);
  if (!meta || !data) { await showLibrary(); return; }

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
  }

  $('pTitle').textContent = meta.title;
  $('cTitle').textContent = meta.title;
  if (!sameBook || !$('bigCover').firstChild) $('bigCover').replaceChildren(coverEl(meta, 'lg'));
  $<HTMLInputElement>('seek').max = String(Math.max(0, data.chunks.length - 1));
  $('library').hidden = true;
  $('player').hidden = false;
  $('mini').hidden = true;
  if (!fromHistory) history.pushState({ view: 'player', id }, '', `#libro-${id}`);
  applyViewMode();
  renderReader(true);
  updatePlayer();
}

/** La voz guardada, salvo que sea neuronal y ya no esté descargada. */
function usableVoice(): string | null {
  if (isNeural(voiceId) && !neural.installed) return null;
  return voiceId;
}

async function showLibrary() {
  $('player').hidden = true;
  $('library').hidden = false;
  await renderLibrary();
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
  reader.querySelectorAll<HTMLElement>('.c').forEach(el => {
    const i = Number(el.dataset.i);
    el.classList.toggle('now', i === current);
    el.classList.toggle('done', i < current);
  });
  const now = reader.querySelector<HTMLElement>('.c.now');
  if (now && viewMode === 'text') {
    const r = now.getBoundingClientRect();
    const box = reader.getBoundingClientRect();
    if (force || r.top < box.top + 30 || r.bottom > box.top + box.height * 0.62) {
      reader.scrollTo({ top: now.offsetTop - reader.offsetTop - box.height * 0.22, behavior: force ? 'auto' : 'smooth' });
    }
  }
  $('cSentence').textContent = content.chunks[current] ?? '';
}

$('reader').addEventListener('click', e => {
  if (window.getSelection()?.toString()) return;
  const el = (e.target as HTMLElement).closest<HTMLElement>('.c');
  if (el) void jump(Number(el.dataset.i));
});

function voiceLabel(): string {
  if (content?.audio) return content.audio.voice;
  const v = usableVoice();
  return neuralVoiceName(v) ?? 'Sistema';
}

function updatePlayer() {
  if (!book || !content) return;
  const total = content.chunks.length;
  const pct = total > 1 ? (current / (total - 1)) * 100 : 0;
  const seek = $<HTMLInputElement>('seek');
  seek.value = String(current);
  seek.style.setProperty('--p', `${pct}%`);
  if (content.audio && book.duration) {
    const a = content.audio;
    const at = (fileOffsets[a.chunkFile[current]] ?? 0) + (a.chunkStart[current] ?? 0);
    $('tElapsed').textContent = clock(at / rate);
    $('tRemaining').textContent = '-' + clock((book.duration - at) / rate);
  } else {
    const cps = CHARS_PER_SEC * rate;
    $('tElapsed').textContent = clock((charOffsets[current] ?? 0) / cps);
    $('tRemaining').textContent = '-' + clock((book.totalChars - (charOffsets[current] ?? 0)) / cps);
  }
  $('tPercent').textContent = `${Math.round(pct)}%`;

  const sec = sectionAt(current);
  const page = pageAt(current);
  const where = [sec?.title, page ? `pág. ${page}` : ''].filter(Boolean).join(' · ');
  $('pSection').textContent = where;
  $('cSection').textContent = where;

  const playBtn = $('btnPlay');
  playBtn.replaceChildren(iconEl(playing ? 'pause' : 'play', 32));
  playBtn.ariaLabel = playing ? 'Pausar' : 'Reproducir';
  playBtn.classList.toggle('buffering', playing && buffering);

  $('rateLabel').textContent = `${+rate.toFixed(2)}×`;
  $('voiceLabel').textContent = voiceLabel();
  $('sleepLabel').textContent = sleepLabel;
  $('btnSleep').classList.toggle('on', !!sleepLabel);
  $('btnSleep').classList.toggle('icon-only', !sleepLabel);

  const tops = topSections();
  $<HTMLButtonElement>('btnPrevChapter').disabled = !tops.length;
  $<HTMLButtonElement>('btnNextChapter').disabled = !tops.some(s => s.chunk > current);
}

function applyViewMode() {
  const cover = viewMode === 'cover';
  $('coverMode').hidden = !cover;
  $('reader').hidden = cover;
  $('player').classList.toggle('cover-on', cover);
  document.querySelectorAll<HTMLElement>('.seg button').forEach(b => b.classList.toggle('on', b.dataset.mode === viewMode));
}
document.querySelectorAll<HTMLElement>('.seg button').forEach(b => b.addEventListener('click', () => {
  viewMode = b.dataset.mode as 'text' | 'cover';
  void setSetting('viewMode', viewMode);
  applyViewMode();
  renderReader(true);
}));

let saveTimer: ReturnType<typeof setTimeout> | null = null;
function savePosition() {
  if (!book) return;
  book.position = current;
  book.finished = current >= book.totalChunks - 1 && !playing;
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
      if (book.finished && current >= book.totalChunks - 1) await jump(0);
      if (isNeural(voiceId) && !neural.installed) toast('La voz natural no está descargada; uso la del sistema.');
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

$('btnPlay').addEventListener('click', togglePlay);
$('btnBackSentence').addEventListener('click', () => jump(current - 1));
$('btnFwdSentence').addEventListener('click', () => jump(current + 1));
$('btnPrevChapter').addEventListener('click', () => jumpChapter(-1));
$('btnNextChapter').addEventListener('click', () => jumpChapter(1));
const seekEl = $<HTMLInputElement>('seek');
seekEl.addEventListener('input', () => {
  const i = Number(seekEl.value);
  const total = content?.chunks.length ?? 1;
  seekEl.style.setProperty('--p', `${(i / Math.max(1, total - 1)) * 100}%`);
  const sec = sectionAt(i);
  $('tPercent').textContent = `${Math.round((i / Math.max(1, total - 1)) * 100)}%`;
  if (sec) $('pSection').textContent = sec.title;
});
seekEl.addEventListener('change', () => jump(Number(seekEl.value)));
$('btnBack').addEventListener('click', () => history.back());

// ─────────────────────────── hojas ───────────────────────────
let sheetOpen = false;
let sheetKind = '';
let ignoreNextPop = false;

function openSheet(...children: Node[]) {
  $('sheetBody').replaceChildren(...children);
  $('sheet').hidden = false;
  $('scrim').hidden = false;
  if (!sheetOpen) history.pushState({ ...(history.state || {}), sheet: true }, '');
  sheetOpen = true;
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
  const st = e.state as { view?: string; id?: string } | null;
  if (st?.view === 'player' && st.id) {
    if (book?.id === st.id && !$('player').hidden) return;
    await openBook(st.id, true);
  } else {
    await showLibrary();
  }
});

// Capítulos y páginas
$('btnChapters').addEventListener('click', () => {
  if (!content || !book) return;
  const nodes: Node[] = [h('h3', { textContent: 'Contenido' })];

  if (content.pageStarts.length) {
    const input = h('input', { type: 'number', min: '1', max: String(book.pageCount), placeholder: `Ir a la página (1–${book.pageCount})`, inputMode: 'numeric' });
    const go = btn('btn accent', ['Ir'], () => {
      const p = Number(input.value);
      if (p >= 1 && p <= book!.pageCount) { closeSheet(); void jump(content!.pageStarts[p - 1]); }
      else toast(`Escribe una página entre 1 y ${book!.pageCount}`);
    });
    input.addEventListener('keydown', e => { if (e.key === 'Enter') go.click(); });
    nodes.push(h('div', { class: 'row' }, input, go));
  }

  if (content.sections.length) {
    const cur = sectionAt(current);
    const list = h('ul', { class: 'list' });
    for (const s of content.sections) {
      const meta = content.pageStarts.length ? `pág. ${pageAt(s.chunk)}` : `${Math.round((s.chunk / content.chunks.length) * 100)}%`;
      const b = btn(`item level-${s.level}${s === cur ? ' active' : ''}`, [
        h('span', { class: 'grow', textContent: s.title }),
        h('span', { class: 'meta', textContent: meta }),
      ], () => { closeSheet(); void jump(s.chunk); });
      list.append(h('li', {}, b));
    }
    nodes.push(list);
    setTimeout(() => list.querySelector('.active')?.scrollIntoView({ block: 'center' }), 60);
  } else {
    nodes.push(h('p', { class: 'hint', textContent: 'Este documento no trae índice de capítulos. Puedes saltar por página o buscar una palabra.' }));
  }
  openSheet(...nodes);
});

// Velocidad
$('btnRate').addEventListener('click', () => {
  const rates = [0.8, 0.9, 1, 1.1, 1.2, 1.35, 1.5, 1.75, 2];
  const grid = h('div', { class: 'opt-grid' });
  for (const r of rates) {
    grid.append(btn(`opt${r === rate ? ' on' : ''}`, [`${r}×`], async () => {
      rate = r;
      await setSetting('rate', r);
      await engine.setRate(r);
      closeSheet();
      updatePlayer();
    }));
  }
  openSheet(h('h3', { textContent: 'Velocidad' }), h('p', { class: 'hint', textContent: 'La voz natural mantiene el tono al acelerar.' }), grid);
});

// Voces
let systemVoices: VoiceInfo[] = [];

async function chooseVoice(id: string | null, announce = true) {
  voiceId = id;
  await setSetting('voiceId', id);
  await engine.setVoice(usableVoice());
  updatePlayer();
  if (announce) toast(`Voz: ${voiceLabel()}`);
}

const AVATAR_F = 'linear-gradient(135deg,#ff8a7a,#c2408f)';
const AVATAR_M = 'linear-gradient(135deg,#5aa9f7,#3a3fa8)';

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

  if (neural.available) {
    nodes.push(h('h4', { textContent: 'Voces naturales · sin internet' }));
    if (!neural.installed) {
      const mb = Math.round(neural.sizeBytes / 1048576);
      nodes.push(h('div', { class: 'dl-card' },
        h('p', { textContent: `Supertonic 3: 10 voces neuronales que suenan humanas. Se generan dentro de tu celular, sin internet y gratis. Se descargan una sola vez (${mb} MB, mejor con wifi).` }),
        neural.downloading ? downloadProgressEl() : btn('btn accent block', [iconEl('download', 18), 'Descargar voces naturales'], () => startDownload()),
      ));
    } else {
      const list = h('div', { class: 'list' });
      for (const v of NEURAL_VOICES) {
        list.append(voiceRow(
          neuralVoiceId(v.sid), v.name, v.gender === 'F' ? 'Mujer · natural' : 'Hombre · natural',
          v.name[0], v.gender === 'F' ? AVATAR_F : AVATAR_M,
          `Hola, soy ${v.name}. Así sonaría tu documento conmigo.`,
        ));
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
  sys.append(voiceRow('__system_default__', 'Automática', 'La voz en español del sistema', 'A', 'linear-gradient(135deg,#8a8696,#55525f)', 'Hola, así sueno leyendo tus documentos.'));
  for (const v of systemVoices.slice(0, 12)) {
    sys.append(voiceRow(v.id, v.name, `${v.quality >= 80 ? 'Alta calidad' : v.quality >= 60 ? 'Calidad media' : 'Básica'}${v.network ? ' · requiere internet' : ''}`,
      v.name.replace(/^Español\s*/, '')[0] ?? 'V', 'linear-gradient(135deg,#8a8696,#55525f)', 'Hola, así sueno leyendo tus documentos.'));
  }
  nodes.push(sys);

  if (engine.openVoiceSettings) {
    nodes.push(btn('link-btn', ['Abrir ajustes de voz de Android'], () => engine.openVoiceSettings!()));
  }
  if (neural.installed) {
    nodes.push(h('br'), btn('link-btn', ['Borrar voces naturales (libera ~140 MB)'], async () => {
      if (!confirm('¿Borrar las voces naturales del celular?')) return;
      await engine.deleteNeural();
      neural = await engine.neuralStatus();
      if (isNeural(voiceId)) await chooseVoice(null, false);
      refreshVoiceSheet();
    }));
  }
  return nodes;
}

function refreshVoiceSheet() {
  if (sheetOpen && sheetKind === 'voice') $('sheetBody').replaceChildren(...buildVoiceSheet());
  updatePlayer();
}

$('btnVoice').addEventListener('click', async () => {
  if (content?.audio) {
    toast(`Este audiolibro ya viene grabado con «${content.audio.voice}». Para otra voz, genéralo de nuevo en Colab.`, 5000);
    return;
  }
  systemVoices = sortVoices(await engine.voices().catch(() => []));
  neural = await engine.neuralStatus().catch(() => neural);
  openSheet(...buildVoiceSheet());
  sheetKind = 'voice';
});

// Temporizador para dormir
function nextSectionStart(index: number): number {
  const s = topSections().find(x => x.chunk > index);
  return s ? s.chunk : -1;
}

$('btnSleep').addEventListener('click', () => {
  const grid = h('div', { class: 'opt-grid' });
  const set = async (label: string, minutes: number, endOfChapter = false) => {
    await engine.setSleepTimer(minutes);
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
  const nodes: Node[] = [h('h3', { textContent: 'Apagar automáticamente' }), h('p', { class: 'hint', textContent: 'Para dormirte escuchando sin perder el lugar.' }), grid];
  if (nextSectionStart(current) > 0) nodes.push(h('div', { style: 'height:.6rem' } as never), btn('btn ghost block', ['Al terminar este capítulo'], () => set('Fin cap.', 0, true)));
  if (sleepLabel) nodes.push(h('div', { style: 'height:.5rem' } as never), btn('btn danger block', ['Desactivar'], () => set('', 0)));
  openSheet(...nodes);
});

// Búsqueda
$('btnSearch').addEventListener('click', () => {
  if (!content) return;
  const input = h('input', { type: 'search', placeholder: 'Palabra o frase…', enterKeyHint: 'search' });
  const results = h('ul', { class: 'list' });
  const info = h('p', { class: 'hint' });
  const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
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
        h('span', { class: 'meta', textContent: content!.pageStarts.length ? `pág. ${pageAt(i)}` : `${Math.round((i / content!.chunks.length) * 100)}%` }),
      ], () => { closeSheet(); void jump(i); });
      results.append(h('li', {}, b));
    }
  };
  let t: ReturnType<typeof setTimeout>;
  input.addEventListener('input', () => { clearTimeout(t); t = setTimeout(run, 250); });
  openSheet(h('h3', { textContent: 'Buscar' }), h('div', { class: 'row' }, input), info, results);
  setTimeout(() => input.focus(), 120);
});

// ─────────────────────────── eventos del motor ───────────────────────────
function attachEngine() {
  engine.on(e => {
    if (e.type === 'progress') {
      if (!content) return;
      current = e.index;
      renderReader();
      updatePlayer();
      updateMini();
      savePosition();
    } else if (e.type === 'buffering') {
      buffering = e.buffering;
      updatePlayer();
    } else if (e.type === 'download') {
      dlProgress = e.total ? e.done / e.total : 0;
      updateDownloadUI();
    } else {
      playing = e.playing;
      if (!playing) buffering = false;
      if (e.reason === 'ended') toast('✓ Terminaste el documento');
      else if (e.reason === 'sleep') { toast('🌙 Pausado por el temporizador'); sleepLabel = ''; }
      else if (e.reason === 'focus') toast('Pausado: otra app está usando el audio');
      else if (e.reason === 'noisy') toast('Pausado: se desconectaron los audífonos');
      else if (e.reason === 'error' && e.message) toast(e.message, 5000);
      updatePlayer();
      updateMini();
      savePosition();
    }
  });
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
  viewMode = await getSetting<'text' | 'cover'>('viewMode', 'text');
  bannerDismissed = await getSetting('bannerDismissed', false);
  try {
    engine = await createEngine();
  } catch (err) {
    toast((err as Error).message, 8000);
    return;
  }
  attachEngine();
  neural = await engine.neuralStatus().catch(() => neural);
  if (neural.installed) await engine.setQuality(quality);
  $('engineInfo').textContent = engine.kind === 'native'
    ? 'Sigue leyendo con la pantalla apagada · controles en los audífonos'
    : 'Versión web de prueba · en el celular usa la app';

  const st = await engine.state();
  const routeId = location.hash.match(/^#(?:\/libro\/|libro-)(.+)$/)?.[1];
  history.replaceState({ view: 'library' }, '', location.pathname);
  await renderLibrary();
  const target = routeId || (st.playing ? st.bookId : null);
  if (target) await openBook(target);
}

void start();
