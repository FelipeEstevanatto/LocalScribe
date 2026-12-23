import { AudioFfmpeg, AUDIO_FORMATS, saveBlobToFile, type AudioFormat, type MediaProbe } from '../audio/audio-ffmpeg.ts';
import { isAbortError } from '../app/errors.ts';
import { toolIcon, QUICK_KEYWORDS, QUICK_TOOLS, isImageTool, quickTool, type QuickTool } from './quick-catalog.ts';
import { VIDEO_FORMATS, clipRange, parseTime, processVideo, timeLabel, type ToolFile, type VideoFormat, type VideoOperation, type VideoOptions } from './quick-video.ts';
import { IMAGE_FORMATS, canvasFor, decodeImage, drawGrid, drawLayer, drawWatermark, encodeImage, renderVideoCollage, toBlob, type ImageFormat, type Layer, type Watermark } from './quick-canvas.ts';
import { createZip } from '../app/zip.ts';
import { sharedMedia } from '../audio/media-router.ts';
import { preferredQuickLanguage, QUICK_LOCALE_EVENT, setAppLocaleDisabled } from '../app/app-locale.ts';
import { quickTranslate, type QuickLanguage } from './quick-locale.ts';
import { createRangePlayer } from '../audio/range-player.ts';
import { createVideoCompare, type VideoCompare } from '../video/video-compare.ts';
import { COMPRESS_CODECS, COMPRESS_FORMATS, defaultCodec, describePlan, encodableCodecs, measurePlan, nativeAacFloor, planCompression, type CompressCodec, type CompressFormat } from './video-compressor.ts';
import { EtaEstimator, formatDuration } from '../app/transfer.ts';

interface QuickOptions {
  trackJob?: import('../app/jobs.ts').TrackJob;
  onTool?(id: string): void;
  download(blob: Blob, name: string): void;
  open(file: File, studio: 'vision' | 'video' | 'audio'): void;
}

interface Source {
  file: File;
  url: string;
  bitmap?: ImageBitmap;
  probe?: MediaProbe;
}

const videoAccept = 'video/*,.mkv,.avi,.mpeg,.mpg,.m4v,.3gp,.ogv';
const imageAccept = 'image/*,.tif,.tiff,.ico';
const resolutions = [['0', 'Source'], ['1080', '1080p'], ['720', '720p'], ['640', '640p'], ['480', '480p'], ['360', '360p']] as const;
const positions = ['top-left', 'top-center', 'top-right', 'middle-left', 'middle-center', 'middle-right', 'bottom-left', 'bottom-center', 'bottom-right'];
const percent = (value: number) => value / 100;
const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));
const nameOf = (file: File) => file.name.replace(/\.[^.]+$/, '') || 'media';
type CropEdge = 'left' | 'right' | 'top' | 'bottom';
type LayerDrag = {
  layer: Layer;
  mode: 'move' | 'resize' | CropEdge;
  x: number;
  y: number;
  start: Pick<Layer, 'x' | 'y' | 'width' | 'height' | CropEdge>;
};

export function setupQuickTools(root: HTMLElement, options: QuickOptions) {
  const ffmpeg = new AudioFfmpeg();
  const get = <T extends HTMLElement>(id: string) => root.querySelector<T>('#quick-' + id)!;
  const input = get<HTMLInputElement>('input');
  const drop = get<HTMLButtonElement>('drop');
  const nav = get<HTMLSelectElement>('tool');
  const toolGrid = get('tool-grid');
  const toolCount = get('tool-count');
  const activeLabel = get('active-label');
  const library = get('library');
  const browse = get<HTMLButtonElement>('browse');
  const search = get<HTMLInputElement>('search');
  const reset = get<HTMLButtonElement>('reset');
  const categories = Array.from(library.querySelectorAll<HTMLButtonElement>('[data-kind]'));
  const rotatePreview = get<HTMLVideoElement>('video');
  const canvas = get<HTMLCanvasElement>('canvas');
  const controls = get<HTMLFieldSetElement>('controls');
  const form = get<HTMLFormElement>('form');
  const description = get('description');
  const status = get('status');
  const progress = get<HTMLProgressElement>('progress');
  const progressBox = get('progress-box');
  const progressPercent = get('progress-percent');
  const progressEta = get('progress-eta');
  const progressDetail = get('progress-detail');
  const output = get('output');
  const cancel = get<HTMLButtonElement>('cancel');
  const run = get<HTMLButtonElement>('run');
  const handoff = get<HTMLButtonElement>('handoff');
  const directSave = get<HTMLButtonElement>('direct-save');
  const settingsNote = get('settings-note');
  const meta = get('meta');
  const canvasContext = canvas.getContext('2d', { willReadFrequently: true })!;
  let tool: QuickTool = 'video-converter';
  let language = preferredQuickLanguage();
  let source: Source | null = null;
  let logo: ImageBitmap | undefined;
  let initialMask: ImageBitmap | undefined;
  let trayJob: import('../app/jobs.ts').JobHandle | undefined;
  let working: AbortController | null = null;
  let layers: Layer[] = [];
  /** Compressor batch: every file to compress with the same settings (the first is the source shown). */
  let batch: File[] = [];
  let layerSelection = 0;
  let urls: string[] = [];
  let original: ImageData | null = null;
  let paintedMask: ImageData | null = null;
  let mask: Uint8ClampedArray<ArrayBufferLike> = new Uint8ClampedArray();
  let sampled: [number, number, number] | null = null;
  let undo: Uint8ClampedArray[] = [];
  let redo: Uint8ClampedArray[] = [];
  let stroke: { x: number; y: number } | null = null;
  let drag: LayerDrag | null = null;
  let collageTime = 0;
  let playing = false;
  let frame = 0;
  const t = (value: string) => quickTranslate(language, value);
  const player = createRangePlayer(rotatePreview, {
    t: (text) => t(text),
    duration: () => source?.probe?.duration ?? 0,
    fps: () => source?.probe?.fps || 30,
  });
  rotatePreview.parentElement!.after(player.element);
  let rangeDraw = 0;
  // The size estimate follows the selection; redraw at most once per frame.
  const drawForRange = () => {
    if (!rangeDraw) rangeDraw = requestAnimationFrame(() => { rangeDraw = 0; draw(); });
  };
  player.onRange = (start, end) => {
    if (!field('start')) return;
    field('start').value = timeLabel(start);
    field('end').value = timeLabel(end);
    drawForRange();
  };
  const isCollage = () => tool === 'video-collage' || tool === 'image-collage';
  const isImage = () => isImageTool(tool);
  const isCutout = () => tool === 'background-remover';

  function showLibrary(open: boolean, focus = false): void {
    library.hidden = !open;
    browse.setAttribute('aria-expanded', String(open));
    if (open) {
      clearFilters();
      if (focus) search.focus();
    } else if (focus) browse.focus({ preventScroll: true });
  }

  const normalized = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  function filterTools(): void {
    const category = categories.find(b => b.getAttribute('aria-pressed') === 'true')?.dataset.kind;
    const words = normalized(search.value.trim()).split(/\s+/);
    let matches = 0;
    for (const card of toolGrid.querySelectorAll<HTMLButtonElement>('[data-tool]')) {
      const text = normalized(card.dataset.keywords + ' ' + card.textContent + ' ' + card.title);
      card.hidden = (category !== 'all' && category !== card.dataset.kind) || !words.every(word => text.includes(word));
      if (!card.hidden) matches++;
    }
    get('empty').hidden = matches > 0;
  }

  function clearFilters(): void {
    search.value = '';
    for (const button of categories) button.setAttribute('aria-pressed', String(button.dataset.kind === 'all'));
    filterTools();
  }

  browse.onclick = () => showLibrary(library.hidden, true);
  for (const button of categories) {
    button.onclick = () => {
      for (const other of categories) other.setAttribute('aria-pressed', String(other === button));
      filterTools();
    };
  }
  get('empty').querySelector('button')!.onclick = () => { clearFilters(); search.focus(); };
  search.oninput = filterTools;
  library.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      if (search.value) { search.value = ''; filterTools(); }
      else showLibrary(false, true);
      event.preventDefault();
    } else if (event.target === search && event.key === 'Enter') {
      event.preventDefault();
      toolGrid.querySelector<HTMLButtonElement>('button:not([hidden])')?.click();
    }
  });

  function renderToolGrid(): void {
    toolGrid.replaceChildren();
    for (const [id, name, detail] of QUICK_TOOLS) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'quick-tool-card';
      card.dataset.tool = id;
      card.dataset.kind = isImageTool(id) ? 'image' : id === 'extract-audio' ? 'audio' : 'video';
      card.dataset.keywords = [id, name, detail, QUICK_KEYWORDS[id]].join(' ');
      card.innerHTML = `<span class="quick-tool-icon" aria-hidden="true">${toolIcon(id)}</span><span class="quick-tool-name"></span>`;
      card.addEventListener('click', () => {
        if (working) return;
        if (id !== tool) selectTool(id, true);
        showLibrary(false, true);
        root.scrollIntoView({ block: 'start' });
      });
      toolGrid.append(card);
    }
    toolCount.textContent = String(QUICK_TOOLS.length);
  }

  function localizeToolGrid(): void {
    for (const card of toolGrid.querySelectorAll<HTMLButtonElement>('[data-tool]')) {
      const entry = QUICK_TOOLS.find(([key]) => key === card.dataset.tool)!;
      card.querySelector('.quick-tool-name')!.textContent = t(entry[1]);
      card.title = t(entry[2]);
    }
    filterTools();
    syncToolSelection();
  }

  function syncToolSelection(): void {
    const entry = QUICK_TOOLS.find(([key]) => key === tool)!;
    activeLabel.textContent = t(entry[1]);
    description.textContent = t(entry[2]);
    get('active-icon').innerHTML = toolIcon(tool);
    for (const card of toolGrid.querySelectorAll<HTMLButtonElement>('[data-tool]')) {
      card.setAttribute('aria-pressed', String(card.dataset.tool === tool));
    }
  }

  function localizeText(node: HTMLElement, key: string): void {
    node.dataset.quickLabel = key;
    node.textContent = t(key);
  }

  function field(id: string): HTMLInputElement | HTMLSelectElement {
    return controls.querySelector<HTMLInputElement | HTMLSelectElement>('#q-' + id)!;
  }
  function value(id: string, fallback = ''): string { return field(id)?.value ?? fallback; }
  function number(id: string, fallback = 0): number { return Number(value(id, String(fallback))); }
  function checked(id: string): boolean { return (field(id) as HTMLInputElement | null)?.checked ?? false; }

  function label(id: string, title: string, control: HTMLInputElement | HTMLSelectElement): void {
    const wrapper = document.createElement('label');
    wrapper.className = 'quick-field';
    const text = document.createElement('span');
    localizeText(text, title);
    control.id = 'q-' + id;
    if (control.type !== 'checkbox' && control.type !== 'range') control.className = 'select';
    wrapper.append(text, control);
    controls.append(wrapper);
  }

  function numeric(id: string, title: string, initial: number, low: number, high: number, step = 1, type = 'number'): void {
    const control = document.createElement('input');
    control.type = type;
    control.min = String(low);
    control.max = String(high);
    control.step = String(step);
    control.value = String(initial);
    control.required = true;
    label(id, title, control);
  }

  function select(id: string, title: string, values: readonly (readonly [string, string])[], initial?: string): void {
    const control = document.createElement('select');
    for (const [key, text] of values) {
      const option = new Option('', key);
      localizeText(option, text);
      control.add(option);
    }
    if (initial) control.value = initial;
    label(id, title, control);
  }

  function entry(id: string, title: string, initial = '', type = 'text'): void {
    const control = document.createElement('input');
    control.type = type;
    if (type === 'file') control.accept = imageAccept;
    else control.value = initial;
    label(id, title, control);
  }

  function toggle(id: string, title: string, initial = false): void {
    const control = document.createElement('input');
    control.type = 'checkbox';
    control.checked = initial;
    label(id, title, control);
  }

  function button(title: string, onClick: () => void, host: HTMLElement = controls): HTMLButtonElement {
    const control = document.createElement('button');
    control.type = 'button';
    control.className = 'btn-secondary';
    localizeText(control, title);
    control.addEventListener('click', onClick);
    host.append(control);
    return control;
  }

  function codecSelect(): void {
    select('codec', 'Video codec', [['auto', 'Auto (most compatible)'], ...Object.entries(COMPRESS_CODECS).map(([key, spec]) =>
      [key, key === 'av1' ? spec.label + ' · ' + 'smallest files' : spec.label] as const)]);
  }

  function markFields(): void {
    entry('text', 'Text');
    entry('logo', 'Logo image', '', 'file');
    select('position', 'Position', positions.map(pos => [pos, pos.replace('-', ' ')]), 'bottom-right');
    numeric('mark-size', 'Size (%)', 8, 2, 75);
    numeric('opacity', 'Opacity (%)', 85, 1, 100);
    numeric('margin', 'Edge margin (%)', 4, 0, 35);
    toggle('tile', 'Tile 3 × 3');
  }

  /** Start and end fields; the player's markers set them and follow them. */
  function rangeFields(): void {
    const length = source?.probe?.duration ?? 0;
    entry('start', 'Start time', timeLabel(0));
    entry('end', 'End time', timeLabel(length));
    for (const id of ['start', 'end']) field(id).addEventListener('change', syncPlayerRange);
  }

  function compressFormat(): CompressFormat {
    const format = value('video-format', 'mp4');
    return format in COMPRESS_FORMATS ? format as CompressFormat : 'mp4';
  }

  function compressCodec(): CompressCodec {
    const codec = value('codec', 'auto');
    const format = compressFormat();
    return codec in COMPRESS_CODECS && COMPRESS_FORMATS[format].codecs.includes(codec as CompressCodec) ? codec as CompressCodec : defaultCodec(format);
  }

  /** The compressor's plan for the current settings (throws when a size target cannot fit). */
  function compressPlan() {
    const probe = source!.probe!;
    const range = player.getRange();
    const target = value('target') === 'custom' ? number('target-size') : number('target');
    return planCompression(source!.file.size, probe, {
      format: compressFormat(), codec: compressCodec(), targetMB: target, quality: number('quality', 80),
      resolution: number('resolution', -1), fps: number('fps'),
      audioKbps: value('audio-kbps') === 'remove' ? -1 : number('audio-kbps'),
      range: range.end > range.start ? range : { start: 0, end: probe.duration },
      aacFloorKbps,
    });
  }
  /**
   * Quality mode's estimate comes from a 6-second test encode, a moment after
   * the settings stop changing. Only one runs at a time, never during an export.
   */
  let measurement: { key: string; mb: number | null } | null = null;
  let measureTimer = 0;
  let measuring: AbortController | null = null;
  function scheduleMeasurement(key: string, plan: ReturnType<typeof compressPlan>): void {
    window.clearTimeout(measureTimer);
    measuring?.abort();
    measureTimer = window.setTimeout(() => {
      if (working || !source?.probe) return;
      const controller = new AbortController();
      measuring = controller;
      const file = source.file;
      const range = player.getRange();
      void measurePlan(file, plan, range.end > range.start ? range : { start: 0, end: source.probe.duration }, controller.signal)
        .catch(() => null)
        .then((mb) => {
          if (controller.signal.aborted || source?.file !== file) return;
          measurement = { key, mb };
          if (tool === 'video-compressor' && !working) draw();
        });
    }, 700);
  }
  // Known after the first check; the estimate redraws once it is.
  let aacFloorKbps = 0;
  void nativeAacFloor().then((kbps) => { aacFloorKbps = kbps; if (tool === 'video-compressor' && source?.probe && !working) draw(); });

  /** Codecs this browser can encode, checked once per source size. */
  let encodable: { key: string; codecs: Promise<Set<CompressCodec>> } | null = null;
  function refreshCodecOptions(): void {
    const select = field('codec') as HTMLSelectElement | null;
    if (!select || !source?.probe) return;
    const format = compressFormat();
    const key = `${source.probe.width}x${source.probe.height}`;
    if (encodable?.key !== key) encodable = { key, codecs: encodableCodecs(source.probe.width, source.probe.height) };
    const pending = encodable.codecs;
    for (const option of select.options) {
      if (option.value !== 'auto') option.disabled = !COMPRESS_FORMATS[format].codecs.includes(option.value as CompressCodec);
    }
    if (select.selectedOptions[0]?.disabled) select.value = 'auto';
    void pending.then((codecs) => {
      if (encodable?.codecs !== pending || !select.isConnected) return;
      for (const option of select.options) {
        if (option.value === 'auto') continue;
        const inFormat = COMPRESS_FORMATS[compressFormat()].codecs.includes(option.value as CompressCodec);
        const supported = codecs.has(option.value as CompressCodec);
        option.disabled = !inFormat || !supported;
        const name = COMPRESS_CODECS[option.value as CompressCodec].label + (option.value === 'av1' ? ' · ' + t('smallest files') : '');
        option.textContent = supported ? name : `${name} (${t('not supported in this browser')})`;
      }
      if (select.selectedOptions[0]?.disabled) { select.value = 'auto'; draw(); }
    });
  }

  function syncPlayerRange(): void {
    const enabled = !!field('start') && !!source?.probe && batch.length <= 1;
    player.setRangeEnabled(enabled);
    if (!enabled) return;
    const start = parseTime(value('start'));
    const end = parseTime(value('end'));
    if (Number.isFinite(start) && Number.isFinite(end)) {
      player.setRange(start, end);
      // Typed times are rare: redraw now (frames pause while the tab is hidden).
      if (source?.probe && !working) draw();
    }
  }

  // Move the existing controls so preview, export and history share the
  // same values. Preserve expanded sections when a layer redraws the form.
  function organizeSettings(expanded: Set<string>) {
    const group = (title: string, ids: string[], actions: string[] = []) => {
      const fields = ids.map(id => field(id)?.parentElement).filter((el): el is HTMLElement => !!el);
      const buttons = Array.from(controls.querySelectorAll<HTMLButtonElement>(':scope > button'))
        .filter(btn => actions.includes(btn.dataset.quickLabel ?? ''));
      if (!fields.length && !buttons.length) return;
      const details = document.createElement('details');
      details.dataset.section = title;
      details.open = expanded.has(title);
      const summary = document.createElement('summary');
      summary.textContent = t(title);
      if (title === 'Advanced' || title === 'Appearance') {
        const hint = document.createElement('small');
        hint.textContent = fields.slice(0, 2).map(el => el.querySelector('span')?.textContent).join(' · ');
        summary.append(hint);
      }
      const body = document.createElement('div');
      body.append(...fields, ...buttons);
      details.append(summary, body);
      controls.append(details);
    };
    if (isCollage()) {
      group('Canvas', ['background', 'transparent', 'snap'], ['Fit layers to canvas']);
      group('Layer position', ['layer-x', 'layer-y', 'layer-width', 'layer-height', 'layer-radius'], ['Center layer']);
      group('Crop', ['layer-left', 'layer-right', 'layer-top', 'layer-bottom']);
      group('Layer order', ['layer-end'], ['Move layer forward', 'Move layer backward', 'Duplicate layer', 'Remove layer']);
    } else if (tool.includes('watermark')) {
      group('Appearance', ['mark-size', 'opacity', 'margin', 'tile']);
    } else if (tool === 'grid-maker') {
      group('Appearance', ['line-color', 'line-width', 'opacity', 'gray']);
    } else if (tool === 'video-compressor') {
      group('Advanced', ['codec', 'fps', 'audio-kbps']);
    } else if (tool === 'video-converter') {
      group('Advanced', ['codec', 'copy'], ['Extract audio instead']);
    } else if (['rotate-video', 'video-trimmer', 'reverse-video', 'change-speed'].includes(tool)) {
      group('Advanced', ['quality-preset', 'quality', 'fps', 'copy']);
    }
    if (['video-converter', 'video-compressor', 'video-watermark', 'rotate-video', 'change-speed'].includes(tool)) {
      group('Time range', ['start', 'end']);
    }
  }

  function makeSettings(resetRange = false): void {
    const expanded = new Set(Array.from(controls.querySelectorAll<HTMLDetailsElement>('details[open]'), el => el.dataset.section!));
    const previous = new Map(Array.from(controls.querySelectorAll<HTMLInputElement | HTMLSelectElement>('input,select')).map(el => [
      el.id, { value: el.value, checked: el instanceof HTMLInputElement && el.checked },
    ]));
    controls.replaceChildren();
    if (isCollage()) {
      select('aspect', 'Canvas ratio', [['landscape', '16:9'], ['vertical', '9:16'], ['square', '1:1'], ['classic', '4:3'], ['custom', 'Custom']]);
      numeric('width', 'Width (px)', 1280, 2, 4096, isImage() ? 1 : 2);
      numeric('height', 'Height (px)', 720, 2, 4096, isImage() ? 1 : 2);
      entry('background', 'Background color', '#162437', 'color');
      toggle('transparent', 'Transparent background');
      toggle('snap', 'Snap to grid', true);
      if (!isImage()) {
        select('audio', 'Audio source', [['mute', 'Mute'], ...layers.map((layer, index) => [String(index), layer.file.name] as const)]);
        button(playing ? 'Pause collage' : 'Play collage', toggleCollage);
        numeric('collage-time', 'Preview time', collageTime, 0, Math.max(0.01, collageDuration()), 0.01, 'range');
      }
      if (layers.length) {
        select('layer', 'Layer', layers.map((layer, index) => [String(index), layer.file.name]), String(layerSelection));
        const layer = layers[layerSelection];
        for (const [key, title, min, max] of [
          ['x', 'X (%)', -100, 100], ['y', 'Y (%)', -100, 100], ['width', 'Layer width (%)', 1, 200],
          ['height', 'Layer height (%)', 1, 200], ['left', 'Crop left (%)', 0, 90], ['right', 'Crop right (%)', 0, 90],
          ['top', 'Crop top (%)', 0, 90], ['bottom', 'Crop bottom (%)', 0, 90], ['radius', 'Corner rounding (%)', 0, 50],
        ] as const) numeric('layer-' + key, title, Math.round(layer[key] * 100), min, max);
        if (!isImage()) select('layer-end', 'When this clip ends', [['freeze', 'Freeze'], ['loop', 'Loop']], layer.end);
        button('Move layer forward', () => moveLayer(1));
        button('Move layer backward', () => moveLayer(-1));
        button('Duplicate layer', () => { void duplicateLayer(); });
        button('Remove layer', removeLayer);
        button('Fit layers to canvas', () => { arrangeLayers(); makeSettings(); draw(); });
        button('Center layer', () => {
          layer.x = (1 - layer.width) / 2;
          layer.y = (1 - layer.height) / 2;
          makeSettings(); draw();
        });
      }
    } else if (tool === 'image-converter') {
      const width = source?.bitmap?.width ?? 1280, height = source?.bitmap?.height ?? 720;
      select('image-format', 'Format', IMAGE_FORMATS.map(format => [format, format.toUpperCase()]));
      select('scale', 'Resize', [['100', 'Original'], ['75', '75%'], ['50', '50%'], ['25', '25%'], ['custom', 'Custom']]);
      numeric('width', 'Width (px)', width, 1, 8192);
      numeric('height', 'Height (px)', height, 1, 8192);
      toggle('lock', 'Lock aspect ratio', true);
      numeric('quality', 'Quality (%)', 90, 1, 100);
      select('quality-preset', 'Quality preset', [['custom', 'Custom'], ['100', 'Original'], ['92', 'High'], ['82', 'Medium'], ['72', 'Low']]);
      entry('matte', 'JPEG background', '#ffffff', 'color');
    } else if (tool === 'grid-maker') {
      numeric('rows', 'Rows', 8, 1, 80);
      numeric('columns', 'Columns', 8, 1, 80);
      entry('line-color', 'Line color', '#ffffff', 'color');
      numeric('line-width', 'Line width (px)', 2, 1, 24);
      numeric('opacity', 'Opacity (%)', 85, 1, 100);
      toggle('labels', 'Label cells', true);
      toggle('gray', 'Grayscale');
      select('paper', 'Paper size', [['210,297', 'A4'], ['297,420', 'A3'], ['216,279', 'US Letter'], ['279,432', 'Tabloid']]);
    } else if (isCutout()) {
      select('brush', 'Mode', [['pick', 'Pick background color'], ['erase', 'Erase brush'], ['restore', 'Restore brush']]);
      entry('key-color', 'Background color', '#ffffff', 'color');
      numeric('tolerance', 'Color tolerance', 28, 0, 255);
      numeric('brush-size', 'Brush size (px)', 35, 1, 500);
      button('Remove sampled color', keyColor);
      button('Undo', () => swapMask(undo, redo));
      button('Redo', () => swapMask(redo, undo));
      button('Reset mask', () => { rememberMask(); resetMask(initialMask); draw(); });
    } else if (tool.includes('watermark')) {
      markFields();
      if (tool === 'video-watermark') rangeFields();
    } else if (!isImage()) {
      if (tool === 'extract-audio') {
        const tracks = source?.probe?.audioStreams ?? [];
        select('track', 'Audio track', tracks.length ? tracks.map((track, index) => [
          String(index), [index + 1, track.title, track.codec, track.language, track.channels].filter(Boolean).join(' · '),
        ] as const) : [['0', 'Default track']]);
        select('audio-format', 'Audio format', Object.entries(AUDIO_FORMATS).map(([key, spec]) => [key, spec.label]));
        select('bitrate', 'Audio bitrate', [['0', 'Default quality'], ...[64, 96, 128, 192, 256, 320].map(n => [String(n), n + ' kbps'] as const)]);
        toggle('copy', 'Match source AAC');
      } else {
        if (tool === 'video-converter' || tool === 'video-trimmer') {
          select('video-format', 'Format', Object.keys(VIDEO_FORMATS).map(key => [key, key.toUpperCase()]));
          if (tool === 'video-converter') codecSelect();
          toggle('copy', tool === 'video-trimmer' ? 'Fast cut (keyframe stream copy)' : 'Copy compatible streams', tool === 'video-trimmer');
          if (tool === 'video-converter') button('Extract audio instead', () => selectTool('extract-audio', true));
        }
        if (tool === 'video-compressor') {
          select('video-format', 'Format', Object.entries(COMPRESS_FORMATS).map(([key, spec]) => [key, spec.label]));
          codecSelect();
          select('target', 'Target', [['0', 'Quality mode'], ...[8, 10, 16, 25, 50, 100].map(mb => [String(mb), mb + ' MB'] as const), ['custom', 'Custom size']]);
          numeric('target-size', 'Custom target (MB)', 20, 0.1, 8000, 0.1);
          select('resolution', 'Resolution', [['-1', 'Auto'], ...resolutions, ['240', '240p'], ['144', '144p']], '-1');
          select('fps', 'Frame rate', [['0', 'Auto'], ...[60, 30, 24, 15, 10, 5].map(fps => [String(fps), fps + ' FPS'] as const)]);
          select('audio-kbps', 'Audio', [['0', 'Auto'], ...[128, 96, 64].map(kbps => [String(kbps), kbps + ' kbps'] as const),
            ['32', '32 kbps (mono)'], ['remove', 'Remove audio']]);
        }
        if (['video-converter', 'change-speed', 'reverse-video', 'video-to-gif'].includes(tool)) {
          select('resolution', 'Resolution', resolutions, tool === 'video-to-gif' ? '480' : tool === 'reverse-video' ? '720' : '0');
        }
        if (!['extract-frames', 'video-to-gif'].includes(tool)) {
          numeric('quality', 'Quality (%)', 80, 1, 100);
          select('quality-preset', 'Quality preset', [['custom', 'Custom'], ['95', 'High'], ['80', 'Medium'], ['55', 'Low'],
            ...(tool === 'video-compressor' ? [['30', 'Very low'], ['10', 'Minimum']] as const : [])]);
        }
        rangeFields();
        if (tool === 'rotate-video') {
          select('rotation', 'Rotation', [['0', 'None'], ['90', '90° right'], ['180', '180°'], ['270', '90° left']]);
          toggle('flip-x', 'Mirror horizontally'); toggle('flip-y', 'Mirror vertically');
          toggle('copy', 'Use MP4 rotation metadata when compatible', true);
        }
        if (tool === 'change-speed' || tool === 'reverse-video') {
          select('speed-preset', 'Speed preset', [['custom', 'Custom'], ...[0.25, 0.5, 1, 1.5, 2, 4, 8].map(speed => [String(speed), speed + '×'] as const)]);
          numeric('speed', 'Speed (×)', 1, 0.1, 16, 0.01);
          select('audio', 'Audio', [['keep', 'Keep audio'], ['mute', 'Mute'], ...(tool === 'reverse-video' ? [['reverse', 'Reverse audio'] as const] : [])]);
        }
        if (tool === 'change-speed') select('fps', 'Frame rate', [['0', 'Source'], ['15', '15 FPS'], ['24', '24 FPS'], ['30', '30 FPS'], ['60', '60 FPS']]);
        if (tool === 'video-to-gif') {
          select('fps', 'Frame rate', [['10', '10 FPS'], ['15', '15 FPS'], ['24', '24 FPS']], '15');
          select('loop', 'Loop', [['0', 'Infinite'], ['-1', 'Once'], ['2', 'Three times']]);
        }
        if (tool === 'extract-frames') {
          numeric('interval', 'Interval (s)', 1, 0.1, 3600, 0.1);
          select('frame-format', 'Frame format', [['png', 'PNG'], ['jpg', 'JPG']]);
          button('Extract current frame', () => { void exportCurrent(true); });
        }
      }
    }
    for (const el of controls.querySelectorAll<HTMLInputElement | HTMLSelectElement>('input,select')) {
      if (el.id.startsWith('q-layer') || el.id === 'q-collage-time') continue;
      if (resetRange && ['q-start', 'q-end', 'q-track'].includes(el.id)) continue;
      if (resetRange && tool === 'image-converter' && previous.get('q-scale')?.value !== 'custom'
        && ['q-width', 'q-height'].includes(el.id)) continue;
      const prior = previous.get(el.id);
      if (!prior || el.type === 'file') continue;
      // Tools share ids with different choices (the converter's AVI is not a compressor format).
      if (el instanceof HTMLSelectElement && ![...el.options].some((option) => option.value === prior.value)) continue;
      el.value = prior.value;
      if (el instanceof HTMLInputElement) el.checked = prior.checked;
    }
    organizeSettings(expanded);
    updateFieldVisibility();
    syncPlayerRange();
  }

  function watermark(): Watermark {
    return { text: value('text'), logo, position: value('position', 'bottom-right'), size: percent(number('mark-size', 8)),
      opacity: percent(number('opacity', 85)), margin: percent(number('margin', 4)), tile: checked('tile') };
  }

  function collageSize() { return { width: number('width', 1280), height: number('height', 720) }; }
  function collageDuration(): number { return Math.max(0, ...layers.map(layer => layer.probe?.duration || 0)); }

  function drawLayerFrame(guides = true): void {
    const size = collageSize();
    if (size.width < 2 || size.height < 2 || size.width * size.height > 16_800_000) return;
    if (canvas.width !== size.width) canvas.width = size.width;
    if (canvas.height !== size.height) canvas.height = size.height;
    canvasContext.clearRect(0, 0, size.width, size.height);
    if (!checked('transparent')) { canvasContext.fillStyle = value('background', '#162437'); canvasContext.fillRect(0, 0, size.width, size.height); }
    for (const layer of layers) {
      if (layer.source instanceof HTMLVideoElement && layer.source.readyState < 2) continue;
      drawLayer(canvasContext, layer, size);
    }
    const selected = guides ? layers[layerSelection] : undefined;
    if (selected) {
      const x = selected.x * size.width, y = selected.y * size.height;
      const w = selected.width * size.width, h = selected.height * size.height;
      const unit = Math.max(4, size.width / (canvas.clientWidth || 600) * 4);
      canvasContext.strokeStyle = '#a5b4fc';
      canvasContext.lineWidth = unit / 2;
      canvasContext.strokeRect(x, y, w, h);
      canvasContext.fillStyle = '#fff';
      for (const [dx, dy] of [[x, y + h / 2], [x + w, y + h / 2], [x + w / 2, y],
        [x + w / 2, y + h], [x + w, y + h]]) {
        canvasContext.fillRect(dx - unit, dy - unit, unit * 2, unit * 2);
      }
    }
  }

  function resizeForImage(limit = Infinity): { width: number; height: number } {
    const bitmap = source?.bitmap;
    if (!bitmap) return { width: 1, height: 1 };
    let width = bitmap.width, height = bitmap.height;
    if (tool === 'image-converter') {
      const scale = value('scale', '100');
      if (scale === 'custom') { width = number('width'); height = number('height'); }
      else { width = Math.max(1, Math.round(width * Number(scale) / 100)); height = Math.max(1, Math.round(height * Number(scale) / 100)); }
    }
    const ratio = Math.min(1, limit / Math.max(width, height));
    return { width: Math.max(1, Math.round(width * ratio)), height: Math.max(1, Math.round(height * ratio)) };
  }

  function paintImage(context: CanvasRenderingContext2D, width: number, height: number): void {
    if (!source?.bitmap) return;
    if (tool === 'image-converter' && value('image-format') === 'jpeg') {
      context.fillStyle = value('matte', '#ffffff'); context.fillRect(0, 0, width, height);
    }
    if (tool === 'grid-maker' && checked('gray')) context.filter = 'grayscale(100%)';
    context.drawImage(source.bitmap, 0, 0, width, height);
    context.filter = 'none';
    if (tool === 'image-watermark') drawWatermark(context, width, height, watermark());
    if (tool === 'grid-maker') {
      drawGrid(context, width, height, number('rows', 8), number('columns', 8), value('line-color', '#ffffff'),
        number('line-width', 2) * width / source.bitmap.width, percent(number('opacity', 85)), checked('labels'));
    }
  }

  function createMaskImage(): ImageData {
    if (!original) throw new Error('Open an image before editing its mask.');
    const pixels = paintedMask ??= new ImageData(new Uint8ClampedArray(original.data), original.width, original.height);
    for (let i = 0; i < mask.length; i++) pixels.data[i * 4 + 3] = mask[i];
    return pixels;
  }

  function draw(): void {
    settingsNote.textContent = tool === 'image-converter'
      ? t(value('image-format') === 'jpeg' ? 'JPEG replaces transparency with the selected background.'
        : value('image-format') === 'gif' ? 'Image conversion exports a still GIF with a limited palette.' : '')
      : tool === 'video-compressor' && batch.length > 1
        ? `${batch.length} ${t('files')} · ${t('Each whole file is compressed with these settings; the start and end apply to none of them.')}`
        : '';
    if (isCollage()) { drawLayerFrame(); return; }
    if (isCutout() && original) {
      if (canvas.width !== original.width || canvas.height !== original.height) {
        canvas.width = original.width; canvas.height = original.height;
      }
      canvasContext.putImageData(createMaskImage(), 0, 0);
      return;
    }
    if (isImage() && source?.bitmap) {
      const size = resizeForImage(1400);
      canvas.width = size.width; canvas.height = size.height;
      paintImage(canvasContext, size.width, size.height);
      if (tool === 'grid-maker') {
        const [paperWidth, paperHeight] = value('paper', '210,297').split(',').map(Number);
        const scale = Math.min(paperWidth / size.width, paperHeight / size.height);
        meta.textContent = source.file.name + ' · ' + (size.width * scale / number('columns', 8)).toFixed(1) + ' × ' +
          (size.height * scale / number('rows', 8)).toFixed(1) + ' mm / ' + t('cell');
      }
      return;
    }
    if (tool === 'video-watermark' && source?.probe) {
      const width = rotatePreview.videoWidth || source.probe.width;
      const height = rotatePreview.videoHeight || source.probe.height;
      const ratio = Math.min(1, 1400 / Math.max(width, height));
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      canvasContext.clearRect(0, 0, canvas.width, canvas.height);
      drawWatermark(canvasContext, canvas.width, canvas.height, watermark());
      canvas.style.setProperty('--quick-overlay-ratio', String(width / height));
    }
    const rotation = tool === 'rotate-video' ? number('rotation') : 0;
    rotatePreview.style.transform = rotation || checked('flip-x') || checked('flip-y')
      ? `rotate(${rotation}deg) scale(${checked('flip-x') ? -1 : 1},${checked('flip-y') ? -1 : 1}) scale(${rotation % 180 ? 0.72 : 1})` : '';
    if (tool === 'change-speed') {
      // Some browsers reject playback rates that their export engines can encode.
      try { rotatePreview.playbackRate = clamp(number('speed', 1), 0.25, 4); } catch { /* export supports the complete range */ }
      rotatePreview.muted = value('audio') === 'mute';
    }
    if (source?.probe && tool !== 'video-compressor') {
      // Drop the compressor's size estimate after switching tools.
      const { width, height, duration } = source.probe;
      meta.textContent = `${source.file.name} · ${width}×${height} · ${timeLabel(duration)}`;
    }
    if (tool === 'video-compressor' && source?.probe) {
      const { width, height, duration } = source.probe;
      const head = `${source.file.name} · ${width}×${height} · ${timeLabel(duration)}`;
      try {
        // The same plan the export uses, so the estimate matches the result.
        const plan = compressPlan();
        const described = describePlan(plan, source.probe.fps || 30);
        const key = JSON.stringify([source.url, plan, player.getRange()]);
        const measured = measurement?.key === key ? measurement.mb : null;
        const size = plan.limit ? '≤ ' + plan.expectedMB.toFixed(2) : (measured ?? plan.expectedMB).toFixed(2);
        const note = plan.limit ? '' : measured !== null ? ' (' + t('from a test encode') + ')' : ' (' + t('measuring…') + ')';
        meta.textContent = head + ' · ' + t('Estimated size') + ' ≈ ' + size + ' MB' + note + ' · ' + described;
        if (!plan.limit && measurement?.key !== key) scheduleMeasurement(key, plan);
      } catch (error) {
        meta.textContent = head + ' · ' + (error instanceof Error ? error.message : String(error));
      }
    }
  }

  function resetMask(seed?: ImageBitmap): void {
    if (!original) return;
    if (seed) {
      const scratch = canvasFor(original);
      const ctx = scratch.getContext('2d')!;
      ctx.drawImage(seed, 0, 0, original.width, original.height);
      const pixels = ctx.getImageData(0, 0, original.width, original.height).data;
      mask = Uint8ClampedArray.from({ length: original.width * original.height }, (_, i) => pixels[i * 4 + 3]);
    } else {
      mask = Uint8ClampedArray.from({ length: original.width * original.height }, (_, i) => original!.data[i * 4 + 3]);
    }
  }

  function initMask(seed?: ImageBitmap): void {
    original = null; paintedMask = null; sampled = null; undo = []; redo = [];
    if (!source?.bitmap) return;
    const scratch = canvasFor(source.bitmap);
    const ctx = scratch.getContext('2d')!;
    ctx.drawImage(source.bitmap, 0, 0);
    original = ctx.getImageData(0, 0, scratch.width, scratch.height);
    resetMask(seed);
  }

  function rememberMask(): void {
    if (!mask.length) return;
    undo.push(mask.slice());
    const cap = Math.max(1, Math.floor(64_000_000 / mask.length));
    if (undo.length > cap) undo.shift();
    redo = [];
  }

  function swapMask(from: Uint8ClampedArray[], to: Uint8ClampedArray[]): void {
    const snapshot = from.pop();
    if (!snapshot) return;
    to.push(mask);
    mask = snapshot;
    draw();
  }

  function keyColor(): void {
    if (!original) return;
    rememberMask();
    const hex = value('key-color', '#ffffff').substring(1);
    const [r, g, b] = sampled ?? [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16));
    const tolerance = number('tolerance');
    const data = original.data;
    for (let i = 0; i < mask.length; i++) {
      const j = 4 * i;
      if (Math.hypot(data[j] - r, data[j + 1] - g, data[j + 2] - b) <= tolerance) mask[i] = 0;
    }
    draw();
  }

  function applyBrush(x: number, y: number): void {
    if (!original || !paintedMask) return;
    const { width, height, data } = original;
    const r = number('brush-size', 35) / 2;
    const left = Math.max(0, Math.floor(x - r)), right = Math.min(width - 1, Math.ceil(x + r));
    const top = Math.max(0, Math.floor(y - r)), bottom = Math.min(height - 1, Math.ceil(y + r));
    const restore = value('brush') === 'restore';
    for (let j = top; j <= bottom; j++) for (let i = left; i <= right; i++) {
      const weight = clamp(r + 0.5 - Math.hypot(i - x, j - y), 0, 1);
      const offset = j * width + i;
      mask[offset] += ((restore ? data[offset * 4 + 3] : 0) - mask[offset]) * weight;
      paintedMask.data[offset * 4 + 3] = mask[offset];
    }
    canvasContext.putImageData(paintedMask, 0, 0, left, top, right - left + 1, bottom - top + 1);
  }

  function arrangeLayers(): void {
    const columns = Math.max(1, Math.ceil(Math.sqrt(layers.length)));
    const rows = Math.max(1, Math.ceil(layers.length / columns));
    const size = collageSize();
    for (const [i, layer] of layers.entries()) {
      const width = layer.probe?.width || (layer.source as ImageBitmap).width;
      const height = layer.probe?.height || (layer.source as ImageBitmap).height;
      const scale = Math.min(size.width / columns / width, size.height / rows / height) * 0.94;
      layer.width = width * scale / size.width;
      layer.height = height * scale / size.height;
      layer.x = (i % columns + 0.5) / columns - layer.width / 2;
      layer.y = (Math.floor(i / columns) + 0.5) / rows - layer.height / 2;
    }
  }

  function moveLayer(direction: number): void {
    const next = layerSelection + direction;
    if (next < 0 || next >= layers.length) return;
    const selectedAudio = layers[number('audio', -1)];
    [layers[layerSelection], layers[next]] = [layers[next], layers[layerSelection]];
    layerSelection = next;
    makeSettings();
    if (!isImage()) field('audio').value = selectedAudio ? String(layers.indexOf(selectedAudio)) : 'mute';
    draw();
  }

  function disposeLayer(layer: Layer): void {
    if (layer.source instanceof HTMLVideoElement) { layer.source.pause(); layer.source.removeAttribute('src'); layer.source.load(); }
    else layer.source.close();
    if (layer.url) URL.revokeObjectURL(layer.url);
  }

  async function probeVideo(file: File, signal: AbortSignal): Promise<MediaProbe> {
    const router = sharedMedia();
    const probe = await router.probe(file, signal);
    if (!probe.hasVideo || !probe.width || !probe.height || !Number.isFinite(probe.duration) || probe.duration <= 0) {
      throw new Error(t('Could not read a video track.'));
    }
    const sideways = Math.abs(probe.rotation ?? 0) % 180 === 90;
    if (router.lastEngine === 'ffmpeg' && sideways) return { ...probe, width: probe.height, height: probe.width };
    return probe;
  }

  function removeLayer(): void {
    const [layer] = layers.splice(layerSelection, 1);
    if (layer) disposeLayer(layer);
    layerSelection = Math.max(0, Math.min(layers.length - 1, layerSelection));
    makeSettings(); update(); draw();
  }

  async function duplicateLayer(): Promise<void> {
    const layer = layers[layerSelection];
    if (layer) await loadFiles([layer.file], layer);
  }

  async function createLayer(file: File, signal: AbortSignal): Promise<Layer> {
    let media: ImageBitmap | HTMLVideoElement;
    let probe: MediaProbe | undefined;
    let url: string | undefined;
    if (isImage()) media = await decodeImage(file, ffmpeg, signal);
    else {
      probe = await probeVideo(file, signal);
      const video = document.createElement('video');
      video.muted = true; video.preload = 'auto'; video.playsInline = true;
      url = URL.createObjectURL(file);
      video.src = url;
      video.addEventListener('loadeddata', draw, { once: true });
      video.addEventListener('seeked', draw);
      media = video;
    }
    return { file, source: media, url, probe, x: 0, y: 0, width: 0.6, height: 0.6, left: 0, right: 0, top: 0, bottom: 0, radius: 0, end: 'freeze' };
  }

  function updateCollageTime(time: number): void {
    collageTime = time;
    for (const layer of layers) {
      if (!(layer.source instanceof HTMLVideoElement) || !layer.probe || !layer.source.readyState) continue;
      const duration = layer.probe.duration;
      const next = layer.end === 'loop' ? time % duration : Math.min(time, duration - 0.02);
      if (Math.abs(layer.source.currentTime - next) > (playing ? 0.18 : 0.005)) layer.source.currentTime = Math.max(0, next);
    }
  }

  function pause(): void {
    rotatePreview.pause();
    cancelAnimationFrame(frame);
    playing = false;
    for (const layer of layers) if (layer.source instanceof HTMLVideoElement) layer.source.pause();
  }

  function toggleCollage(): void {
    if (playing) {
      pause(); makeSettings(); return;
    }
    if (collageTime >= collageDuration()) collageTime = 0;
    playing = true;
    for (const layer of layers) {
      if (!(layer.source instanceof HTMLVideoElement)) continue;
      layer.source.loop = layer.end === 'loop';
      layer.source.muted = layer !== layers[number('audio', -1)];
      void layer.source.play().catch(() => undefined);
    }
    makeSettings();
    const started = performance.now() - collageTime * 1000;
    const tick = () => {
      if (!playing) return;
      updateCollageTime(Math.min(collageDuration(), (performance.now() - started) / 1000));
      if (field('collage-time')) field('collage-time').value = String(collageTime);
      draw();
      if (collageTime >= collageDuration()) { pause(); makeSettings(); } else frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
  }

  function setStatus(text: string): void { localizeText(status, text); }

  function disposeSource(item: Source | null): void {
    if (!item) return;
    URL.revokeObjectURL(item.url);
    item.bitmap?.close();
  }

  let comparison: VideoCompare | null = null;

  /**
   * Show the result. `compare` describes the part of the source the result
   * covers, for the before/after viewer (compressor and converter).
   */
  function setResult(files: ToolFile[] = [], compare?: { offset: number; length: number }): void {
    comparison?.destroy();
    comparison = null;
    for (const url of urls) URL.revokeObjectURL(url);
    urls = [];
    output.replaceChildren();
    if (!files.length) return;
    const title = document.createElement('h2');
    localizeText(title, 'Result');
    output.append(title);
    const previewHolder = document.createElement('div');
    previewHolder.className = 'quick-result-preview';
    output.append(previewHolder);
    function preview(file: ToolFile, url: string): void {
      delete previewHolder.dataset.quickLabel;
      previewHolder.replaceChildren();
      if (file.blob.type.startsWith('image/')) {
        const img = document.createElement('img');
        img.alt = file.name;
        img.src = url;
        previewHolder.append(img);
      } else if (compare && source?.probe && file.blob.type.startsWith('video/')) {
        const originalPart = source.file.size * Math.min(1, compare.length / Math.max(0.001, source.probe.duration));
        const saved = 1 - file.blob.size / Math.max(1, originalPart);
        const summary = document.createElement('p');
        summary.className = 'quick-compare-summary';
        const mb = (bytes: number) => (bytes / 1_000_000).toFixed(2) + ' MB';
        summary.append(`${t('Original')} ≈ ${mb(originalPart)} → ${t('Result')} ${mb(file.blob.size)} · `);
        const change = document.createElement('strong');
        change.textContent = saved >= 0 ? `${Math.round(saved * 100)}% ${t('smaller')}` : `${Math.round(-saved * 100)}% ${t('larger')}`;
        if (saved < 0) change.style.color = '#fca5a5';
        summary.append(change);
        comparison = createVideoCompare({
          before: { src: source.url, label: t('Original'), offset: compare.offset },
          after: { src: url, label: `${t(tool === 'video-compressor' ? 'Compressed' : 'Converted')} · ${mb(file.blob.size)}` },
          fps: source.probe.fps,
          t,
        });
        previewHolder.append(summary, comparison.element);
      } else if (file.blob.type.startsWith('video/') || file.blob.type.startsWith('audio/')) {
        const media = document.createElement(file.blob.type.startsWith('video/') ? 'video' : 'audio');
        media.controls = true;
        media.preload = 'metadata';
        media.src = url;
        media.setAttribute('aria-label', file.name);
        media.addEventListener('error', () => {
          if (media.parentNode === previewHolder) localizeText(previewHolder, 'This browser cannot preview the file. You can still download it.');
        });
        previewHolder.append(media);
      }
    }
    const actions = document.createElement('div');
    actions.className = 'quick-actions';
    output.append(actions);
    if (files.length > 1) {
      button('Download ZIP', () => {
        const zipName = tool === 'extract-frames' ? (source ? nameOf(source.file) : 'media') + '-frames.zip' : tool + '.zip';
        void perform('Packaging ZIP…', async signal => {
          trayJob?.context(zipName, files.length + ' files');
          options.download(await createZip(files, new Date(), signal), zipName);
          setStatus('ZIP ready.');
        });
      }, actions);
    }
    const list = document.createElement('ul');
    list.className = 'quick-result-list';
    for (const file of files) {
      const item = document.createElement('li');
      const url = URL.createObjectURL(file.blob);
      urls.push(url);
      const title = document.createElement('span');
      title.textContent = file.name + ' · ' + (file.blob.size / 1_000_000).toFixed(2) + ' MB';
      item.append(title);
      if (files.length > 1) button('Preview', () => preview(file, url), item);
      const download = document.createElement('a');
      download.className = 'btn-primary';
      download.href = url;
      download.download = file.name;
      localizeText(download, 'Download');
      item.append(download);
      if (files.length === 1) button('Open in studio', () => openInStudio(file), item);
      list.append(item);
    }
    output.append(list);
    preview(files[0], urls[0]);
  }

  function openInStudio(item: ToolFile): void {
    const type = item.blob.type;
    const studio = type.startsWith('image/') ? 'vision' : type.startsWith('audio/') ? 'audio' : 'video';
    options.open(new File([item.blob], item.name, { type }), studio);
  }

  function update(): void {
    const hasSource = isCollage() ? layers.length > 0 : !!source;
    const hasBusy = !!working;
    input.disabled = drop.disabled = nav.disabled = reset.disabled = hasBusy;
    root.classList.toggle('quick-loaded', hasSource);
    setAppLocaleDisabled(hasBusy);
    for (const card of toolGrid.querySelectorAll<HTMLButtonElement>('[data-tool]')) card.disabled = hasBusy;
    drop.textContent = t(isCollage() ? 'Drop or add files' : hasSource ? 'Replace image or video' : 'Drop a file or browse');
    input.accept = isImage() ? imageAccept : videoAccept;
    input.multiple = isCollage() || tool === 'video-compressor';
    run.disabled = !hasSource || hasBusy;
    cancel.hidden = !hasBusy;
    controls.disabled = hasBusy;
    handoff.hidden = !source || isCollage();
    handoff.disabled = hasBusy;
    directSave.hidden = !canSaveDirectly();
    directSave.disabled = !hasSource || hasBusy;
    rotatePreview.hidden = !source || isImage() || isCollage();
    player.element.hidden = rotatePreview.hidden;
    canvas.hidden = !hasSource || (!isImage() && !isCollage() && tool !== 'video-watermark');
    canvas.classList.toggle('quick-overlay', tool === 'video-watermark');
    updateFieldVisibility();
    if (!hasSource) {
      meta.textContent = isImage()
        ? t('PNG, JPEG, WebP, GIF, TIFF · drag a file or browse.')
        : t('MP4, MOV, MKV, WebM, AVI · drag a file or browse.');
    }
    if (isCollage()) meta.textContent = layers.length + ' / ' + (isImage() ? '12' : '4') + ' ' + t('layers');
  }

  function updateFieldVisibility(): void {
    const show = (id: string, visible: boolean) => {
      const input = field(id);
      if (!input) return;
      input.disabled = !visible;
      if (input.parentElement) input.parentElement.hidden = !visible;
    };
    if (isCollage()) {
      show('width', value('aspect') === 'custom');
      show('height', value('aspect') === 'custom');
      show('background', !checked('transparent'));
    }
    if (tool === 'video-converter') {
      // The codec applies when re-encoding to a format the browser engine writes.
      show('codec', value('video-format') in COMPRESS_FORMATS && !checked('copy'));
      refreshCodecOptions();
    }
    if (tool === 'video-compressor') {
      const timeRange = controls.querySelector<HTMLDetailsElement>('[data-section="Time range"]');
      if (timeRange) timeRange.hidden = batch.length > 1;
      show('start', batch.length <= 1);
      show('end', batch.length <= 1);
      const qualityMode = value('target') === '0';
      show('target-size', value('target') === 'custom');
      show('quality', qualityMode);
      show('quality-preset', qualityMode);
      refreshCodecOptions();
    }
    if (tool === 'image-converter') {
      const custom = value('scale') === 'custom';
      for (const key of ['width', 'height', 'lock']) show(key, custom);
      const format = value('image-format');
      const lossy = format === 'jpeg' || format === 'webp';
      show('quality', lossy);
      show('quality-preset', lossy);
      show('matte', format === 'jpeg');
    }
    if (tool === 'extract-audio') {
      const format = value('audio-format');
      const aac = format === 'aac' || format === 'm4a';
      show('copy', aac);
      show('bitrate', ['mp3', 'ogg', 'aac', 'm4a'].includes(format) && !(aac && checked('copy')));
    }
  }

  type DiskPicker = (options: { suggestedName: string }) => Promise<FileSystemFileHandle>;
  const diskPicker = () => (window as Window & { showSaveFilePicker?: DiskPicker }).showSaveFilePicker;
  function canSaveDirectly(): boolean {
    if (!['video-converter', 'video-trimmer', 'video-compressor'].includes(tool) || batch.length > 1) return false;
    if (!diskPicker()) return false;
    const format = value('video-format');
    return ['mp4', 'mov', 'mkv', 'webm'].includes(format);
  }

  let estimator = new EtaEstimator();
  let lastProgress: { ratio: number | null; time: number | null } = { ratio: null, time: null };
  let progressTimer = 0;

  function progressUpdate(ratio: number | null, time: number | null = null): void {
    progressBox.hidden = false;
    lastProgress = { ratio, time };
    if (ratio !== null) trayJob?.update(ratio, status.textContent ?? '');
    if (ratio === null) progress.removeAttribute('value');
    else progress.value = clamp(ratio, 0, 1);
    renderProgress();
  }

  /** Percent, time left, elapsed time and speed; also refreshed twice a second. */
  function renderProgress(): void {
    const { ratio, time } = lastProgress;
    const estimate = estimator.update(ratio ?? 0, time);
    const set = (node: HTMLElement, text: string) => { if (node.textContent !== text) node.textContent = text; };
    progressBox.classList.toggle('is-indeterminate', ratio === null);
    set(progressPercent, ratio === null ? '' : `${(estimate.fraction * 100).toFixed(estimate.fraction < 0.1 ? 1 : 0)}%`);
    let eta = '';
    if (ratio !== null) {
      if (estimate.fraction >= 0.995) eta = t('Finishing…');
      else if (estimate.etaSeconds === null) eta = t('Estimating time left…');
      else eta = `${t('Time left')} ${formatDuration(estimate.etaSeconds)}`;
    }
    set(progressEta, eta);
    const parts = [`${t('Elapsed')} ${formatDuration(estimate.elapsedSeconds)}`];
    if (estimate.speed !== null && estimate.speed > 0) parts.push(`${t('Speed')} ${estimate.speed.toFixed(estimate.speed < 10 ? 1 : 0)}×`);
    set(progressDetail, parts.join(' · '));
  }

  async function perform(message: string, action: (signal: AbortSignal) => Promise<void>): Promise<void> {
    if (working) return;
    const operation = new AbortController();
    working = operation;
    trayJob = options.trackJob?.(QUICK_TOOLS.find(([id]) => id === tool)?.[1] ?? message);
    trayJob?.onCancel(() => operation.abort());
    let ok = false;
    estimator = new EtaEstimator();
    window.clearTimeout(measureTimer);
    measuring?.abort();
    setStatus(message); progressUpdate(null); update();
    progressTimer = window.setInterval(renderProgress, 500);
    try {
      await action(operation.signal);
      operation.signal.throwIfAborted();
      ok = true;
    } catch (error) {
      setStatus(isAbortError(error) ? 'Cancelled.' : error instanceof Error ? error.message : String(error));
    } finally {
      trayJob?.finish(status.textContent || (ok ? 'Done.' : 'Stopped.'), ok);
      trayJob = undefined;
      working = null;
      window.clearInterval(progressTimer);
      progressBox.hidden = true;
      update();
    }
  }

  async function loadFiles(files: File[], duplicate?: Layer, seeded?: Blob): Promise<void> {
    if (!files.length) return;
    await perform('Opening media…', async (signal) => {
      trayJob?.context(files[0].name, 'Opening media');
      pause();
      if (isCollage()) {
        const max = isImage() ? 12 : 4;
        if (layers.length + files.length > max) throw new Error(t('Too many layers for this canvas.') + ' ' + max);
        const added: Layer[] = [];
        try {
          for (const file of files) added.push(await createLayer(file, signal));
          signal.throwIfAborted();
        } catch (error) {
          for (const layer of added) disposeLayer(layer);
          throw error;
        }
        const first = layers.length;
        layers.push(...added);
        layerSelection = layers.length - 1;
        if (duplicate) Object.assign(added[0], { x: duplicate.x + 0.03, y: duplicate.y + 0.03, width: duplicate.width, height: duplicate.height,
          left: duplicate.left, right: duplicate.right, top: duplicate.top, bottom: duplicate.bottom, radius: duplicate.radius, end: duplicate.end });
        else if (!first) arrangeLayers();
        else for (const layer of added) { layer.x = 0.2; layer.y = 0.2; }
      } else {
        const file = files[0];
        batch = tool === 'video-compressor' && files.length > 1 ? files : [];
        const bitmap = isImage() ? await decodeImage(file, ffmpeg, signal) : undefined;
        const probe = !isImage() ? await probeVideo(file, signal) : undefined;
        if (bitmap && (bitmap.width > 8192 || bitmap.height > 8192 || bitmap.width * bitmap.height > 32_000_000)) {
          bitmap.close();
          throw new Error(t('This image exceeds the canvas size limit.'));
        }
        let maskSeed: ImageBitmap | undefined;
        try {
          maskSeed = seeded ? await decodeImage(seeded, ffmpeg, signal) : undefined;
          signal.throwIfAborted();
        } catch (error) {
          bitmap?.close(); maskSeed?.close();
          throw error;
        }
        disposeSource(source);
        source = { file, bitmap, probe, url: URL.createObjectURL(file) };
        initialMask?.close(); initialMask = maskSeed;
        if (probe) rotatePreview.src = source.url;
        else rotatePreview.removeAttribute('src');
        meta.textContent = file.name + ' · ' + (probe
          ? `${probe.width}×${probe.height} · ${timeLabel(probe.duration)}` : `${bitmap!.width}×${bitmap!.height}`);
        if (isCutout()) initMask(initialMask);
      }
      setResult();
      showLibrary(false);
      makeSettings(true); draw();
      setStatus('Ready.');
    });
  }

  function getVideoOptions(probe: MediaProbe, currentFrame: boolean): VideoOptions {
    let range = !currentFrame && field('start') ? clipRange(parseTime(value('start')), parseTime(value('end')), probe.duration)
      : { start: 0, end: probe.duration };
    let interval = number('interval', 1);
    if (currentFrame) {
      const frameTime = 1 / (probe.fps || 25);
      const start = clamp(rotatePreview.currentTime, 0, Math.max(0, probe.duration - frameTime));
      range = { start, end: Math.min(probe.duration, start + frameTime) };
      interval = frameTime;
    }
    return {
      range, interval,
      format: value('video-format', 'mp4') as VideoFormat,
      audioFormat: value('audio-format', 'mp3') as AudioFormat,
      resolution: number('resolution'), quality: number('quality', 80),
      targetMB: value('target') === 'custom' ? number('target-size') : number('target'),
      copy: checked('copy'), bitrate: number('bitrate'), track: number('track'), rotation: number('rotation'),
      flipX: checked('flip-x'), flipY: checked('flip-y'), speed: number('speed', 1),
      audio: (tool === 'video-compressor' ? (value('audio-kbps') === 'remove' ? 'mute' : 'keep') : value('audio', 'keep')) as VideoOptions['audio'],
      videoCodec: value('codec', 'auto'), audioKbps: value('audio-kbps') === 'remove' ? 0 : number('audio-kbps'),
      fps: number('fps'), loop: number('loop'), frameFormat: value('frame-format', 'png') as VideoOptions['frameFormat'],
    };
  }

  async function exportCurrent(currentFrame = false, disk?: FileSystemFileHandle): Promise<void> {
    if ((!isCollage() && !source) || (isCollage() && !layers.length) || !form.reportValidity()) return;
    await perform('Processing on this device…', async (signal) => {
      const target = currentFrame ? 'PNG' : isImage() ? value('image-format', 'png') :
        tool === 'video-compressor' ? compressFormat() : value('audio-format') || value('video-format');
      trayJob?.context(source?.file.name ?? layers[0]?.file.name ?? '', target.toUpperCase());
      pause();
      setResult();
      const report = ({ ratio, time }: { ratio: number | null; time?: number | null }) => progressUpdate(ratio, time ?? null);
      if (isCollage()) {
        const size = collageSize();
        if (size.width * size.height > 16_800_000) throw new Error(t('This image exceeds the canvas size limit.'));
        if (isImage()) {
          drawLayerFrame(false);
          try {
            const blob = await toBlob(canvas);
            signal.throwIfAborted();
            setResult([{ name: 'image-collage.png', blob }]);
          } finally { drawLayerFrame(); }
        }
        else {
          const transparent = checked('transparent');
          const blob = await renderVideoCollage(ffmpeg, layers, size, value('background'), transparent, layers[number('audio', -1)], signal, report);
          setResult([{ name: 'video-collage.' + (transparent ? 'webm' : 'mp4'), blob }]);
        }
      } else if (source?.bitmap) {
        if (tool === 'image-watermark' && !value('text').trim() && !logo) throw new Error(t('Enter watermark text or choose a logo.'));
        const canvas = canvasFor(resizeForImage());
        const context = canvas.getContext('2d')!;
        if (isCutout()) context.putImageData(createMaskImage(), 0, 0);
        else paintImage(context, canvas.width, canvas.height);
        const format = value('image-format', 'png') as ImageFormat;
        let blob: Blob, extension = format === 'jpeg' ? 'jpg' : format;
        try {
          blob = await encodeImage(canvas, format, number('quality', 90), ffmpeg, signal);
        } catch (error) {
          signal.throwIfAborted();
          if (format === 'png') throw error;
          blob = await toBlob(canvas); extension = 'png';
          signal.throwIfAborted();
          setResult([{ name: nameOf(source.file) + '-' + tool + '.png', blob }]);
          setStatus('The selected encoder could not export. A PNG is available instead.');
          return;
        }
        signal.throwIfAborted();
        setResult([{ name: nameOf(source.file) + '-' + tool + '.' + extension, blob }]);
      } else if (source?.probe && tool === 'video-compressor' && batch.length > 1 && !disk) {
        // Batch: each whole file with the same settings, one after another.
        const results: ToolFile[] = [];
        const failures: string[] = [];
        for (const [index, file] of batch.entries()) {
          trayJob?.context(file.name, target.toUpperCase());
          signal.throwIfAborted();
          setStatus(`${t('File')} ${index + 1} / ${batch.length} · ${file.name}`);
          try {
            const probe = file === source.file ? source.probe : await probeVideo(file, signal);
            const settings = { ...getVideoOptions(probe, false), range: { start: 0, end: probe.duration } };
            const generated = await processVideo(ffmpeg, 'video-compressor', file, probe, settings, {
              signal,
              onProgress: ({ ratio, time }) => progressUpdate((index + (ratio ?? 0)) / batch.length, time ?? null),
            });
            results.push(...generated.files);
            if (generated.note?.startsWith('Export exceeded')) failures.push(`${file.name}: ${t('over the size target')}`);
          } catch (error) {
            signal.throwIfAborted();
            failures.push(`${file.name}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        setResult(results);
        setStatus(`${results.length} / ${batch.length} ${t('files compressed.')}` + (failures.length ? ' ' + failures.join(' · ') : ''));
        return;
      } else if (source?.probe) {
        const settings = getVideoOptions(source.probe, currentFrame);
        if (tool === 'video-watermark') {
          if (!value('text').trim() && !logo) throw new Error(t('Enter watermark text or choose a logo.'));
          const width = rotatePreview.videoWidth || source.probe.width;
          const height = rotatePreview.videoHeight || source.probe.height;
          const overlay = canvasFor({ width: Math.ceil(width / 2) * 2, height: Math.ceil(height / 2) * 2 });
          drawWatermark(overlay.getContext('2d')!, overlay.width, overlay.height, watermark());
          settings.overlay = await toBlob(overlay);
        }
        const generated = await processVideo(ffmpeg, tool as VideoOperation, source.file, source.probe, settings, { signal, onProgress: report, disk });
        signal.throwIfAborted();
        const single = generated.files.length === 1 ? generated.files[0] : null;
        if (disk && single && !generated.savedToDisk) single.blob = await saveBlobToFile(single.blob, disk, signal);
        // Compare when the picture was re-encoded (not when the source was kept as is).
        const comparable = single && ['video-compressor', 'video-converter'].includes(tool) && single.blob.type.startsWith('video/') &&
          single.blob.size !== source.file.size;
        setResult(generated.files, comparable ? { offset: settings.range.start, length: settings.range.end - settings.range.start } : undefined);
        setStatus(generated.note ?? 'Export ready.');
        return;
      }
      setStatus('Export ready.');
    });
  }

  function selectTool(next: QuickTool, updateUrl = false): void {
    if (working) return;
    const nextImage = isImageTool(next);
    if (next !== tool) {
      pause();
      if (isImage() !== nextImage || isCollage() || next === 'image-collage' || next === 'video-collage') {
        disposeSource(source); source = null;
        initialMask?.close(); initialMask = undefined;
        for (const layer of layers) disposeLayer(layer);
        layers = [];
        rotatePreview.removeAttribute('src');
        rotatePreview.load();
      }
      original = null; paintedMask = null; mask = new Uint8ClampedArray(); undo = []; redo = [];
      batch = [];
      logo?.close(); logo = undefined;
      controls.replaceChildren();
      tool = next;
      if (isCutout()) initMask(initialMask);
      setResult();
      setStatus('');
    }
    nav.value = next;
    syncToolSelection();
    rotatePreview.style.transform = '';
    rotatePreview.muted = false;
    try { rotatePreview.playbackRate = 1; } catch { /* browser does not support rate adjustment */ }
    makeSettings(); update(); draw();
    if (updateUrl) options.onTool?.(next);
  }

  function syncLanguageFromUrl(): void {
    const next = preferredQuickLanguage();
    if (next === language) return;
    language = next;
    refreshLocale();
  }

  function refreshLocale(): void {
    root.lang = language === 'zh' ? 'zh-Hans' : language;
    for (const node of root.querySelectorAll<HTMLElement>('[data-quick-label]')) node.textContent = t(node.dataset.quickLabel!);
    for (const group of nav.querySelectorAll<HTMLOptGroupElement>('optgroup')) group.label = t(group.dataset.quickGroup!);
    for (const [node, label] of [[progress, 'Progress'], [canvas, 'Preview'], [rotatePreview, 'Preview']] as const) {
      node.setAttribute('aria-label', t(label));
    }
    localizeToolGrid();
    makeSettings();
    update();
    player.refresh();
    if (!working) draw();
  }

  window.addEventListener(QUICK_LOCALE_EVENT, (event) => {
    const next = (event as CustomEvent<QuickLanguage>).detail;
    if (next === language) return;
    language = next;
    refreshLocale();
  });

  function pointer(event: PointerEvent): { x: number; y: number } {
    const area = canvas.getBoundingClientRect();
    return { x: clamp((event.clientX - area.left) / area.width, 0, 0.99999), y: clamp((event.clientY - area.top) / area.height, 0, 0.99999) };
  }

  function dragMode(layer: Layer, { x, y }: { x: number; y: number }): LayerDrag['mode'] | null {
    const near = (a: number, b: number, limit: number) => Math.abs(a - b) < 11 / Math.max(limit, 1);
    const right = layer.x + layer.width, bottom = layer.y + layer.height;
    const nearX = (v: number) => near(x, v, canvas.clientWidth);
    const nearY = (v: number) => near(y, v, canvas.clientHeight);
    if (nearX(right) && nearY(bottom)) return 'resize';
    if (nearY((layer.y + bottom) / 2)) {
      if (nearX(layer.x)) return 'left';
      if (nearX(right)) return 'right';
    }
    if (nearX((layer.x + right) / 2)) {
      if (nearY(layer.y)) return 'top';
      if (nearY(bottom)) return 'bottom';
    }
    return null;
  }

  function applyLayerDrag(point: { x: number; y: number }, drag: LayerDrag): void {
    const { layer, start, mode } = drag;
    const step = checked('snap') ? 100 : 1000;
    const snap = (value: number) => Math.round(value * step) / step;
    const x = point.x - drag.x, y = point.y - drag.y;
    if (mode === 'move') {
      layer.x = clamp(snap(start.x + x), -1, 1);
      layer.y = clamp(snap(start.y + y), -1, 1);
    } else if (mode === 'resize') {
      layer.width = clamp(snap(start.width + x), 0.02, 2);
      layer.height = clamp(snap(start.height + y), 0.02, 2);
    } else {
      const horizontal = mode === 'left' || mode === 'right';
      const startEdge = mode === 'left' || mode === 'top';
      const remaining = horizontal ? 1 - start.left - start.right : 1 - start.top - start.bottom;
      const delta = (horizontal ? x / start.width : y / start.height) * (startEdge ? 1 : -1);
      const edgeLimit = Math.min(0.9, start[mode] + remaining * (1 - 0.01 / (horizontal ? start.width : start.height)));
      const crop = clamp(start[mode] + delta * remaining, 0, edgeLimit);
      const removed = (crop - start[mode]) / remaining;
      layer[mode] = crop;
      if (horizontal) {
        layer.width = start.width * (1 - removed);
        if (startEdge) layer.x = start.x + start.width * removed;
      } else {
        layer.height = start.height * (1 - removed);
        if (startEdge) layer.y = start.y + start.height * removed;
      }
    }
    for (const key of ['x', 'y', 'width', 'height', 'left', 'right', 'top', 'bottom'] as const) {
      field('layer-' + key).value = String(Math.round(layer[key] * 100));
    }
    draw();
  }

  canvas.addEventListener('pointerdown', event => {
    if (working || event.button !== 0) return;
    const point = pointer(event);
    const { x, y } = point;
    if (isCollage()) {
      const selected = layers[layerSelection];
      const mode = selected && dragMode(selected, point);
      let index = mode ? layerSelection : layers.length - 1;
      if (!mode) {
        for (; index >= 0; index--) {
          const layer = layers[index];
          if (x >= layer.x && x <= layer.x + layer.width && y >= layer.y && y <= layer.y + layer.height) break;
        }
      }
      if (index < 0) return;
      layerSelection = index;
      const layer = layers[index];
      drag = { layer, x, y, start: { ...layer }, mode: mode || 'move' };
      canvas.setPointerCapture(event.pointerId);
      makeSettings();
    } else if (isCutout() && original) {
      const px = x * original.width, py = y * original.height;
      if (value('brush') === 'pick') {
        const i = (Math.floor(py) * original.width + Math.floor(px)) * 4;
        sampled = [original.data[i], original.data[i + 1], original.data[i + 2]];
        field('key-color').value = '#' + sampled.map(byte => byte.toString(16).padStart(2, '0')).join('');
        setStatus('Color sampled. Adjust tolerance and remove the sampled color.');
        return;
      }
      rememberMask();
      stroke = { x: px, y: py };
      canvas.setPointerCapture(event.pointerId);
      applyBrush(px, py);
    }
  });
  canvas.addEventListener('pointermove', event => {
    const { x, y } = pointer(event);
    if (drag) applyLayerDrag({ x, y }, drag);
    else if (stroke && original) {
      const px = x * original.width, py = y * original.height;
      const dx = px - stroke.x, dy = py - stroke.y;
      const count = Math.max(1, Math.ceil(Math.hypot(dx, dy) / Math.max(1, number('brush-size') / 4)));
      for (let i = 1; i <= count; i++) applyBrush(stroke.x + dx * i / count, stroke.y + dy * i / count);
      stroke = { x: px, y: py };
    }
  });
  canvas.addEventListener('lostpointercapture', () => { stroke = null; drag = null; });

  const setField = (id: string, value: number) => { field(id).value = String(value); };
  form.addEventListener('input', (event) => {
    const target = event.target as HTMLInputElement;
    const key = target.id.slice(2);
    if (key === 'key-color') sampled = null;
    if (key === 'aspect') {
      const sizes: Record<string, [number, number]> = { landscape: [1280, 720], vertical: [720, 1280], square: [1080, 1080], classic: [1200, 900] };
      const size = sizes[target.value];
      if (size) { setField('width', size[0]); setField('height', size[1]); }
    }
    if (key === 'layer') { layerSelection = Number(target.value); makeSettings(); }
    if (key.startsWith('layer-') && layers[layerSelection]) {
      const layer = layers[layerSelection];
      const field = key.slice(6);
      if (field === 'end') layer.end = target.value as Layer['end'];
      else if (target.validity.valid) {
        const value = percent(Number(target.value));
        if (field === 'left' && value + layer.right >= 0.98 || field === 'right' && value + layer.left >= 0.98 ||
          field === 'top' && value + layer.bottom >= 0.98 || field === 'bottom' && value + layer.top >= 0.98) {
          target.value = String(Math.round(layer[field] * 100));
        } else layer[field as 'x' | 'y' | 'width' | 'height' | 'left' | 'right' | 'top' | 'bottom' | 'radius'] = value;
      }
    }
    if (key === 'collage-time') { pause(); updateCollageTime(Number(target.value)); }
    if (key === 'speed-preset' && target.value !== 'custom') setField('speed', Number(target.value));
    if (key === 'speed') field('speed-preset').value = 'custom';
    if (key === 'quality-preset' && target.value !== 'custom') setField('quality', Number(target.value));
    if (key === 'quality') field('quality-preset').value = 'custom';
    if ((key === 'width' || key === 'height') && source?.bitmap && tool === 'image-converter' && target.validity.valid) {
      field('scale').value = 'custom';
      if (checked('lock')) {
        const ratio = source.bitmap.width / source.bitmap.height;
        setField(key === 'width' ? 'height' : 'width', Math.max(1, Math.round(Number(target.value) * (key === 'width' ? 1 / ratio : ratio))));
      }
    }
    if (key === 'scale' && target.value !== 'custom' && source?.bitmap) {
      setField('width', resizeForImage().width);
      setField('height', resizeForImage().height);
    }
    updateFieldVisibility();
    if (!form.querySelector(':invalid')) draw();
    directSave.hidden = !canSaveDirectly();
  });
  controls.addEventListener('change', (event) => {
    const target = event.target as HTMLInputElement;
    if (target.id !== 'q-logo') return;
    const file = target.files?.[0];
    if (file) void perform('Opening media…', async signal => {
      const next = await decodeImage(file, ffmpeg, signal);
      logo?.close(); logo = next; draw(); setStatus('Ready.');
    });
  });
  rotatePreview.addEventListener('loadedmetadata', draw);
  rotatePreview.addEventListener('error', () => {
    if (source?.probe) setStatus('This browser cannot preview the file. You can still export it.');
  });
  drop.addEventListener('click', () => input.click());
  drop.addEventListener('dragover', (event) => { event.preventDefault(); if (!working) drop.classList.add('is-dragging'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('is-dragging'));
  drop.addEventListener('drop', (event) => {
    event.preventDefault();
    drop.classList.remove('is-dragging');
    if (working) return;
    const files = Array.from(event.dataTransfer?.files ?? []);
    void loadFiles(isCollage() || tool === 'video-compressor' ? files : files.slice(0, 1));
  });
  input.addEventListener('change', () => {
    const files = Array.from(input.files ?? []);
    input.value = '';
    void loadFiles(files);
  });
  reset.onclick = () => {
    if (working) return;
    pause();
    logo?.close(); logo = undefined;
    sampled = null;
    controls.replaceChildren();
    makeSettings();
    update();
    draw();
  };
  controls.addEventListener('invalid', event => {
    const details = (event.target as HTMLElement).closest('details');
    if (details) details.open = true;
  }, true);
  nav.addEventListener('change', () => selectTool(quickTool(nav.value), true));
  cancel.addEventListener('click', () => working?.abort());
  form.addEventListener('submit', event => { event.preventDefault(); void exportCurrent(); });
  directSave.addEventListener('click', () => {
    const picker = diskPicker();
    if (!source || !picker || !form.reportValidity()) return;
    const selected = source;
    const selectedTool = tool;
    const format = value('video-format', 'mp4');
    const name = nameOf(source.file) + '-' + tool + '.' + format;
    void picker.call(window, { suggestedName: name }).then(handle => {
      if (source === selected && tool === selectedTool) return exportCurrent(false, handle);
    }).catch(error => {
      if (!isAbortError(error)) setStatus(error instanceof Error ? error.message : String(error));
    });
  });
  handoff.addEventListener('click', () => {
    if (source) options.open(source.file, isImage() ? 'vision' : 'video');
  });

  for (const [image, label] of [[false, 'Video tools'], [true, 'Image tools']] as const) {
    const group = document.createElement('optgroup');
    group.dataset.quickGroup = label;
    for (const [id, title] of QUICK_TOOLS) {
      if (isImageTool(id) !== image) continue;
      const option = new Option('', id);
      localizeText(option, title);
      group.append(option);
    }
    nav.append(group);
  }
  renderToolGrid();
  refreshLocale();
  selectTool(tool);

  return {
    current: () => tool,
    show(id?: string) {
      syncLanguageFromUrl();
      if (id && id !== tool) {
        clearFilters();
        selectTool(quickTool(id));
      }
      options.onTool?.(tool);
    },
    pause,
    async refine(file: File, cutout: Blob) {
      selectTool('background-remover', true);
      await loadFiles([file], undefined, cutout);
    },
    /** Open a dropped file in a given tool (used by the drop-anywhere menu). */
    async openFile(file: File, id?: string) {
      if (id) selectTool(quickTool(id), true);
      await loadFiles([file]);
    },
  };
}
