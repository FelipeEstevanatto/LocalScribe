/**
 * Persistent derived-media cache for the video editor.
 *
 * Filmstrips, posters, waveform peaks, and preview proxies are expensive to
 * regenerate but safe to keep across projects. They are stored separately
 * from project payloads and keyed by the source file's media key.
 */

const DATABASE = 'localscribe.video-assets';
const STORE = 'assets';
const METADATA = 'asset-metadata';
const TOTAL = '';
const VERSION = 2;
const MAX_CACHE_BYTES = 512 * 1024 * 1024;

interface CacheRecord<T = unknown> {
  key: string;
  value: T;
  updatedAt: number;
}

interface CacheMetadata {
  key: string;
  bytes: number;
  updatedAt?: number;
}

function assetBytes(value: unknown): number {
  if (value instanceof Blob) return value.size;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value.byteLength;
  if (value && typeof value === 'object') {
    return Object.values(value).reduce<number>((sum, item) => sum + assetBytes(item), 0);
  }
  return 0;
}

let database: Promise<IDBDatabase> | null = null;

function openDatabase(): Promise<IDBDatabase> {
  if (database) return database;
  database = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('Asset caching is unavailable.'));
      return;
    }
    const request = indexedDB.open(DATABASE, VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'key' });
      if (!db.objectStoreNames.contains(METADATA)) {
        const metadata = db.createObjectStore(METADATA, { keyPath: 'key' });
        metadata.createIndex('updatedAt', 'updatedAt');
        // Migrate old caches one record at a time. Future pruning reads metadata only.
        let total = 0;
        const scan = request.transaction!.objectStore(STORE).openCursor();
        scan.onsuccess = () => {
          const cursor = scan.result;
          if (!cursor) {
            metadata.put({ key: TOTAL, bytes: total });
            return;
          }
          const { key, value, updatedAt } = cursor.value as CacheRecord;
          const bytes = assetBytes(value);
          total += bytes;
          metadata.put({ key, bytes, updatedAt } satisfies CacheMetadata);
          cursor.continue();
        };
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        database = null;
      };
      resolve(db);
    };
    request.onerror = () => reject(request.error ?? new Error('Could not open the asset cache.'));
    request.onblocked = () => reject(new Error('Close other LocalScribe tabs, then try again.'));
  });
  database.catch(() => {
    database = null;
  });
  return database;
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Asset cache request failed.'));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('Asset cache write failed.'));
    transaction.onabort = () => reject(transaction.error ?? new Error('Asset cache write was cancelled.'));
  });
}

/** Read a cached value. Cache misses and storage failures both return null. */
export async function readCachedAsset<T>(key: string): Promise<T | null> {
  try {
    const db = await openDatabase();
    const transaction = db.transaction(STORE, 'readonly');
    const record = await requestResult(
      transaction.objectStore(STORE).get(key) as IDBRequest<CacheRecord<T> | undefined>,
    );
    return record?.value ?? null;
  } catch {
    return null;
  }
}

/** Evict by age using only the metadata index and keep the byte count atomic. */
function evictAssets(
  store: IDBObjectStore, metadata: IDBObjectStore, total: number, maxBytes: number, keep?: string,
): Promise<number> {
  if (total <= maxBytes) return Promise.resolve(total);
  return new Promise((resolve, reject) => {
    const request = metadata.index('updatedAt').openCursor();
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor || total <= maxBytes) {
        resolve(total);
        return;
      }
      const entry = cursor.value as CacheMetadata;
      if (entry.key !== keep) {
        total -= entry.bytes;
        store.delete(entry.key);
        cursor.delete();
      }
      cursor.continue();
    };
  });
}

function metadataAt(metadata: IDBObjectStore, key: string): Promise<CacheMetadata | undefined> {
  return requestResult(metadata.get(key));
}

/** Write a cached value. Storage failures are non-fatal. */
export async function writeCachedAsset<T>(key: string, value: T): Promise<boolean> {
  try {
    const bytes = assetBytes(value);
    if (bytes > MAX_CACHE_BYTES) return false;
    const db = await openDatabase();
    const transaction = db.transaction([STORE, METADATA], 'readwrite');
    const store = transaction.objectStore(STORE);
    const metadata = transaction.objectStore(METADATA);
    const [total, previous] = await Promise.all([metadataAt(metadata, TOTAL), metadataAt(metadata, key)]);
    const projected = (total?.bytes ?? 0) - (previous?.bytes ?? 0) + bytes;
    const retained = await evictAssets(store, metadata, projected, MAX_CACHE_BYTES, key);
    const updatedAt = Date.now();
    store.put({ key, value, updatedAt } satisfies CacheRecord<T>);
    metadata.put({ key, bytes, updatedAt } satisfies CacheMetadata);
    metadata.put({ key: TOTAL, bytes: retained } satisfies CacheMetadata);
    await transactionDone(transaction);
    return true;
  } catch {
    // Quota, private mode, and blocked upgrades must never break editing.
    return false;
  }
}

export async function deleteCachedAsset(key: string): Promise<void> {
  try {
    const db = await openDatabase();
    const transaction = db.transaction([STORE, METADATA], 'readwrite');
    const metadata = transaction.objectStore(METADATA);
    const [total, previous] = await Promise.all([metadataAt(metadata, TOTAL), metadataAt(metadata, key)]);
    transaction.objectStore(STORE).delete(key);
    metadata.delete(key);
    metadata.put({ key: TOTAL, bytes: (total?.bytes ?? 0) - (previous?.bytes ?? 0) } satisfies CacheMetadata);
    await transactionDone(transaction);
  } catch {
    // Optional cache.
  }
}

/** Keep the cache bounded. Oldest entries are dropped first. */
export async function pruneCachedAssets(maxBytes = MAX_CACHE_BYTES): Promise<void> {
  try {
    const db = await openDatabase();
    const transaction = db.transaction([STORE, METADATA], 'readwrite');
    const store = transaction.objectStore(STORE);
    const metadata = transaction.objectStore(METADATA);
    const total = (await metadataAt(metadata, TOTAL))?.bytes ?? 0;
    if (total <= maxBytes) return;
    const retained = await evictAssets(store, metadata, total, maxBytes);
    metadata.put({ key: TOTAL, bytes: retained } satisfies CacheMetadata);
    await transactionDone(transaction);
  } catch {
    // Optional maintenance.
  }
}
