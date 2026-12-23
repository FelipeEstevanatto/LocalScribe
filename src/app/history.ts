/**
 * Optional, local-only job and transcript history.
 *
 * The flag lives in localStorage so the UI can show the choice immediately,
 * but every transcript is stored in IndexedDB. Audio is never stored. Turning
 * history off deletes the existing database, so the promise in the UI is
 * literal: off means nothing is kept.
 */

import type { ExportSegment } from './exports.ts';

const DB_NAME = 'localscribe-history';
const DB_VERSION = 3;
const JOBS = 'jobs';
const STORE = 'entries';
const ENABLED_KEY = 'localscribe:history-enabled';
const MAX_ENTRIES = 50;

export interface SavedJob {
  audioAction?: import('../audio/audio-studio.ts').AudioAction;
  conversion?: import('../quick-tools/converter-catalog.ts').ConverterSettings;
  id: string;
  createdAt: number;
  fileName: string | null;
  view: import('./app-pages.ts').AppView;
  tool?: string;
  label: string;
  settings: string;
  controls: Record<string, string>;
}

export type HistoryItem = HistoryEntry | SavedJob;

export interface HistoryEntry {
  language?: string;
  clean?: boolean;
  cpu?: boolean;
  id: string;
  createdAt: number;
  modelId: string;
  modelName: string;
  variantId: string;
  fileName: string | null;
  duration: number;
  backend: string;
  text: string;
  segments: ExportSegment[];
  review?: Array<import('./review.ts').Decision | null>;
}

let dbPromise: Promise<IDBDatabase> | null = null;
let deletion: Promise<void> | null = null;

export function isHistoryEnabled(): boolean {
  try {
    return localStorage.getItem(ENABLED_KEY) === '1';
  } catch {
    return false;
  }
}

export function setHistoryEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(ENABLED_KEY, enabled ? '1' : '0');
  } catch {
    // Storage can be disabled; the UI will still reflect the in-memory choice.
  }
}

async function openDb(): Promise<IDBDatabase> {
  if (deletion) await deletion;
  if (!dbPromise) {
    if (typeof indexedDB === 'undefined') throw new Error('IndexedDB is not available in this browser.');
    let blocked = false;
    const pending = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(JOBS)) {
          db.createObjectStore(JOBS, { keyPath: 'id' }).createIndex('createdAt', 'createdAt');
        }
        if (!db.objectStoreNames.contains(STORE)) {
          const store = db.createObjectStore(STORE, { keyPath: 'id' });
          store.createIndex('createdAt', 'createdAt');
          return;
        }

        const store = request.transaction?.objectStore(STORE);
        if (store && !store.indexNames.contains('createdAt')) {
          store.createIndex('createdAt', 'createdAt');
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        if (blocked || dbPromise !== pending) {
          db.close();
          if (!blocked) reject(new Error('History storage closed during setup.'));
          return;
        }
        db.onclose = forgetConnection;
        db.onversionchange = () => {
          forgetConnection();
          db.close();
        };
        resolve(db);
      };

      request.onerror = () => reject(request.error ?? new Error('Could not open history storage.'));
      request.onblocked = () => {
        blocked = true;
        reject(new Error('History storage is blocked by another tab.'));
      };
    });
    function forgetConnection(): void {
      if (dbPromise === pending) dbPromise = null;
    }
    dbPromise = pending;
    void pending.catch(forgetConnection);
  }

  return dbPromise;
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('History storage failed.'));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new Error('History storage failed.'));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error('History storage was aborted.'));
  });
}

export async function listHistory(limit = MAX_ENTRIES): Promise<HistoryItem[]> {
  const db = await openDb();
  const transaction = db.transaction([STORE, JOBS], 'readonly');
  const jobs = requestToPromise(transaction.objectStore(JOBS).getAll() as IDBRequest<SavedJob[]>);
  const done = transactionDone(transaction);
  const index = transaction.objectStore(STORE).index('createdAt');
  const request = index.openCursor(null, 'prev');
  const entries: HistoryEntry[] = [];

  await new Promise<void>((resolve, reject) => {
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor || entries.length >= limit) {
        resolve();
        return;
      }
      entries.push(cursor.value as HistoryEntry);
      cursor.continue();
    };
    request.onerror = () => reject(request.error ?? new Error('Could not read history.'));
  });

  await done;
  return [...entries, ...await jobs].sort((a, b) => b.createdAt - a.createdAt);
}

export async function getHistory(id: string): Promise<HistoryEntry | null> {
  const db = await openDb();
  const transaction = db.transaction(STORE, 'readonly');
  const done = transactionDone(transaction);
  const result = await requestToPromise(
    transaction.objectStore(STORE).get(id) as IDBRequest<HistoryEntry | undefined>,
  );
  await done;
  return result ?? null;
}

export async function saveHistory(entry: HistoryItem): Promise<void> {
  const db = await openDb();

  const store = 'view' in entry ? JOBS : STORE;
  const write = db.transaction(store, 'readwrite');
  write.objectStore(store).put(entry);
  await transactionDone(write);

  // Keep the list bounded. The index is ordered oldest first.
  const read = db.transaction(store, 'readonly');
  const keys = await requestToPromise(
    read.objectStore(store).index('createdAt').getAllKeys(),
  );
  await transactionDone(read);

  if (keys.length > MAX_ENTRIES) {
    const cleanup = db.transaction(store, 'readwrite');
    const cleanupStore = cleanup.objectStore(store);
    for (const key of keys.slice(0, keys.length - MAX_ENTRIES)) cleanupStore.delete(key);
    await transactionDone(cleanup);
  }
}

export async function deleteHistory(id: string): Promise<void> {
  const db = await openDb();
  const transaction = db.transaction([STORE, JOBS], 'readwrite');
  transaction.objectStore(JOBS).delete(id);
  transaction.objectStore(STORE).delete(id);
  await transactionDone(transaction);
}

export async function clearHistory(): Promise<void> {
  const db = await openDb();
  const transaction = db.transaction([STORE, JOBS], 'readwrite');
  transaction.objectStore(JOBS).clear();
  transaction.objectStore(STORE).clear();
  await transactionDone(transaction);
}

export function deleteHistoryDatabase(onBlocked?: () => void): Promise<void> {
  if (deletion) return deletion;
  const connection = dbPromise;
  dbPromise = null;
  deletion = (async () => {
    const db = await connection?.catch(() => null);
    db?.close();
    if (typeof indexedDB === 'undefined') {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(DB_NAME);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error ?? new Error('Could not delete history.'));
      request.onblocked = () => onBlocked?.();
    });
  })().finally(() => { deletion = null; });
  return deletion;
}

export function newHistoryId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID();
  }
  return `h-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
