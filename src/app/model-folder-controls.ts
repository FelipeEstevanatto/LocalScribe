import { connectModelFolder, disconnectModelFolder, folderPickerSupported, modelFolder } from '../asr/model-folder.ts';
import { formatBytes } from '../asr/audio.ts';
import { translateUi } from './i18n.ts';
import { byId } from './dom.ts';

let revision = 0;
let updating = false;

export async function renderFolderControls(
  bytes: number,
  canMove: boolean,
  idle: () => boolean,
  moveModels: (directory: FileSystemDirectoryHandle, progress: (done: number, total: number) => void) => Promise<number>,
  onChange: () => Promise<void>,
): Promise<void> {
  const render = ++revision;
  const supported = folderPickerSupported();
  const { brave } = navigator as Navigator & { brave?: { isBrave?: () => Promise<boolean> } };
  const desktop = !/Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  const [folder, showBraveHelp] = await Promise.all([
    modelFolder(),
    !supported && desktop && window.isSecureContext && (brave?.isBrave?.().catch(() => false) ?? false),
  ]);
  const { parent, directory } = folder;
  if (revision !== render) return;
  const move = byId<HTMLButtonElement>('model-folder-move');
  const status = byId<HTMLElement>('model-folder-move-status');
  move.hidden = !directory || !canMove;
  const choose = byId<HTMLButtonElement>('model-folder-choose');
  const disconnect = byId<HTMLButtonElement>('model-folder-disconnect');
  const reconnect = byId<HTMLButtonElement>('model-folder-reconnect');
  const location = byId<HTMLElement>('model-folder-location');
  const note = byId<HTMLElement>('model-folder-note');
  const help = byId<HTMLElement>('brave-folder-help');
  help.hidden = !showBraveHelp || Boolean(directory);
  const copy = byId<HTMLButtonElement>('brave-folder-copy');
  copy.onclick = async () => {
    const url = byId<HTMLElement>('brave-folder-url');
    try {
      await navigator.clipboard.writeText(url.textContent!);
      copy.textContent = translateUi('Copied');
      setTimeout(() => { copy.textContent = translateUi('Copy address'); }, 2000);
    } catch {
      window.getSelection()?.selectAllChildren(url);
    }
  };
  choose.hidden = !supported;
  choose.textContent = parent ? 'Change folder' : 'Choose folder';
  disconnect.hidden = !parent;
  reconnect.hidden = !parent || Boolean(directory) || !help.hidden;
  location.textContent = directory && parent
    ? `${parent.name} / ${directory.name} · ${formatBytes(bytes)}`
    : parent ? `${parent.name} · Disconnected` : 'Browser storage';
  if (directory) {
    note.textContent = 'New speech models save here. Existing browser downloads stay available. Disconnecting keeps files on disk.';
  } else if (!help.hidden) {
    note.textContent = 'To enable folder access in Brave, turn on this experimental setting.';
  } else if (parent) {
    note.textContent = 'Using browser storage. Reconnect to access models on disk or choose another folder.';
  } else if (supported) {
    note.textContent = 'Save new downloads outside browser storage in a LocalScribe Models subfolder. Existing models stay where they are.';
  } else {
    note.textContent = 'Folder access is unavailable here. Use a desktop browser with folder access, such as Chrome or Edge.';
  }

  const change = async (action: () => Promise<void>, moving = false) => {
    if (updating) return;
    if (!idle()) {
      note.textContent = 'Wait for the current task to finish before changing folders.';
      return;
    }
    updating = true;
    status.hidden = !moving;
    move.disabled = choose.disabled = disconnect.disabled = reconnect.disabled = true;
    let refresh = moving;
    try {
      await action();
      refresh = true;
    } catch (error) {
      if (moving) {
        status.textContent = translateUi('Move incomplete. Check folder access, free space and conflicting files, then retry.');
        return;
      }
      note.textContent = error instanceof DOMException && error.name === 'AbortError'
        ? 'No change made. If no picker appeared, your browser may block folder access. Try desktop Chrome or Edge.'
        : 'Could not update the folder. Check site permissions, disk access and browser support, then try again.';
    } finally {
      updating = false;
      move.disabled = choose.disabled = disconnect.disabled = reconnect.disabled = false;
      if (refresh) await onChange();
    }
  };
  move.onclick = () => {
    if (!directory || !parent || updating) return;
    if (!idle()) {
      note.textContent = 'Wait for the current task to finish before moving models.';
      return;
    }
    const prompt = translateUi('Move all downloaded speech models, including partial downloads? Browser copies will be removed after verification.');
    if (!window.confirm(`${prompt}\n\n${parent.name} / ${directory.name}`)) return;
    void change(async () => {
      const moved = await moveModels(directory, (done, total) => {
        status.textContent = `${translateUi('Copying and verifying files')} · ${done} / ${total}`;
      });
      status.textContent = `${translateUi('Moved to folder')} · ${formatBytes(moved)}`;
    }, true);
  };
  choose.onclick = () => void change(() => connectModelFolder());
  reconnect.onclick = () => parent && void change(() => connectModelFolder(parent));
  disconnect.onclick = () => void change(disconnectModelFolder);
}
