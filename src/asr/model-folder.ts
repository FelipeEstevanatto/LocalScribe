// The window requests access. ASR workers can reopen the structured-cloned
// handle in IndexedDB, but must never try to prompt for permission.
type Directory = FileSystemDirectoryHandle & {
  queryPermission(options: { mode: 'readwrite' }): Promise<PermissionState>;
  requestPermission(options: { mode: 'readwrite' }): Promise<PermissionState>;
};
type PickerWindow = Window & {
  showDirectoryPicker?: (options: { mode: 'readwrite'; id: string }) => Promise<Directory>;
};

export const MODEL_CACHE_NAME = 'fluid-speech-pro-cache';
const SUBDIRECTORY = 'LocalScribe Models';
const ACCESS = { mode: 'readwrite' } as const;

export interface ModelFolder {
  parent: Directory | null;
  directory: FileSystemDirectoryHandle | null;
}

export function folderPickerSupported(): boolean {
  return typeof (window as PickerWindow).showDirectoryPicker === 'function';
}

async function savedParent(update?: Directory | null): Promise<Directory | null> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('localscribe-model-folder', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('settings');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise<Directory | null>((resolve, reject) => {
      const tx = db.transaction('settings', update === undefined ? 'readonly' : 'readwrite');
      const settings = tx.objectStore('settings');
      if (update === null) settings.delete('parent');
      else if (update) settings.put(update, 'parent');
      const request = settings.get('parent');
      tx.oncomplete = () => resolve(request.result ?? null);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export async function modelFolder(): Promise<ModelFolder> {
  const parent = await savedParent().catch(() => null);
  if (parent) {
    try {
      if (await parent.queryPermission(ACCESS) === 'granted') {
        return { parent, directory: await parent.getDirectoryHandle(SUBDIRECTORY) };
      }
    } catch {
      // The drive may be disconnected or the directory may have moved.
    }
  }
  return { parent, directory: null };
}

export async function connectModelFolder(previous?: Directory): Promise<void> {
  const parent = previous ?? await (window as PickerWindow).showDirectoryPicker!({
    id: 'localscribe-models', ...ACCESS,
  });
  if (await parent.requestPermission(ACCESS) !== 'granted') {
    throw new Error('Allow read and write access to save speech models in this folder.');
  }
  await parent.getDirectoryHandle(SUBDIRECTORY, { create: true });
  await savedParent(parent);
}

export async function disconnectModelFolder(): Promise<void> {
  await savedParent(null);
}

const HUB = 'https://huggingface.co/';
export type SpeechStore = 'speech' | 'transformers';

// Reversible names let the library be rediscovered after clearing site data.
// Keep paths short on Windows, including room for createWritable's temporary
// suffix. Encode literal punctuation before substituting common URL segments.
export function modelFilename(store: SpeechStore, url: string): string {
  if (!url.startsWith(HUB)) throw new Error('Expected a Hugging Face model URL.');
  const key = url.slice(HUB.length).replace(/[A-Z~]/g, c => '~' + c.toLowerCase());
  const compact = encodeURIComponent(key).replaceAll('!', '%21')
    .replaceAll('%2Fresolve%2F', '!').replaceAll('%2F', '+')
    .replaceAll('%3A%3Achunk%3A', '@').replaceAll('%3A%3Acomplete', '=');
  return (store === 'speech' ? 'ls1s-' : 'ls1t-') + compact + '.bin';
}

export function modelFileUrl(store: SpeechStore, name: string): string | null {
  const prefix = store === 'speech' ? 'ls1s-' : 'ls1t-';
  if (!name.startsWith(prefix) || !name.endsWith('.bin')) return null;
  try {
    const expanded = name.slice(prefix.length, -4)
      .replaceAll('!', '/resolve/').replaceAll('+', '/')
      .replaceAll('@', '::chunk:').replaceAll('=', '::complete');
    const key = decodeURIComponent(expanded).replace(/~(.)/g, (_, c: string) => c.toUpperCase());
    const url = HUB + key;
    return modelFilename(store, url) === name ? url : null;
  } catch {
    return null;
  }
}

export async function folderFiles(directory: FileSystemDirectoryHandle, store: SpeechStore) {
  const entries = directory as FileSystemDirectoryHandle & { values(): AsyncIterable<FileSystemHandle> };
  const files = new Map<string, FileSystemFileHandle>();
  for await (const entry of entries.values()) {
    if (entry.kind !== 'file') continue;
    const url = modelFileUrl(store, entry.name);
    if (url) files.set(url, entry as FileSystemFileHandle);
  }
  return files;
}

export class SpeechCache {
  constructor(
    readonly store: SpeechStore,
    readonly browser: Cache | null,
    readonly folder: FileSystemDirectoryHandle | null,
    private readonly warn?: (message: string) => void,
  ) {}

  private async file(url: string): Promise<File | undefined> {
    if (!this.folder || !url.startsWith(HUB)) return;
    try {
      const handle = await this.folder.getFileHandle(modelFilename(this.store, url));
      const file = await handle.getFile();
      if (file.size > 0) return file;
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error;
    }
  }

  async match(url: string): Promise<Response | undefined> {
    const file = await this.file(url);
    if (file) return new Response(file, { headers: { 'content-length': String(file.size) } });
    return this.browser?.match(url);
  }

  // Keep large local chunks file-backed through ONNX session creation.
  async blob(url: string): Promise<Blob | undefined> {
    return await this.file(url) ?? (await this.browser?.match(url))?.blob();
  }

  async put(url: string, response: Response): Promise<void> {
    if (!this.folder || !url.startsWith(HUB)) {
      if (!this.browser) throw new Error('Browser cache unavailable.');
      return this.browser.put(url, response);
    }
    try {
      if (!response.body) throw new Error('Empty model response.');
      const handle = await this.folder.getFileHandle(modelFilename(this.store, url), { create: true });
      // createWritable commits on close. pipeTo aborts on a failed transfer.
      await response.body.pipeTo(await handle.createWritable());
    } catch (error) {
      this.warn?.('Could not save all model files. Check folder permissions and free space.');
      throw error;
    }
  }

  async keys(): Promise<string[]> {
    const keys = (await this.browser?.keys() ?? []).map(request => request.url);
    if (!this.folder) return keys;
    return [...new Set([...keys, ...(await folderFiles(this.folder, this.store)).keys()])];
  }

  async delete(url: string): Promise<boolean> {
    let deleted = false;
    if (this.folder && url.startsWith(HUB)) {
      try {
        await this.folder.removeEntry(modelFilename(this.store, url));
        deleted = true;
      } catch (error) {
        if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error;
      }
    }
    return await this.browser?.delete(url) || deleted;
  }
}

export async function openSpeechCache(
  store: SpeechStore, folder: FileSystemDirectoryHandle | null, warn?: (message: string) => void,
): Promise<SpeechCache | null> {
  let browser: Cache | null = null;
  try {
    browser = await caches.open(store === 'speech' ? MODEL_CACHE_NAME : 'transformers-cache');
  } catch {
    // A selected folder can work even if Cache Storage is unavailable.
  }
  return browser || folder ? new SpeechCache(store, browser, folder, warn) : null;
}
