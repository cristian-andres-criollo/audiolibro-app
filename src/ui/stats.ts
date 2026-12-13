import { getSetting, setSetting } from '../storage/db';

/** Segundos escuchados por día ("2026-12-13" → 1830). */
let log: Record<string, number> = {};
let lastAt = 0;
let saveTimer: ReturnType<typeof setTimeout> | null = null;

const dayKey = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export async function loadStats() {
  log = await getSetting<Record<string, number>>('listenLog', {});
}

/** Se llama con cada evento de lectura: suma el tiempo desde el anterior (máximo 30 s). */
export function tickListening(playing: boolean) {
  const now = Date.now();
  if (lastAt) {
    const d = Math.min(now - lastAt, 30_000);
    if (d > 0) {
      const k = dayKey();
      log[k] = (log[k] ?? 0) + d / 1000;
      if (!saveTimer) saveTimer = setTimeout(() => { saveTimer = null; void setSetting('listenLog', log); }, 5000);
    }
  }
  lastAt = playing ? now : 0;
}

export function todaySeconds(): number {
  return log[dayKey()] ?? 0;
}

/** Los últimos 7 días, del más antiguo a hoy. */
export function lastWeek(): number[] {
  const out: number[] = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    out.push(log[dayKey(d)] ?? 0);
  }
  return out;
}

/** Días seguidos escuchando al menos un minuto (hoy cuenta si ya escuchó; si no, desde ayer). */
export function streak(): number {
  let n = 0;
  const d = new Date();
  if ((log[dayKey(d)] ?? 0) < 60) d.setDate(d.getDate() - 1);
  while ((log[dayKey(d)] ?? 0) >= 60) {
    n++;
    d.setDate(d.getDate() - 1);
  }
  return n;
}
