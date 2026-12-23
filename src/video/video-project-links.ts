interface MediaIdentity {
  name: string;
  size: number;
  lastModified: number;
  fingerprint: string;
}

export interface LinkedProjectMedia {
  localscribeLink: string;
  handle: FileSystemFileHandle;
  identity: MediaIdentity;
  sourceModified: number;
}

const links = new WeakMap<Blob, LinkedProjectMedia>();

export class MissingLinkedMedia extends Error {
  constructor(readonly link: LinkedProjectMedia) {
    super(`Relink “${link.identity.name}” to open this project.`);
  }
}

export function linkedProjectMedia(value: Blob): LinkedProjectMedia | undefined {
  return links.get(value);
}

export function isLinkedProjectMedia(value: object): value is LinkedProjectMedia {
  return 'localscribeLink' in value && typeof value.localscribeLink === 'string' && 'handle' in value && 'identity' in value;
}

async function fingerprint(file: File): Promise<string> {
  const block = 64 * 1024;
  const bytes = await new Blob([file.slice(0, block), file.slice(Math.max(block, file.size - block))]).arrayBuffer();
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
    .map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function linkProjectFile(handle: FileSystemFileHandle): Promise<File> {
  const file = await handle.getFile();
  links.set(file, { localscribeLink: crypto.randomUUID(), handle, sourceModified: file.lastModified, identity: {
    name: file.name, size: file.size, lastModified: file.lastModified, fingerprint: await fingerprint(file),
  } });
  return file;
}

export async function openLinkedMedia(link: LinkedProjectMedia): Promise<File> {
  try {
    const file = await link.handle.getFile();
    const { identity } = link;
    if (file.size !== identity.size || file.lastModified !== (link.sourceModified ?? identity.lastModified) ||
      await fingerprint(file) !== identity.fingerprint) throw new MissingLinkedMedia(link);
    // Preserve the timeline's media identity when the same contents are moved or renamed.
    const source = file.name === identity.name && file.lastModified === identity.lastModified ? file
      : new File([file], identity.name, { type: file.type, lastModified: identity.lastModified });
    links.set(source, link);
    return source;
  } catch {
    throw new MissingLinkedMedia(link);
  }
}

export async function replaceLinkedHandle(link: LinkedProjectMedia, handle: FileSystemFileHandle): Promise<LinkedProjectMedia> {
  const file = await handle.getFile();
  if (file.size !== link.identity.size || await fingerprint(file) !== link.identity.fingerprint) {
    throw new Error(`“${file.name}” does not match the original “${link.identity.name}”.`);
  }
  return { ...link, handle, sourceModified: file.lastModified };
}

type LinkedFilePicker = (options: { multiple: boolean }) => Promise<FileSystemFileHandle[]>;

export function linkedFilePicker(): LinkedFilePicker | undefined {
  const picker = (window as Window & { showOpenFilePicker?: LinkedFilePicker }).showOpenFilePicker;
  return picker?.bind(window);
}
