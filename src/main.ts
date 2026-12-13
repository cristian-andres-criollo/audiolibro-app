import './styles.css';
import type { BookContent, BookMeta, Section } from './types';
import { detectFormat, extractFile } from './extract';
import { toSpeech } from './extract/chunk';
import { deleteBook, getBook, getContent, getSetting, listBooks, requestPersistence, saveBook, setSetting } from './storage/db';
import { createEngine } from './tts';
import { sortVoices, type Engine, type VoiceInfo } from './tts/engine';

// ─────────────────────────── utilidades ───────────────────────────
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> & { class?: string } = {},
  ...children: (Node | string | null | false)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  const { class: cls, ...rest } = props;
  if (cls) el.className = cls;
  Object.assign(el, rest);
  for (const c of children) if (c) el.append(c);
  return el;
}

/** Caracteres por segundo aproximados de una voz en español a 1.0×. */
const CHARS_PER_SEC = 14.5;

function formatDuration(seconds: number): string {
  const m = Math.round(seconds / 60);
  if (m < 1) return 'menos de 1 min';
  if (m < 60) return `${m} min`;
  const hh = Math.floor(m / 60);
  const mm = m % 60;
  return mm ? `${hh} h ${mm} min` : `${hh} h`;
}

const COVER_COLORS = ['#8b4a3c', '#3c6e71', '#6b5b95', '#7a6a3a', '#2f5d50', '#94573a', '#45607e', '#80466e'];
function coverColor(id: string) {
  let n = 0;
  for (const ch of id) n = (n * 31 + ch.charCodeAt(0)) >>> 0;
  return COVER_COLORS[n % COVER_COLORS.length];
}

function newId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

// ─────────────────────────── estado ───────────────────────────
let engine: Engine;
let voices: VoiceInfo[] = [];
let rate = 1;
let voiceId: string | null = null;

let book: BookMeta | null = null;
let content: BookContent | null = null;
let charOffsets: number[] = []; // caracteres acumulados antes de cada fragmento
let current = 0;
let playing = false;
let sleepLabel = '';
let sleepEndsAt = 0;
let sleepTick: ReturnType<typeof setInterval> | null = null;

// ─────────────────────────── biblioteca ───────────────────────────
const fileInput = $<HTMLInputElement>('fileInput');

async function renderLibrary() {
  const books = await listBooks();
  const list = $('bookList');
  list.replaceChildren();
  $('emptyState').hidden = books.length > 0;

  for (const b of books) {
    const pct = b.totalChunks ? Math.round((b.position / Math.max(1, b.totalChunks - 1)) * 100) : 0;
    const remainingChars = b.totalChars * (1 - pct / 100);
    const detail = b.finished
      ? 'Terminado ✓'
      : `${pct}% · quedan ${formatDuration(remainingChars / CHARS_PER_SEC)}`;
    const more = h('button', { class: 'icon-btn more', ariaLabel: 'Opciones', textContent: '⋯' });
    more.addEventListener('click', e => { e.stopPropagation(); openBookMenu(b); });

    const item = h('li', { class: 'card book' },
      h('div', { class: 'cover', textContent: (b.title.trim()[0] || '?').toUpperCase() }),
      h('div', { class: 'book-info' },
        h('h3', { textContent: b.title }),
        h('p', { textContent: `${b.format.toUpperCase()} · ${detail}` }),
        h('div', { class: 'bar' }, h('div')),
      ),
      more,
    );
    (item.querySelector('.cover') as HTMLElement).style.background = coverColor(b.id);
    (item.querySelector('.bar > div') as HTMLElement).style.width = `${pct}%`;
    item.addEventListener('click', () => openBook(b.id));
    list.append(item);
  }
}

fileInput.addEventListener('change', async () => {
  const file = fileInput.files?.[0];
  fileInput.value = '';
  if (file) await importFile(file);
});

async function importFile(file: File) {
  const format = detectFormat(file);
  if (!format) {
    alert('Ese tipo de archivo no lo leo todavía. Usa PDF, EPUB o TXT.');
    return;
  }
  const card = $('importCard');
  const label = $('importLabel');
  const bar = $('importBar');
  card.hidden = false;
  label.textContent = `Abriendo ${file.name}…`;
  bar.style.width = '0%';

  try {
    const res = await extractFile(file, format, (done, total, text) => {
      label.textContent = text;
      bar.style.width = `${Math.round((done / total) * 100)}%`;
    });
    if (!res.chunks.length) {
      throw new Error(res.warnings[0] ?? 'No encontré texto para leer en este archivo.');
    }
    const id = newId();
    const title = res.title || file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
    const meta: BookMeta = {
      id,
      title,
      format,
      fileName: file.name,
      totalChunks: res.chunks.length,
      totalChars: res.chunks.reduce((n, c) => n + c.length, 0),
      pageCount: res.pageCount,
      addedAt: Date.now(),
      lastOpenedAt: Date.now(),
      position: 0,
      finished: false,
    };
    await saveBook(meta, { id, chunks: res.chunks, sections: res.sections, pageStarts: res.pageStarts });
    await requestPersistence();
    card.hidden = true;
    if (res.warnings.length) alert(res.warnings.join('\n\n'));
    await renderLibrary();
    await openBook(id);
  } catch (err) {
    card.hidden = true;
    console.error(err);
    alert(`No pude abrir el archivo.\n\n${(err as Error).message ?? err}`);
  }
}

function openBookMenu(b: BookMeta) {
  openSheet(
    h('h3', { textContent: b.title }),
    h('p', { class: 'hint', textContent: `${b.fileName} · ${b.totalChunks} fragmentos${b.pageCount ? ` · ${b.pageCount} páginas` : ''}` }),
    button('Empezar desde el principio', async () => {
      b.position = 0;
      b.finished = false;
      await saveBook(b);
      closeSheet();
      await renderLibrary();
    }, 'btn'),
    spacer('height:.5rem'),
    button('Eliminar de la biblioteca', async () => {
      if (!confirm(`¿Eliminar "${b.title}"?`)) return;
      const st = await engine.state();
      if (st.bookId === b.id) await engine.pause();
      await deleteBook(b.id);
      closeSheet();
      await renderLibrary();
    }, 'btn danger'),
  );
}

function spacer(css: string) {
  const d = h('div');
  d.style.cssText = css;
  return d;
}

function button(text: string, onClick: () => void, cls = 'btn') {
  const b = h('button', { class: cls, textContent: text });
  b.addEventListener('click', onClick);
  return b;
}

// ─────────────────────────── reproductor ───────────────────────────
async function openBook(id: string, fromHistory = false) {
  const meta = await getBook(id);
  const data = await getContent(id);
  if (!meta || !data) { await showLibrary(); return; }

  book = meta;
  content = data;
  charOffsets = [];
  let acc = 0;
  for (const c of data.chunks) { charOffsets.push(acc); acc += c.length; }

  book.lastOpenedAt = Date.now();
  await saveBook(book);

  // Si el servicio nativo siguió leyendo este libro con la app cerrada, se respeta su posición.
  const st = await engine.state();
  if (st.bookId === id) {
    current = st.index;
    playing = st.playing;
  } else {
    current = Math.min(meta.position, data.chunks.length - 1);
    if (st.playing) await engine.pause();
    playing = false;
    await engine.load({
      bookId: id,
      title: meta.title,
      chunks: data.chunks.map(toSpeech),
      index: current,
      rate,
      voiceId,
    });
  }

  $('pTitle').textContent = meta.title;
  const seek = $<HTMLInputElement>('seek');
  seek.max = String(Math.max(0, data.chunks.length - 1));
  $('library').hidden = true;
  $('player').hidden = false;
  if (!fromHistory) history.pushState({ view: 'player', id }, '', `#/libro/${id}`);
  renderReader(true);
  updatePlayer();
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

function nextSectionStart(index: number): number {
  if (!content) return -1;
  const s = content.sections.find(x => x.chunk > index && x.level === 0);
  return s ? s.chunk : -1;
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

/** Muestra el texto alrededor del fragmento actual. */
function renderReader(force = false) {
  if (!content) return;
  const reader = $('reader');
  const inWindow = current >= windowStart + 3 && current <= windowEnd - 15;
  if (force || !inWindow) {
    windowStart = Math.max(0, current - WINDOW_BEFORE);
    windowEnd = Math.min(content.chunks.length - 1, current + WINDOW_AFTER);
    const sectionStarts = new Map(content.sections.map(s => [s.chunk, s]));
    const frag = document.createDocumentFragment();
    if (windowStart > 0) frag.append(h('span', { class: 'more-hint', textContent: '· · ·' }));
    for (let i = windowStart; i <= windowEnd; i++) {
      const sec = sectionStarts.get(i);
      const span = h('span', { class: 'c', textContent: content.chunks[i] + ' ' });
      span.dataset.i = String(i);
      if (sec && sec.level === 0) span.classList.add('sec-title');
      frag.append(span);
    }
    if (windowEnd < content.chunks.length - 1) frag.append(h('span', { class: 'more-hint', textContent: '· · ·' }));
    reader.replaceChildren(frag);
  }
  reader.querySelectorAll<HTMLElement>('.c').forEach(el => {
    const i = Number(el.dataset.i);
    el.classList.toggle('now', i === current);
    el.classList.toggle('done', i < current);
  });
  const now = reader.querySelector<HTMLElement>('.c.now');
  if (now) {
    const r = now.getBoundingClientRect();
    const box = reader.getBoundingClientRect();
    if (force || r.top < box.top + 40 || r.bottom > box.top + box.height * 0.6) {
      reader.scrollTo({ top: now.offsetTop - reader.offsetTop - box.height * 0.25, behavior: force ? 'auto' : 'smooth' });
    }
  }
}

$('reader').addEventListener('click', e => {
  const el = (e.target as HTMLElement).closest<HTMLElement>('.c');
  if (el) void jump(Number(el.dataset.i));
});

function updatePlayer() {
  if (!book || !content) return;
  const total = content.chunks.length;
  const pct = total > 1 ? Math.round((current / (total - 1)) * 100) : 0;
  $<HTMLInputElement>('seek').value = String(current);
  $('pPercent').textContent = `${pct}% · ${current + 1}/${total}`;
  const remainingChars = book.totalChars - (charOffsets[current] ?? 0);
  $('pRemaining').textContent = `quedan ${formatDuration(remainingChars / (CHARS_PER_SEC * rate))}`;

  const sec = sectionAt(current);
  const page = pageAt(current);
  $('pSection').textContent = [sec?.title, page ? `pág. ${page}` : ''].filter(Boolean).join(' · ') || book.format.toUpperCase();

  const playBtn = $('btnPlay');
  playBtn.textContent = playing ? '❚❚' : '▶';
  playBtn.ariaLabel = playing ? 'Pausar' : 'Reproducir';
  $('chipRate').textContent = `${+rate.toFixed(2)}×`;
  $('chipSleep').classList.toggle('on', !!sleepLabel);
  $('chipSleep').textContent = sleepLabel ? `🌙 ${sleepLabel}` : '🌙 Apagar';
}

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
  savePosition();
}

async function togglePlay() {
  if (!book) return;
  try {
    if (playing) await engine.pause();
    else {
      if (current >= book.totalChunks - 1 && book.finished) await jump(0);
      await engine.play();
    }
  } catch (err) {
    setStatus(`Error: ${(err as Error).message ?? err}`);
  }
}

function setStatus(text: string) {
  $('pStatus').textContent = text;
}

$('btnPlay').addEventListener('click', togglePlay);
$('btnPrev').addEventListener('click', () => jump(current - 1));
$('btnNext').addEventListener('click', () => jump(current + 1));
$('btnBack10').addEventListener('click', () => jump(current - 5));
$('btnFwd10').addEventListener('click', () => jump(current + 5));
$<HTMLInputElement>('seek').addEventListener('change', e => jump(Number((e.target as HTMLInputElement).value)));
$<HTMLInputElement>('seek').addEventListener('input', e => {
  // Vista previa mientras se arrastra.
  const i = Number((e.target as HTMLInputElement).value);
  const sec = content ? sectionAt(i) : null;
  setStatus(`Ir a ${Math.round((i / Math.max(1, (content?.chunks.length ?? 1) - 1)) * 100)}%${sec ? ` · ${sec.title}` : ''}`);
});
$('btnBack').addEventListener('click', () => history.back());

// ─────────────────────────── hojas ───────────────────────────
let sheetOpen = false;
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
  $('sheet').hidden = true;
  $('scrim').hidden = true;
  if (!fromHistory) {
    ignoreNextPop = true;
    history.back();
  }
}
let ignoreNextPop = false;
$('scrim').addEventListener('click', () => closeSheet());

window.addEventListener('popstate', async e => {
  if (ignoreNextPop) { ignoreNextPop = false; return; }
  if (sheetOpen) { closeSheet(true); return; }
  const st = e.state as { view?: string; id?: string } | null;
  if (st?.view === 'player' && st.id) {
    if (book?.id === st.id && !$('player').hidden) return;
    await openBook(st.id, true);
  }
  else await showLibrary();
});

// Capítulos y páginas
$('btnChapters').addEventListener('click', () => {
  if (!content || !book) return;
  const nodes: Node[] = [h('h3', { textContent: 'Ir a…' })];

  if (content.pageStarts.length) {
    const input = h('input', { type: 'number', min: '1', max: String(book.pageCount), placeholder: `Página (1–${book.pageCount})` });
    input.value = String(pageAt(current) || 1);
    const go = button('Ir', () => {
      const p = Number(input.value);
      if (p >= 1 && p <= book!.pageCount) { closeSheet(); void jump(content!.pageStarts[p - 1]); }
    }, 'btn primary');
    input.addEventListener('keydown', e => { if (e.key === 'Enter') go.click(); });
    nodes.push(h('div', { class: 'row' }, input, go));
  }

  if (content.sections.length) {
    const cur = sectionAt(current);
    const list = h('ul', { class: 'list' });
    for (const s of content.sections) {
      const b = h('button', { class: s.level ? 'sub' : '' },
        h('span', { textContent: s.title }),
        h('span', { class: 'meta', textContent: content.pageStarts.length ? `pág. ${pageAt(s.chunk)}` : `${Math.round((s.chunk / content.chunks.length) * 100)}%` }),
      );
      if (s === cur) b.classList.add('active');
      b.addEventListener('click', () => { closeSheet(); void jump(s.chunk); });
      list.append(h('li', {}, b));
    }
    nodes.push(list);
    setTimeout(() => list.querySelector('.active')?.scrollIntoView({ block: 'center' }), 50);
  } else {
    nodes.push(h('p', { class: 'hint', textContent: 'Este documento no trae índice de capítulos.' }));
  }
  openSheet(...nodes);
});

// Velocidad
$('chipRate').addEventListener('click', () => {
  const rates = [0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5];
  const grid = h('div', { class: 'grid-opts' });
  for (const r of rates) {
    const c = button(`${r}×`, async () => {
      rate = r;
      await setSetting('rate', r);
      await engine.setRate(r);
      closeSheet();
      updatePlayer();
    }, `chip${r === rate ? ' on' : ''}`);
    grid.append(c);
  }
  openSheet(h('h3', { textContent: 'Velocidad de lectura' }), grid);
});

// Voces
$('chipVoice').addEventListener('click', async () => {
  voices = sortVoices(await engine.voices());
  const list = h('ul', { class: 'list' });
  const current = voiceId ?? voices[0]?.id;
  for (const v of voices) {
    const stars = v.quality >= 80 ? '★★★' : v.quality >= 60 ? '★★' : '★';
    const b = h('button', {},
      h('span', { textContent: v.name }),
      h('span', { class: 'meta', textContent: `${stars}${v.network ? ' ☁' : ''}` }),
    );
    if (v.id === current) b.classList.add('active');
    b.addEventListener('click', async () => {
      voiceId = v.id;
      await setSetting('voiceId', v.id);
      await engine.setVoice(v.id);
      closeSheet();
      setStatus(`Voz: ${v.name}`);
    });
    list.append(h('li', {}, b));
  }
  const nodes: Node[] = [
    h('h3', { textContent: 'Voz' }),
    h('p', {
      class: 'hint',
      textContent: engine.kind === 'native'
        ? 'Son las voces del motor de voz de Android. ★★★ = más natural. ☁ = necesita internet. Para más voces, abre los ajustes de voz e instala los datos de “Español” en Speech Services by Google.'
        : 'Voces de este navegador. En el celular la app usa las voces de Android.',
    }),
    voices.length ? list : h('p', { class: 'hint', textContent: 'No encontré voces instaladas.' }),
  ];
  if (engine.openVoiceSettings) {
    nodes.push(spacer('height:.8rem'), button('Abrir ajustes de voz de Android', () => engine.openVoiceSettings!(), 'btn'));
  }
  openSheet(...nodes);
});

// Temporizador para dormir
$('chipSleep').addEventListener('click', () => {
  const grid = h('div', { class: 'grid-opts' });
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
  };
  for (const m of [5, 15, 30, 45, 60, 90]) grid.append(button(`${m} min`, () => set(`${m} min`, m), 'chip'));
  const nodes: Node[] = [h('h3', { textContent: 'Apagar automáticamente' }), grid];
  if (nextSectionStart(current) > 0) nodes.push(button('Al terminar el capítulo', () => set('fin cap.', 0, true), 'btn'), spacer('height:.5rem'));
  if (sleepLabel) nodes.push(button('Desactivar', () => set('', 0), 'btn danger'));
  openSheet(...nodes);
});

// Búsqueda
$('chipSearch').addEventListener('click', () => {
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
      const b = h('button', {},
        h('span', {},
          '…' + text.slice(Math.max(0, pos - 40), pos),
          h('mark', { textContent: text.slice(pos, pos + q.length) }),
          text.slice(pos + q.length, pos + q.length + 60) + '…',
        ),
        h('span', { class: 'meta', textContent: content!.pageStarts.length ? `pág. ${pageAt(i)}` : `${Math.round((i / content!.chunks.length) * 100)}%` }),
      );
      b.addEventListener('click', () => { closeSheet(); void jump(i); });
      results.append(h('li', {}, b));
    }
  };
  let t: ReturnType<typeof setTimeout>;
  input.addEventListener('input', () => { clearTimeout(t); t = setTimeout(run, 250); });
  openSheet(h('h3', { textContent: 'Buscar en el libro' }), h('div', { class: 'row' }, input), info, results);
  setTimeout(() => input.focus(), 100);
});

// ─────────────────────────── eventos del motor ───────────────────────────
function attachEngine() {
  engine.on(e => {
    if (e.type === 'progress') {
      if (!content) return;
      current = e.index;
      renderReader();
      updatePlayer();
      savePosition();
    } else {
      playing = e.playing;
      if (e.reason === 'ended') setStatus('✓ Fin del documento.');
      else if (e.reason === 'sleep') { setStatus('🌙 Pausado por el temporizador.'); sleepLabel = ''; }
      else if (e.reason === 'focus') setStatus('Pausado: otra app está usando el audio.');
      else if (e.reason === 'noisy') setStatus('Pausado: se desconectaron los audífonos.');
      else if (e.reason === 'error') setStatus(`Error de voz${e.message ? `: ${e.message}` : ''}`);
      else setStatus('');
      updatePlayer();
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
    savePosition();
  }
});

// ─────────────────────────── arranque ───────────────────────────
async function start() {
  rate = await getSetting('rate', 1);
  voiceId = await getSetting<string | null>('voiceId', null);
  try {
    engine = await createEngine();
  } catch (err) {
    alert((err as Error).message);
    return;
  }
  attachEngine();
  $('engineInfo').textContent = engine.kind === 'native'
    ? 'Voz de Android · sigue leyendo con la pantalla apagada'
    : 'Versión web · en el celular usa la app para leer en segundo plano';

  // Abre directo el libro que estaba sonando (o la ruta actual).
  const st = await engine.state();
  const routeId = location.hash.match(/^#\/libro\/(.+)$/)?.[1];
  history.replaceState({ view: 'library' }, '', location.pathname);
  await renderLibrary();
  const target = routeId || (st.playing ? st.bookId : null);
  if (target) await openBook(target);
}

void start();
