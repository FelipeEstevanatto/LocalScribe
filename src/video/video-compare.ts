/**
 * Before/after video comparison for the Quick tools: a wipe slider or two
 * panes side by side, with both videos playing in sync, plus zoom and pan
 * that apply to both at once so detail and compression artefacts line up.
 *
 * The result video is the clock; the original follows it (offset by where
 * the exported range starts), nudged by playback rate for small drift and
 * re-seeked for large drift.
 */
import { formatPlayerTime } from '../audio/range-player.ts';

export interface CompareSide {
  src: string;
  label: string;
}

export interface VideoCompareOptions {
  before: CompareSide & { /** Seconds into the original where the result starts. */ offset: number };
  after: CompareSide;
  fps?: number;
  t: (text: string) => string;
}

export interface VideoCompare {
  element: HTMLElement;
  destroy(): void;
}

type Mode = 'slider' | 'side' | 'difference' | 'result';

const MIN_ZOOM = 1;
const MAX_ZOOM = 8;

/** Pan offsets that keep a zoomed picture covering its frame. */
export function clampPan(x: number, y: number, zoom: number, width: number, height: number): { x: number; y: number } {
  const limitX = ((zoom - 1) * width) / 2;
  const limitY = ((zoom - 1) * height) / 2;
  return { x: Math.min(limitX, Math.max(-limitX, x)), y: Math.min(limitY, Math.max(-limitY, y)) };
}

/** New pan after zooming from `from` to `to` around a point given relative to the frame's centre. */
export function zoomAround(pan: { x: number; y: number }, from: number, to: number, point: { x: number; y: number }): { x: number; y: number } {
  const ratio = to / from;
  return { x: point.x - (point.x - pan.x) * ratio, y: point.y - (point.y - pan.y) * ratio };
}

export function createVideoCompare(options: VideoCompareOptions): VideoCompare {
  const { t } = options;
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, parent?: HTMLElement) => {
    const node = document.createElement(tag);
    node.className = className;
    parent?.append(node);
    return node;
  };
  const root = make('div', 'vc');
  const toolbar = make('div', 'vc-toolbar', root);
  const modes = make('div', 'vc-modes', toolbar);
  modes.setAttribute('role', 'group');
  modes.setAttribute('aria-label', t('Comparison'));
  const modeButtons = new Map<Mode, HTMLButtonElement>();
  for (const [mode, label] of [['slider', 'Slider'], ['side', 'Side by side'], ['difference', 'Difference'], ['result', 'Result only']] as const) {
    const button = make('button', 'vc-mode', modes);
    button.type = 'button';
    button.textContent = t(label);
    button.addEventListener('click', () => setMode(mode));
    modeButtons.set(mode, button);
  }
  // Difference mode brightens the blend so small errors show.
  const boost = make('select', 'vc-difference-boost select', toolbar);
  boost.setAttribute('aria-label', t('Brighten differences'));
  boost.title = t('Brighten differences');
  for (const factor of [1, 4, 16]) boost.add(new Option(`${factor}×`, String(factor), factor === 4, factor === 4));
  boost.addEventListener('change', () => stage.style.setProperty('--vc-boost', boost.value));
  const zoomGroup = make('div', 'vc-zoom', toolbar);
  const zoomButton = (text: string, label: string, run: () => void) => {
    const button = make('button', 'vc-icon', zoomGroup);
    button.type = 'button';
    button.textContent = text;
    button.title = t(label);
    button.setAttribute('aria-label', t(label));
    button.addEventListener('click', run);
    return button;
  };
  zoomButton('−', 'Zoom out', () => zoomTo(zoom / 2));
  const zoomLabel = make('span', 'vc-zoom-label', zoomGroup);
  zoomButton('+', 'Zoom in', () => zoomTo(zoom * 2));
  const fitButton = zoomButton('1:1', 'Reset zoom', () => zoomTo(1));
  fitButton.classList.add('vc-fit');

  const stage = make('div', 'vc-stage', root);
  stage.tabIndex = 0;
  stage.setAttribute('aria-label', t('Comparison. Drag to move the divider; scroll or use + and − to zoom; drag to pan when zoomed.'));
  stage.dataset.differenceLabel = t('Bright areas changed');
  stage.style.setProperty('--vc-boost', '4');
  const layer = (side: 'before' | 'after', source: CompareSide) => {
    const box = make('div', `vc-layer vc-${side}`, stage);
    const video = make('video', 'vc-video', box);
    video.src = source.src;
    video.preload = 'auto';
    video.playsInline = true;
    video.muted = side === 'before';
    video.setAttribute('aria-label', source.label);
    const label = make('span', 'vc-label', box);
    label.textContent = source.label;
    return { box, video };
  };
  const before = layer('before', options.before);
  const after = layer('after', options.after);
  const divider = make('div', 'vc-divider', stage);
  divider.setAttribute('role', 'slider');
  divider.tabIndex = 0;
  divider.setAttribute('aria-label', t('Divider position'));
  divider.setAttribute('aria-valuemin', '0');
  divider.setAttribute('aria-valuemax', '100');

  const controls = make('div', 'vc-controls', root);
  const control = (label: string, svg: string, run: () => void) => {
    const button = make('button', 'rp-button', controls);
    button.type = 'button';
    button.title = t(label);
    button.setAttribute('aria-label', t(label));
    button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${svg}</svg>`;
    button.addEventListener('click', run);
    return button;
  };
  const playButton = control('Play', '<path d="M8 5.5v13l11-6.5z" fill="currentColor" stroke="none"/>', () => toggle());
  control('Previous frame', '<path d="M6 6v12M18 6l-8 6 8 6z"/>', () => step(-1));
  control('Next frame', '<path d="M18 6v12M6 6l8 6-8 6z"/>', () => step(1));
  const seek = make('input', 'vc-seek', controls);
  seek.type = 'range';
  seek.min = '0';
  seek.step = '0.01';
  seek.value = '0';
  seek.setAttribute('aria-label', t('Timeline'));
  const clock = make('span', 'rp-clock', controls);

  let mode: Mode = 'slider';
  let split = 50;
  let zoom = 1;
  let pan = { x: 0, y: 0 };
  let frame = 0;
  let destroyed = false;
  let drag: { kind: 'divider' | 'pan'; pointer: number; x: number; y: number; pan: { x: number; y: number } } | null = null;

  const length = () => (Number.isFinite(after.video.duration) ? after.video.duration : 0);
  const frameTime = () => 1 / Math.max(1, options.fps || 30);
  const target = () => after.video.currentTime + options.before.offset;

  function setMode(next: Mode): void {
    mode = next;
    root.dataset.mode = next;
    for (const [key, button] of modeButtons) button.setAttribute('aria-pressed', String(key === next));
    if (next === 'result') before.video.pause();
    else if (!after.video.paused) void before.video.play().catch(() => undefined);
    syncBefore(true);
    // The frame changes size between modes: keep the pan inside the new one.
    const box = frameBox();
    if (box.width > 0) pan = clampPan(pan.x, pan.y, zoom, box.width, box.height);
    applyView();
  }

  function applyView(): void {
    stage.style.setProperty('--vc-split', `${split}%`);
    stage.style.setProperty('--vc-x', `${pan.x}px`);
    stage.style.setProperty('--vc-y', `${pan.y}px`);
    stage.style.setProperty('--vc-zoom', String(zoom));
    // At 2x and above, show the real pixels instead of a smoothed picture.
    stage.classList.toggle('vc-pixels', zoom >= 2);
    stage.classList.toggle('vc-zoomed', zoom > 1);
    zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
    divider.setAttribute('aria-valuenow', String(Math.round(split)));
  }

  /** The visible frame's size: one pane in side-by-side mode, the whole stage otherwise. */
  function frameBox(): DOMRect {
    return (mode === 'side' ? after.box : stage).getBoundingClientRect();
  }

  function zoomTo(next: number, point?: { x: number; y: number }): void {
    const clamped = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next));
    const box = frameBox();
    const moved = zoomAround(pan, zoom, clamped, point ?? { x: 0, y: 0 });
    zoom = clamped;
    pan = clampPan(moved.x, moved.y, zoom, box.width, box.height);
    applyView();
  }

  function syncBefore(force = false): void {
    if (mode === 'result') return;
    const wanted = target();
    const drift = before.video.currentTime - wanted;
    if (force || Math.abs(drift) > 0.12 || after.video.paused) {
      if (Math.abs(drift) > 0.001) before.video.currentTime = Math.max(0, wanted);
      before.video.playbackRate = 1;
    } else {
      // Small drift: run the original a little faster or slower to catch up.
      before.video.playbackRate = Math.abs(drift) < 0.02 ? 1 : Math.min(1.1, Math.max(0.9, 1 - drift * 2));
    }
  }

  function drawTime(): void {
    const now = after.video.currentTime;
    seek.max = String(length() || 0);
    seek.value = String(now);
    clock.textContent = `${formatPlayerTime(now)} / ${formatPlayerTime(length())}`;
  }

  function tick(): void {
    frame = 0;
    if (destroyed) return;
    if (!after.video.paused) syncBefore();
    drawTime();
    if (!after.video.paused) frame = requestAnimationFrame(tick);
  }

  function toggle(): void {
    if (after.video.paused) {
      if (after.video.ended) after.video.currentTime = 0;
      syncBefore(true);
      void after.video.play().catch(() => undefined);
      if (mode !== 'result') void before.video.play().catch(() => undefined);
    } else {
      after.video.pause();
      before.video.pause();
      syncBefore(true);
    }
  }

  function step(direction: number): void {
    after.video.pause();
    before.video.pause();
    after.video.currentTime = Math.min(length(), Math.max(0, after.video.currentTime + direction * frameTime()));
    syncBefore(true);
    drawTime();
  }

  seek.addEventListener('input', () => {
    after.video.currentTime = Number(seek.value);
    syncBefore(true);
    drawTime();
  });

  const icon = (playing: boolean) => playing
    ? '<path d="M8 5h3v14H8zM13 5h3v14h-3z" fill="currentColor" stroke="none"/>'
    : '<path d="M8 5.5v13l11-6.5z" fill="currentColor" stroke="none"/>';
  const onPlayState = () => {
    const playing = !after.video.paused;
    playButton.querySelector('svg')!.innerHTML = icon(playing);
    const label = t(playing ? 'Pause' : 'Play');
    playButton.title = label;
    playButton.setAttribute('aria-label', label);
    if (!playing) before.video.pause();
    if (!frame) frame = requestAnimationFrame(tick);
  };
  after.video.addEventListener('play', onPlayState);
  after.video.addEventListener('pause', onPlayState);
  after.video.addEventListener('ended', onPlayState);
  after.video.addEventListener('seeked', () => { if (!frame) drawTime(); });
  after.video.addEventListener('loadedmetadata', () => {
    stage.style.setProperty('--vc-ratio', String(after.video.videoWidth / Math.max(1, after.video.videoHeight)));
    drawTime();
  });
  before.video.addEventListener('loadedmetadata', () => syncBefore(true));

  // Pointer: the divider handle moves the split; elsewhere drag pans when
  // zoomed, or moves the split in slider mode. Wheel zooms around the pointer.
  stage.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    const onDivider = event.target === divider || divider.contains(event.target as Node);
    const kind = mode === 'slider' && (onDivider || zoom === 1) ? 'divider' : zoom > 1 ? 'pan' : null;
    if (!kind) return;
    drag = { kind, pointer: event.pointerId, x: event.clientX, y: event.clientY, pan: { ...pan } };
    try { stage.setPointerCapture(event.pointerId); } catch { /* the pointer is already gone */ }
    stage.classList.add('vc-dragging');
    move(event);
    event.preventDefault();
  });
  const move = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.pointer) return;
    if (drag.kind === 'divider') {
      const box = stage.getBoundingClientRect();
      split = Math.min(100, Math.max(0, ((event.clientX - box.left) / Math.max(1, box.width)) * 100));
    } else {
      const box = frameBox();
      pan = clampPan(drag.pan.x + event.clientX - drag.x, drag.pan.y + event.clientY - drag.y, zoom, box.width, box.height);
    }
    applyView();
  };
  stage.addEventListener('pointermove', move);
  const release = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.pointer) return;
    drag = null;
    stage.classList.remove('vc-dragging');
  };
  stage.addEventListener('pointerup', release);
  stage.addEventListener('pointercancel', release);
  stage.addEventListener('wheel', (event) => {
    event.preventDefault();
    const box = mode === 'side'
      ? ((event.target as HTMLElement).closest('.vc-layer') ?? after.box).getBoundingClientRect()
      : stage.getBoundingClientRect();
    const point = { x: event.clientX - box.left - box.width / 2, y: event.clientY - box.top - box.height / 2 };
    zoomTo(zoom * (event.deltaY < 0 ? 1.25 : 0.8), point);
  }, { passive: false });
  stage.addEventListener('dblclick', (event) => {
    const box = frameBox();
    zoomTo(zoom > 1 ? 1 : 2, { x: event.clientX - box.left - box.width / 2, y: event.clientY - box.top - box.height / 2 });
  });

  root.addEventListener('keydown', (event) => {
    const targetNode = event.target as HTMLElement;
    if (targetNode.tagName === 'INPUT' || (targetNode.tagName === 'BUTTON' && (event.key === ' ' || event.key === 'Enter'))) return;
    let handled = true;
    if (event.key === ' ' || event.key === 'k') toggle();
    else if (event.key === '+' || event.key === '=') zoomTo(zoom * 2);
    else if (event.key === '-') zoomTo(zoom / 2);
    else if (event.key === '0') zoomTo(1);
    else if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && targetNode === divider) {
      split = Math.min(100, Math.max(0, split + (event.key === 'ArrowLeft' ? -5 : 5)));
      applyView();
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') step(event.key === 'ArrowLeft' ? -1 : 1);
    else handled = false;
    if (handled) event.preventDefault();
  });

  const resize = new ResizeObserver(() => {
    const box = frameBox();
    if (box.width > 0) pan = clampPan(pan.x, pan.y, zoom, box.width, box.height);
    applyView();
  });
  resize.observe(stage);

  setMode('slider');
  applyView();
  drawTime();

  return {
    element: root,
    destroy() {
      destroyed = true;
      cancelAnimationFrame(frame);
      resize.disconnect();
      for (const video of [before.video, after.video]) {
        video.pause();
        video.removeAttribute('src');
        video.load();
      }
    },
  };
}
