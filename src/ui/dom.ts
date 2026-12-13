import { icon, type IconName } from './icons';

export const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

export type Child = Node | string | null | false | undefined;

export function h<K extends keyof HTMLElementTagNameMap>(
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

export function btn(cls: string, content: Child[], onClick: (e: MouseEvent) => void, label?: string) {
  const b = h('button', { class: cls }, ...content);
  if (label) b.ariaLabel = label;
  b.addEventListener('click', onClick);
  return b;
}

/** Rellena los elementos con data-icon="nombre". */
export function hydrateIcons(root: ParentNode = document) {
  root.querySelectorAll<HTMLElement>('[data-icon]').forEach(el => {
    if (el.querySelector('.ic')) return;
    el.insertAdjacentHTML('afterbegin', icon(el.dataset.icon as IconName, Number(el.dataset.size) || 22));
  });
}

export function bar(pct: number): HTMLElement {
  const b = h('div', { class: 'bar' }, h('div'));
  (b.firstChild as HTMLElement).style.width = `${Math.max(0, Math.min(100, pct))}%`;
  return b;
}

export function clock(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return hh ? `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}` : `${mm}:${String(ss).padStart(2, '0')}`;
}

export function humanDuration(seconds: number): string {
  const m = Math.round(seconds / 60);
  if (m < 1) return 'menos de 1 min';
  if (m < 60) return `${m} min`;
  const hh = Math.floor(m / 60);
  const mm = m % 60;
  return mm ? `${hh} h ${mm} min` : `${hh} h`;
}

export function newId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

let toastTimer: ReturnType<typeof setTimeout> | null = null;
export function toast(text: string, ms = 3200) {
  const t = $('toast');
  t.hidden = true;
  void t.offsetWidth; // reinicia la animación
  t.textContent = text;
  t.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

/** Vibración corta al tocar controles importantes (si el celular la permite). */
export function haptic(ms = 8) {
  try { navigator.vibrate?.(ms); } catch { /* opcional */ }
}
