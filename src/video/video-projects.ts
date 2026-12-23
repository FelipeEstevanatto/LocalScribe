/**
 * Local project storage for the video editor.
 *
 * Project summaries live in one IndexedDB store so the Projects menu never
 * has to read media blobs. The editor state lives in a second store keyed by
 * the same id, with each media Blob replaced by a key into a third store, so
 * a save writes a Blob only the first time it is seen. Re-storing every Blob
 * on each autosave took 0.4 to 1.5 s for 1 GB of media. A fourth store lists
 * the keys each project uses, so media no project uses is deleted. Payloads
 * saved before this keep their Blobs inline until their next save. Nothing
 * leaves the browser.
 */

import { isLinkedProjectMedia, linkedProjectMedia, openLinkedMedia, replaceLinkedHandle, type LinkedProjectMedia } from './video-project-links.ts';

export interface VideoProjectSummary {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  width: number;
  height: number;
  fps: number;
  duration: number;
  /** Approximate bytes stored in IndexedDB, including media and filmstrips. */
  bytes: number;
}

export interface VideoProject extends VideoProjectSummary {
  version: 1;
  data: unknown;
}

const DATABASE = 'localscribe.video-projects';
const VERSION = 2;
const SUMMARIES = 'projects';
const PAYLOADS = 'payloads';
const MEDIA = 'media';
const REFS = 'media-refs';
const ALL_STORES = [SUMMARIES, PAYLOADS, MEDIA, REFS];

/** A Blob in a saved payload, stored once in the media store. */
interface MediaRef {
  localscribeMedia: string;
}

/** Media key of each Blob already in the media store (saved or loaded here). */
const storedKeys = new WeakMap<Blob, string>();

function isMediaRef(value: unknown): value is MediaRef {
  return typeof value === 'object' && value !== null && typeof (value as MediaRef).localscribeMedia === 'string'
    && Object.keys(value).length === 1;
}

/**
 * Copy the project data with each Blob replaced by a media reference. Typed
 * arrays and other values are kept as they are (structured clone copies
 * them). Shared objects stay shared.
 */
function withMediaRefs(data: unknown, found: Map<string, Blob>): unknown {
  const copies = new Map<object, unknown>();
  const visit = (value: unknown): unknown => {
    if (!value || typeof value !== 'object') return value;
    if (value instanceof Blob) {
      const linked = linkedProjectMedia(value);
      if (linked) return linked;
      let key = storedKeys.get(value);
      if (!key) {
        key = [...found].find(([, blob]) => blob === value)?.[0] ?? crypto.randomUUID();
      }
      found.set(key, value);
      return { localscribeMedia: key } satisfies MediaRef;
    }
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof Date || value instanceof RegExp) return value;
    const seen = copies.get(value);
    if (seen !== undefined) return seen;
    if (Array.isArray(value)) {
      const copy: unknown[] = [];
      copies.set(value, copy);
      for (const item of value) copy.push(visit(item));
      return copy;
    }
    if (value instanceof Map || value instanceof Set) return value;
    const copy: Record<string, unknown> = {};
    copies.set(value, copy);
    for (const [key, item] of Object.entries(value)) copy[key] = visit(item);
    return copy;
  };
  return visit(data);
}

/** Replace media references with their Blobs, in place. */
function withBlobs(data: unknown, media: Map<string, Blob>, linked: Map<string, File>): unknown {
  const done = new Set<object>();
  const visit = (value: unknown): unknown => {
    if (!value || typeof value !== 'object') return value;
    if (isLinkedProjectMedia(value)) return linked.get(value.localscribeLink);
    if (isMediaRef(value)) {
      const blob = media.get(value.localscribeMedia);
      if (!blob) throw new Error('A media file of this project is missing from local storage.');
      return blob;
    }
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof Blob || done.has(value)) return value;
    done.add(value);
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) value[i] = visit(value[i]);
      return value;
    }
    if (value instanceof Map || value instanceof Set || value instanceof Date) return value;
    for (const [key, item] of Object.entries(value)) (value as Record<string, unknown>)[key] = visit(item);
    return value;
  };
  return visit(data);
}

/** Media keys referenced in a stored payload. */
function referencedKeys(data: unknown, linked: Map<string, LinkedProjectMedia>): Set<string> {
  const keys = new Set<string>();
  const done = new Set<object>();
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object' || done.has(value)) return;
    if (isLinkedProjectMedia(value)) {
      linked.set(value.localscribeLink, value);
      return;
    }
    if (isMediaRef(value)) {
      keys.add(value.localscribeMedia);
      return;
    }
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof Blob) return;
    done.add(value);
    for (const item of Array.isArray(value) ? value : Object.values(value)) visit(item);
  };
  visit(data);
  return keys;
}
let database: Promise<IDBDatabase> | null = null;

function openDatabase(): Promise<IDBDatabase> {
  if (database) return database;
  database = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('This browser cannot store projects locally.'));
      return;
    }
    const request = indexedDB.open(DATABASE, VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(SUMMARIES)) db.createObjectStore(SUMMARIES, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(PAYLOADS)) db.createObjectStore(PAYLOADS, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(MEDIA)) db.createObjectStore(MEDIA, { keyPath: 'key' });
      if (!db.objectStoreNames.contains(REFS)) db.createObjectStore(REFS, { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Could not open local project storage.'));
    request.onblocked = () => reject(new Error('Close other LocalScribe tabs, then try again.'));
  });
  database.catch(() => {
    database = null;
  });
  return database;
}

function finished(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('Local project storage failed.'));
    transaction.onabort = () => reject(transaction.error ?? new Error('Saving the project was cancelled.'));
  });
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Local project storage failed.'));
  });
}

export async function listVideoProjects(): Promise<VideoProjectSummary[]> {
  const db = await openDatabase();
  const transaction = db.transaction(SUMMARIES, 'readonly');
  const rows = await requestResult(transaction.objectStore(SUMMARIES).getAll() as IDBRequest<VideoProjectSummary[]>);
  return rows
    .map((row) => ({ ...row, bytes: Number(row.bytes) || 0 }))
    .sort((a, b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name));
}

export async function saveVideoProject(project: VideoProject): Promise<void> {
  const db = await openDatabase();
  const { data, ...summary } = project;
  const media = new Map<string, Blob>();
  const stored = withMediaRefs(data, media);
  const transaction = db.transaction(ALL_STORES, 'readwrite');
  const done = finished(transaction);
  const mediaStore = transaction.objectStore(MEDIA);
  const refs = transaction.objectStore(REFS);
  // Only Blobs this page has not stored or loaded yet are written.
  const added: [Blob, string][] = [];
  for (const [key, blob] of media) {
    if (storedKeys.get(blob) === key) continue;
    mediaStore.put({ key, blob });
    added.push([blob, key]);
  }
  transaction.objectStore(SUMMARIES).put(summary);
  transaction.objectStore(PAYLOADS).put({ id: project.id, data: stored });
  const keys = [...media.keys()];
  const previous = await requestResult(refs.get(project.id) as IDBRequest<{ id: string; keys: string[] } | undefined>);
  refs.put({ id: project.id, keys });
  const dropped = (previous?.keys ?? []).filter((key) => !media.has(key));
  if (dropped.length) await deleteUnusedMedia(refs, mediaStore, dropped, project.id);
  await done;
  for (const [blob, key] of added) storedKeys.set(blob, key);
}

/** Delete media keys that no project other than `except` references. */
async function deleteUnusedMedia(refs: IDBObjectStore, mediaStore: IDBObjectStore, keys: string[], except: string): Promise<void> {
  const all = await requestResult(refs.getAll() as IDBRequest<{ id: string; keys: string[] }[]>);
  const used = new Set(all.filter((row) => row.id !== except).flatMap((row) => row.keys));
  for (const key of keys) if (!used.has(key)) mediaStore.delete(key);
}

export async function loadVideoProject(id: string): Promise<VideoProject | null> {
  const db = await openDatabase();
  const transaction = db.transaction(ALL_STORES, 'readonly');
  const [summary, payload] = await Promise.all([
    requestResult(transaction.objectStore(SUMMARIES).get(id) as IDBRequest<VideoProjectSummary | undefined>),
    requestResult(transaction.objectStore(PAYLOADS).get(id) as IDBRequest<{ id: string; data: unknown } | undefined>),
  ]);
  if (!summary || !payload) return null;
  const linked = new Map<string, LinkedProjectMedia>();
  const keys = [...referencedKeys(payload.data, linked)];
  const mediaStore = transaction.objectStore(MEDIA);
  const rows = await Promise.all(keys.map((key) => requestResult(mediaStore.get(key) as IDBRequest<{ key: string; blob: Blob } | undefined>)));
  const media = new Map<string, Blob>();
  for (const row of rows) {
    if (!row) continue;
    media.set(row.key, row.blob);
    storedKeys.set(row.blob, row.key);
  }
  const linkedFiles = new Map<string, File>();
  for (const [key, link] of linked) linkedFiles.set(key, await openLinkedMedia(link));
  return { ...summary, version: 1, data: withBlobs(payload.data, media, linkedFiles) };
}

/** Validate the replacement before updating any persisted reference. */
export async function relinkVideoProjectMedia(id: string, link: LinkedProjectMedia, handle: FileSystemFileHandle): Promise<void> {
  const replacement = await replaceLinkedHandle(link, handle);
  const db = await openDatabase();
  const transaction = db.transaction(PAYLOADS, 'readwrite');
  const store = transaction.objectStore(PAYLOADS);
  const payload = await requestResult(store.get(id) as IDBRequest<{ id: string; data: unknown } | undefined>);
  if (!payload) throw new Error('This project is no longer saved.');
  function replace(value: unknown, visited = new Set<object>()): void {
    if (!value || typeof value !== 'object' || visited.has(value) || value instanceof Blob || ArrayBuffer.isView(value)) return;
    if (isLinkedProjectMedia(value)) {
      if (value.localscribeLink === link.localscribeLink) {
        value.handle = replacement.handle;
        value.sourceModified = replacement.sourceModified;
      }
      return;
    }
    visited.add(value);
    for (const child of Object.values(value)) replace(child, visited);
  }
  replace(payload.data);
  store.put(payload);
  await finished(transaction);
}

export async function deleteVideoProject(id: string): Promise<void> {
  const db = await openDatabase();
  const transaction = db.transaction(ALL_STORES, 'readwrite');
  const done = finished(transaction);
  transaction.objectStore(SUMMARIES).delete(id);
  transaction.objectStore(PAYLOADS).delete(id);
  const refs = transaction.objectStore(REFS);
  const previous = await requestResult(refs.get(id) as IDBRequest<{ id: string; keys: string[] } | undefined>);
  refs.delete(id);
  if (previous?.keys.length) await deleteUnusedMedia(refs, transaction.objectStore(MEDIA), previous.keys, id);
  await done;
}
