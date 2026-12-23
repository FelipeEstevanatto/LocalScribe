/**
 * A small video player for the Quick tools: play/pause, frame steps, and a
 * timeline that shows what is buffered, the playhead, and draggable start and
 * end markers for the part a tool processes. It drives the page's own <video>
 * element. Work happens only on events, plus an animation frame loop while
 * the video plays or a marker is dragged.
 */

export interface RangePlayerOptions {
  /** Translate visible text and labels. */
  t: (text: string) => string;
  /** Media length in seconds (the probe's, when the element's is unknown). */
  duration: () => number;
  /** Frames per second, for frame steps. */
  fps: () => number;
}

export interface RangePlayer {
  element: HTMLElement;
  /** Show the markers and keep the selection; off for tools without a range. */
  setRangeEnabled(enabled: boolean): void;
  setRange(start: number, end: number): void;
  getRange(): { start: number; end: number };
  /** Called while markers move (from a drag, a key, or a button). */
  onRange: ((start: number, end: number) => void) | null;
  /** Redraw after the source or the language changed. */
  refresh(): void;
}

type Drag = { kind: 'seek' | 'start' | 'end'; pointer: number; left: number; width: number };

const ICONS = {
  play: '<path d="M8 5.5v13l11-6.5z" fill="currentColor" stroke="none"/>',
  pause: '<path d="M8 5h3v14H8zM13 5h3v14h-3z" fill="currentColor" stroke="none"/>',
  previous: '<path d="M6 6v12M18 6l-8 6 8 6z"/>',
  next: '<path d="M18 6v12M6 6l8 6-8 6z"/>',
  start: '<path d="M10 5H7v14h3M14 12h7M17 9l-3 3 3 3"/>',
  end: '<path d="M14 5h3v14h-3M3 12h7M7 9l3 3-3 3"/>',
  loop: '<path d="M17 2l3 3-3 3"/><path d="M4 11V9a4 4 0 0 1 4-4h12M7 22l-3-3 3-3"/><path d="M20 13v2a4 4 0 0 1-4 4H4"/>',
  sound: '<path d="M11 5 6 9H3v6h3l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/>',
  muted: '<path d="M11 5 6 9H3v6h3l5 4z"/><path d="M22 9l-6 6M16 9l6 6"/>',
};

/** "1:05.40" (or "1:02:05.40" past an hour). */
export function formatPlayerTime(seconds: number): string {
  const value = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const hundredths = Math.floor(value * 100 + 1e-6);
  const hours = Math.floor(hundredths / 360_000);
  const minutes = Math.floor(hundredths / 6000) % 60;
  const secs = Math.floor(hundredths / 100) % 60;
  const fraction = String(hundredths % 100).padStart(2, '0');
  const tail = `${String(secs).padStart(2, '0')}.${fraction}`;
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${tail}` : `${minutes}:${tail}`;
}

/** Keep a selection inside [0, duration] and at least `minimum` long. */
export function clampRange(start: number, end: number, duration: number, minimum: number): { start: number; end: number } {
  const length = Math.max(0, duration);
  const gap = Math.min(minimum, length);
  let from = Math.min(Math.max(0, Number.isFinite(start) ? start : 0), length - gap);
  let to = Math.min(length, Math.max(Number.isFinite(end) ? end : length, from + gap));
  if (to - from < gap) from = Math.max(0, to - gap);
  from = Math.max(0, from);
  to = Math.max(from, to);
  return { start: from, end: to };
}

export function createRangePlayer(video: HTMLVideoElement, options: RangePlayerOptions): RangePlayer {
  const { t } = options;
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, parent?: HTMLElement) => {
    const node = document.createElement(tag);
    node.className = className;
    parent?.append(node);
    return node;
  };
  const icon = (button: HTMLElement, name: keyof typeof ICONS) => {
    button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`;
  };

  const root = make('div', 'range-player');
  root.hidden = true;
  const timeline = make('div', 'rp-timeline', root);
  timeline.setAttribute('role', 'slider');
  timeline.tabIndex = 0;
  const track = make('div', 'rp-track', timeline);
  const buffered = make('div', 'rp-buffered', track);
  const selection = make('div', 'rp-selection', track);
  const played = make('div', 'rp-played', track);
  const playhead = make('div', 'rp-playhead', timeline);
  const hover = make('div', 'rp-hover', timeline);
  const thumb = make('canvas', 'rp-thumb', hover);
  const hoverTime = make('span', 'rp-hover-time', hover);
  const markers = {
    start: make('div', 'rp-marker rp-marker-start', timeline),
    end: make('div', 'rp-marker rp-marker-end', timeline),
  };
  for (const marker of Object.values(markers)) {
    marker.setAttribute('role', 'slider');
    marker.tabIndex = 0;
  }

  const bar = make('div', 'rp-bar', root);
  const control = (name: keyof typeof ICONS, run: () => void, parent: HTMLElement = bar) => {
    const button = make('button', 'rp-button', parent);
    button.type = 'button';
    icon(button, name);
    button.addEventListener('click', run);
    return button;
  };
  const playButton = control('play', () => toggle());
  const previousButton = control('previous', () => step(-1));
  const nextButton = control('next', () => step(1));
  const clock = make('span', 'rp-clock', bar);
  make('span', 'rp-spacer', bar);
  const rangeGroup = make('div', 'rp-range', bar);
  const startButton = control('start', () => mark('start', video.currentTime), rangeGroup);
  const selectionLabel = make('span', 'rp-selection-label', rangeGroup);
  const endButton = control('end', () => mark('end', video.currentTime), rangeGroup);
  const loopButton = control('loop', () => {
    loop = !loop;
    refreshButtons();
  }, rangeGroup);
  const muteButton = control('sound', () => {
    video.muted = !video.muted;
  });

  let enabled = false;
  let start = 0;
  let end = 0;
  let loop = false;
  let drag: Drag | null = null;
  let frame = 0;

  const duration = () => {
    const known = video.duration;
    return Number.isFinite(known) && known > 0 ? known : Math.max(0, options.duration() || 0);
  };
  const frameTime = () => 1 / Math.max(1, options.fps() || 30);
  const share = (seconds: number) => {
    const length = duration();
    return length > 0 ? Math.min(100, Math.max(0, (seconds / length) * 100)) : 0;
  };

  function setRange(nextStart: number, nextEnd: number, notify = false): void {
    ({ start, end } = clampRange(nextStart, nextEnd, duration(), frameTime()));
    drawRange();
    if (notify) player.onRange?.(start, end);
  }

  function mark(which: 'start' | 'end', seconds: number): void {
    if (which === 'start') setRange(seconds, Math.max(end, seconds + frameTime()), true);
    else setRange(Math.min(start, seconds - frameTime()), seconds, true);
  }

  function seek(seconds: number): void {
    const length = duration();
    if (!(length > 0)) return;
    video.currentTime = Math.min(Math.max(0, seconds), length);
    drawTime();
  }

  function step(direction: number, seconds = frameTime()): void {
    video.pause();
    seek(video.currentTime + direction * seconds);
  }

  function toggle(): void {
    if (!video.paused) {
      video.pause();
      return;
    }
    // Play the selection from its start when the playhead is outside it.
    if (enabled && (video.currentTime < start || video.currentTime >= end - frameTime() / 2)) seek(start);
    void video.play().catch(() => undefined);
  }

  function drawRange(): void {
    const from = share(start);
    const to = share(end);
    selection.style.left = `${from}%`;
    selection.style.width = `${Math.max(0, to - from)}%`;
    markers.start.style.left = `${from}%`;
    markers.end.style.left = `${to}%`;
    const length = duration();
    for (const [which, value] of [['start', start], ['end', end]] as const) {
      const marker = markers[which];
      marker.setAttribute('aria-valuemin', '0');
      marker.setAttribute('aria-valuemax', length.toFixed(2));
      marker.setAttribute('aria-valuenow', value.toFixed(2));
      marker.setAttribute('aria-valuetext', formatPlayerTime(value));
    }
    selectionLabel.textContent = `${formatPlayerTime(start)} – ${formatPlayerTime(end)} · ${(end - start).toFixed(2)} s`;
  }

  function drawTime(): void {
    const now = video.currentTime;
    const at = share(now);
    played.style.width = `${at}%`;
    playhead.style.left = `${at}%`;
    clock.textContent = `${formatPlayerTime(now)} / ${formatPlayerTime(duration())}`;
    timeline.setAttribute('aria-valuemax', duration().toFixed(2));
    timeline.setAttribute('aria-valuenow', now.toFixed(2));
    timeline.setAttribute('aria-valuetext', formatPlayerTime(now));
  }

  function drawBuffered(): void {
    const ranges = video.buffered;
    const parts: string[] = [];
    for (let i = 0; i < ranges.length; i += 1) {
      parts.push(`<span style="left:${share(ranges.start(i))}%;width:${Math.max(0, share(ranges.end(i)) - share(ranges.start(i)))}%"></span>`);
    }
    const html = parts.join('');
    if (buffered.innerHTML !== html) buffered.innerHTML = html;
  }

  function refreshButtons(): void {
    icon(playButton, video.paused ? 'play' : 'pause');
    icon(muteButton, video.muted ? 'muted' : 'sound');
    const labels: [HTMLElement, string][] = [
      [playButton, video.paused ? 'Play' : 'Pause'],
      [previousButton, 'Previous frame'],
      [nextButton, 'Next frame'],
      [startButton, 'Set start at playhead'],
      [endButton, 'Set end at playhead'],
      [loopButton, 'Loop selection'],
      [muteButton, video.muted ? 'Unmute' : 'Mute'],
      [markers.start, 'Start time'],
      [markers.end, 'End time'],
      [timeline, 'Timeline'],
    ];
    for (const [node, label] of labels) {
      node.setAttribute('aria-label', t(label));
      node.title = t(label);
    }
    loopButton.setAttribute('aria-pressed', String(loop));
    root.classList.toggle('rp-has-range', enabled);
    rangeGroup.hidden = !enabled;
  }

  function tick(): void {
    frame = 0;
    if (enabled && loop && !video.paused && video.currentTime >= end) seek(start);
    else if (enabled && !loop && !video.paused && video.currentTime >= end && video.currentTime < end + 0.25) video.pause();
    drawTime();
    if (!video.paused || drag) frame = requestAnimationFrame(tick);
  }
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(tick);
  };

  // Pointer: drag a marker, or scrub anywhere else on the timeline.
  const timeAt = (clientX: number, from: Drag) => ((clientX - from.left) / from.width) * duration();
  timeline.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || !(duration() > 0)) return;
    const box = track.getBoundingClientRect();
    const target = event.target as HTMLElement;
    const kind = enabled && target === markers.start ? 'start' : enabled && target === markers.end ? 'end' : 'seek';
    drag = { kind, pointer: event.pointerId, left: box.left, width: Math.max(1, box.width) };
    try { timeline.setPointerCapture(event.pointerId); } catch { /* the pointer is already gone */ }
    (kind === 'seek' ? timeline : markers[kind]).focus({ preventScroll: true });
    root.classList.add('rp-dragging');
    video.pause();
    move(event);
    event.preventDefault();
  });
  const move = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.pointer) return;
    const seconds = timeAt(event.clientX, drag);
    if (drag.kind === 'seek') seek(seconds);
    else {
      mark(drag.kind, seconds);
      // Show the frame under the marker while it moves.
      seek(drag.kind === 'start' ? start : end);
    }
    schedule();
  };
  timeline.addEventListener('pointermove', (event) => {
    if (drag) {
      move(event);
      return;
    }
    const box = track.getBoundingClientRect();
    const seconds = ((event.clientX - box.left) / Math.max(1, box.width)) * duration();
    const at = Math.min(Math.max(0, seconds), duration());
    hoverTime.textContent = formatPlayerTime(at);
    hover.style.left = `${share(seconds)}%`;
    showThumb(at);
  });
  const release = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.pointer) return;
    drag = null;
    root.classList.remove('rp-dragging');
  };
  timeline.addEventListener('pointerup', release);
  timeline.addEventListener('pointercancel', release);

  // Hover thumbnails: a hidden copy of the video seeks to the hovered time.
  // One seek at a time, always to the latest request; frames are cached per
  // half second so moving back and forth costs nothing.
  const THUMB_WIDTH = 160;
  const thumbs = new Map<number, ImageBitmap>();
  let scout: HTMLVideoElement | null = null;
  let scoutBusy = false;
  let wanted: number | null = null;
  const thumbContext = thumb.getContext('2d');
  const paint = (bitmap: ImageBitmap) => {
    if (thumb.width !== bitmap.width || thumb.height !== bitmap.height) {
      thumb.width = bitmap.width;
      thumb.height = bitmap.height;
    }
    thumbContext?.drawImage(bitmap, 0, 0);
    hover.classList.add('rp-has-thumb');
  };
  const clearThumbs = () => {
    for (const bitmap of thumbs.values()) bitmap.close();
    thumbs.clear();
    hover.classList.remove('rp-has-thumb');
    if (scout) {
      scout.removeAttribute('src');
      scout.load();
      scout = null;
    }
  };
  async function fetchThumb(): Promise<void> {
    if (scoutBusy || wanted === null || !scout) return;
    const key = wanted;
    wanted = null;
    scoutBusy = true;
    try {
      if (scout.readyState < 1) await new Promise((resolve) => scout!.addEventListener('loadedmetadata', resolve, { once: true }));
      scout.currentTime = key / 2;
      await new Promise((resolve) => scout!.addEventListener('seeked', resolve, { once: true }));
      const height = Math.max(2, Math.round((THUMB_WIDTH * scout.videoHeight) / Math.max(1, scout.videoWidth)));
      const bitmap = await createImageBitmap(scout, { resizeWidth: THUMB_WIDTH, resizeHeight: height, resizeQuality: 'medium' });
      if (thumbs.size > 240) {
        const [oldest] = thumbs.keys();
        thumbs.get(oldest)?.close();
        thumbs.delete(oldest);
      }
      thumbs.set(key, bitmap);
      if (wanted === null || wanted === key) paint(bitmap);
    } catch {
      /* no thumbnail for this file */
    } finally {
      scoutBusy = false;
      if (wanted !== null) void fetchThumb();
    }
  }
  function showThumb(seconds: number): void {
    if (!video.currentSrc || typeof createImageBitmap === 'undefined') return;
    const key = Math.round(seconds * 2);
    const cached = thumbs.get(key);
    if (cached) {
      paint(cached);
      return;
    }
    if (!scout) {
      scout = document.createElement('video');
      scout.muted = true;
      scout.preload = 'auto';
      scout.playsInline = true;
      scout.src = video.currentSrc;
    }
    wanted = key;
    void fetchThumb();
  }
  timeline.addEventListener('pointerleave', () => { wanted = null; });

  // Keyboard: space plays, arrows step a frame (shift: a second), I and O set
  // the markers, Home and End jump to them. On a marker, arrows move it.
  root.addEventListener('keydown', (event) => {
    const target = event.target as HTMLElement;
    if (target.tagName === 'BUTTON' && (event.key === ' ' || event.key === 'Enter')) return;
    const amount = event.shiftKey ? 1 : frameTime();
    const which = target === markers.start ? 'start' : target === markers.end ? 'end' : null;
    let handled = true;
    if (event.key === ' ' || event.key === 'k') toggle();
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      const direction = event.key === 'ArrowLeft' ? -1 : 1;
      if (which) {
        mark(which, (which === 'start' ? start : end) + direction * amount);
        seek(which === 'start' ? start : end);
      } else step(direction, amount);
    } else if (enabled && event.key.toLowerCase() === 'i') mark('start', video.currentTime);
    else if (enabled && event.key.toLowerCase() === 'o') mark('end', video.currentTime);
    else if (event.key === 'Home') seek(enabled ? start : 0);
    else if (event.key === 'End') seek(enabled ? end : duration());
    else handled = false;
    if (handled) event.preventDefault();
  });

  video.addEventListener('click', () => toggle());
  for (const name of ['play', 'pause', 'volumechange'] as const) video.addEventListener(name, () => { refreshButtons(); schedule(); });
  for (const name of ['seeked', 'timeupdate'] as const) video.addEventListener(name, () => { if (!frame) drawTime(); });
  video.addEventListener('progress', drawBuffered);
  video.addEventListener('loadedmetadata', () => player.refresh());
  video.addEventListener('emptied', () => { clearThumbs(); player.refresh(); });

  const player: RangePlayer = {
    element: root,
    onRange: null,
    setRangeEnabled(next) {
      enabled = next;
      refreshButtons();
      drawRange();
    },
    setRange(nextStart, nextEnd) {
      setRange(nextStart, nextEnd);
    },
    getRange: () => ({ start, end }),
    refresh() {
      ({ start, end } = clampRange(start, end, duration(), frameTime()));
      refreshButtons();
      drawRange();
      drawBuffered();
      drawTime();
    },
  };
  player.refresh();
  return player;
}
