import type { BookContent, BookMeta } from '../types';

const DB_NAME = 'audiolibro';
const VERSION = 2;
let dbPromise: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('books')) db.createObjectStore('books', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('content')) db.createObjectStore('content', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('settings')) db.createObjectStore('settings');
        // v2: audio de los audiolibros grabados (solo en la versión web; en Android va a archivos).
        if (!db.objectStoreNames.contains('audio')) db.createObjectStore('audio');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

function wrap<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function store(name: string, mode: IDBTransactionMode = 'readonly') {
  return (await open()).transaction(name, mode).objectStore(name);
}

export async function listBooks(): Promise<BookMeta[]> {
  const all = await wrap((await store('books')).getAll() as IDBRequest<BookMeta[]>);
  return all.sort((a, b) => b.lastOpenedAt - a.lastOpenedAt);
}

export async function getBook(id: string): Promise<BookMeta | undefined> {
  return wrap((await store('books')).get(id) as IDBRequest<BookMeta | undefined>);
}

export async function getContent(id: string): Promise<BookContent | undefined> {
  return wrap((await store('content')).get(id) as IDBRequest<BookContent | undefined>);
}

export async function saveBook(meta: BookMeta, content?: BookContent): Promise<void> {
  const db = await open();
  const names = content ? ['books', 'content'] : ['books'];
  const tx = db.transaction(names, 'readwrite');
  tx.objectStore('books').put(meta);
  if (content) tx.objectStore('content').put(content);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export async function deleteBook(id: string): Promise<void> {
  const db = await open();
  const tx = db.transaction(['books', 'content'], 'readwrite');
  tx.objectStore('books').delete(id);
  tx.objectStore('content').delete(id);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getSetting<T>(key: string, fallback: T): Promise<T> {
  const v = await wrap((await store('settings')).get(key));
  return (v as T) ?? fallback;
}

export async function setSetting<T>(key: string, value: T): Promise<void> {
  await wrap((await store('settings', 'readwrite')).put(value as unknown, key));
}

/** Pide al sistema que no borre los datos cuando falte espacio. */
export async function requestPersistence(): Promise<void> {
  try { await navigator.storage?.persist?.(); } catch { /* opcional */ }
}

export async function putAudio(key: string, blob: Blob): Promise<void> {
  await wrap((await store('audio', 'readwrite')).put(blob, key));
}

export async function getAudio(key: string): Promise<Blob | undefined> {
  return wrap((await store('audio')).get(key) as IDBRequest<Blob | undefined>);
}

/** Borra todo el audio guardado de un libro (claves "<id>/…"). */
export async function deleteAudioOf(bookId: string): Promise<void> {
  await wrap((await store('audio', 'readwrite')).delete(IDBKeyRange.bound(`${bookId}/`, `${bookId}/\uffff`)));
}
