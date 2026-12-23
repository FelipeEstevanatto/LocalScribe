/**
 * Job tray: long tasks (separation, exports, transcription) keep running when
 * you switch tools. The tray lists them with progress, the sidebar marks the
 * tool that owns each one, the tab title shows overall progress, and a
 * browser notification fires when a job ends while you are elsewhere.
 */

export type TrackJob = (label: string) => JobHandle;

export interface JobHandle {
  onCancel: (action: (() => void) | null, label?: 'Cancel' | 'Stop') => void;
  context: (filename: string, settings?: string) => void;
  update: (fraction: number | null, detail?: string) => void;
  finish: (message: string, ok?: boolean) => void;
}

interface Job {
  id: number;
  label: string;
  view: string;
  fraction: number | null;
  detail: string;
  started: number;
  done: boolean;
  ok: boolean;
  element: HTMLElement;
  detailLine: HTMLElement;
  track: HTMLElement;
  open: HTMLButtonElement;
  cancel: HTMLButtonElement;
}

/** Jobs shorter than this never appear, so quick actions stay quiet. */
const SHOW_AFTER_MS = 1200;
const LINGER_MS = 8000;
const RUNNING_KEY = 'localscribe.jobs.running';

const NOTICE_KEY = 'localscribe:mute-job-notifications';
let muted = false;
try { muted = localStorage.getItem(NOTICE_KEY) === '1'; } catch { /* Session only. */ }

export function setupJobTray(options: { navigate: (view: string) => void; currentView: () => string; viewTitle: (view: string) => string }) {
  const jobs: Job[] = [];
  let nextId = 0;
  let baseTitle = document.title;

  const tray = document.createElement('section');
  tray.className = 'job-tray hidden';
  tray.setAttribute('aria-label', 'Background jobs');
  tray.setAttribute('aria-live', 'polite');
  const head = document.createElement('div');
  head.className = 'job-tray-head';
  const title = document.createElement('p');
  title.textContent = 'Running';
  const notify = document.createElement('button');
  notify.type = 'button';
  notify.className = 'job-notify';
  notify.textContent = 'Notify me when done';
  const preference = document.querySelector<HTMLInputElement>('#settings-notify');
  function syncPreference() {
    if (!preference) return;
    const supported = 'Notification' in window;
    const blocked = supported && Notification.permission === 'denied';
    preference.checked = supported && !muted && Notification.permission === 'granted';
    preference.disabled = !supported || blocked;
    document.getElementById('settings-notice')!.textContent = !supported ? 'Unavailable'
      : blocked ? 'Blocked by browser' : 'Notify me when done';
  }
  async function setNotifications(enabled: boolean) {
    if (enabled && Notification.permission === 'default') {
      if (preference) preference.disabled = true;
      await Notification.requestPermission().catch(() => 'denied');
    }
    muted = !enabled;
    try { localStorage.setItem(NOTICE_KEY, muted ? '1' : '0'); } catch { /* Session only. */ }
    syncPreference();
    render();
  }
  notify.addEventListener('click', () => void setNotifications(true));
  preference?.addEventListener('change', () => void setNotifications(preference.checked));
  window.addEventListener('focus', syncPreference);
  syncPreference();
  head.append(title, notify);
  const list = document.createElement('div');
  list.className = 'job-list';
  tray.append(head, list);
  document.body.append(tray);

  // Reloading or closing the tab ends every local job: there is no server to
  // finish it. Ask first whenever any tool still has a job running, not only
  // transcription.
  window.addEventListener('beforeunload', (event) => {
    if (!jobs.some((job) => !job.done)) return;
    event.preventDefault();
    event.returnValue = true;
  });

  function visible(job: Job): boolean {
    return job.done || performance.now() - job.started >= SHOW_AFTER_MS;
  }

  function render(): void {
    const shown = jobs.filter(visible);
    tray.classList.toggle('hidden', !shown.length);
    const running = shown.filter((job) => !job.done);
    title.textContent = running.length ? `Running · ${running.length}` : 'Finished';
    notify.classList.toggle('hidden', muted || !('Notification' in window) || Notification.permission !== 'default' || !running.length);
    if (list.children.length !== shown.length || shown.some((job, i) => list.children[i] !== job.element)) {
      list.replaceChildren(...shown.map((job) => job.element));
    }
    for (const job of shown) paint(job);

    // Mark sidebar links whose tool has a running job.
    const busy = new Set(jobs.filter((job) => !job.done).map((job) => job.view));
    for (const link of document.querySelectorAll<HTMLElement>('#sidebar [data-view-link]')) {
      link.classList.toggle('has-job', busy.has(link.dataset.viewLink ?? ''));
    }
    const progress = running.map((job) => job.fraction).filter((value): value is number => value !== null);
    document.title = running.length
      ? `(${progress.length ? Math.round((progress.reduce((a, b) => a + b, 0) / progress.length) * 100) + '%' : '…'}) ${baseTitle}`
      : baseTitle;
  }

  // Remember which jobs are running (labels and tools only), so a reload can
  // say what it interrupted instead of dropping it silently.
  function rememberRunning(): void {
    try {
      const running = jobs.filter((job) => !job.done).map((job) => ({ label: job.label, view: job.view }));
      if (running.length) sessionStorage.setItem(RUNNING_KEY, JSON.stringify(running));
      else sessionStorage.removeItem(RUNNING_KEY);
    } catch { /* Storage can be unavailable; this is only a courtesy. */ }
  }

  function paint(job: Job): void {
    const { detailLine: detail, track, open } = job;
    const percent = job.fraction === null ? '' : Math.round(job.fraction * 100) + '%';
    detail.textContent = job.done ? job.detail : job.cancel.disabled ? 'Stopping…' : [percent, job.detail].filter(Boolean).join(' · ');
    detail.title = detail.textContent;
    const bar = track.firstElementChild as HTMLElement;
    bar.style.width = `${job.done ? 100 : Math.round((job.fraction ?? 0) * 100)}%`;
    bar.classList.toggle('progress-indeterminate', !job.done && job.fraction === null);
    job.element.classList.toggle('job-failed', job.done && !job.ok);
    job.element.classList.toggle('job-done', job.done && job.ok);
    open.classList.toggle('hidden', options.currentView() === job.view);
  }

  // Show jobs that just crossed the delay.
  setInterval(() => {
    if (jobs.some((job) => !job.done)) render();
  }, 500);
  window.addEventListener('hashchange', () => render());

  function start(label: string, view: string): JobHandle {
    const element = document.createElement('div');
    element.className = 'job';
    const name = document.createElement('p');
    name.className = 'job-label';
    name.textContent = name.title = label;
    const filename = document.createElement('bdi');
    filename.className = 'job-file';
    const settings = document.createElement('span');
    settings.className = 'job-settings';
    const detail = document.createElement('p');
    detail.className = 'job-detail';
    const track = document.createElement('div');
    track.className = 'progress-track';
    const bar = document.createElement('div');
    bar.className = 'progress-bar';
    track.append(bar);
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'job-open';
    open.textContent = `Open ${options.viewTitle(view)}`;
    open.addEventListener('click', () => options.navigate(view));
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'job-cancel';
    cancel.hidden = true;
    element.append(name, filename, settings, detail, cancel, track, open);
    const job: Job = { id: ++nextId, label, view, fraction: null, detail: '', started: performance.now(), done: false, ok: true, element, detailLine: detail, track, open, cancel };
    jobs.push(job);
    rememberRunning();
    render();
    return {
      onCancel(action, text = 'Cancel') {
        if (job.done || cancel.disabled) return;
        if (!action) {
          cancel.onclick = null;
          cancel.hidden = true;
          return;
        }
        cancel.hidden = false;
        cancel.textContent = text;
        cancel.setAttribute('aria-label', text + ' ' + label);
        cancel.onclick = () => {
          if (job.done || cancel.disabled) return;
          cancel.disabled = true;
          paint(job);
          action();
        };
      },
      context(file, config = '') {
        if (job.done) return;
        filename.textContent = filename.title = file;
        settings.textContent = settings.title = config;
      },
      update(fraction, text) {
        if (job.done) return;
        job.fraction = fraction === null ? null : Math.max(0, Math.min(1, fraction));
        if (text) job.detail = text;
        if (visible(job)) paint(job);
      },
      finish(message, ok = true) {
        if (job.done) return;
        const wasVisible = visible(job);
        job.done = true;
        cancel.hidden = true;
        cancel.onclick = null;
        rememberRunning();
        job.ok = ok;
        job.detail = message;
        if (!wasVisible) {
          jobs.splice(jobs.indexOf(job), 1);
          render();
          return;
        }
        render();
        const away = document.hidden || options.currentView() !== job.view;
        if (away && !muted && 'Notification' in window && Notification.permission === 'granted') {
          const notification = new Notification(ok ? `${label} · done` : `${label} · stopped`, { body: message, tag: `job-${job.id}` });
          notification.onclick = () => {
            window.focus();
            options.navigate(job.view);
            notification.close();
          };
        }
        setTimeout(() => {
          const index = jobs.indexOf(job);
          if (index >= 0) jobs.splice(index, 1);
          render();
        }, LINGER_MS);
      },
    };
  }

  try {
    const interrupted = JSON.parse(sessionStorage.getItem(RUNNING_KEY) ?? '[]') as Array<{ label: string; view: string }>;
    sessionStorage.removeItem(RUNNING_KEY);
    for (const entry of interrupted.slice(0, 5)) {
      if (typeof entry?.label !== 'string' || typeof entry.view !== 'string') continue;
      const handle = start(entry.label, entry.view);
      // Show it at once: an interrupted job is never "too short to show".
      const job = jobs[jobs.length - 1];
      job.started -= SHOW_AFTER_MS;
      handle.finish('Interrupted when the page reloaded. Start it again.', false);
    }
  } catch { /* Ignore unreadable state. */ }

  return {
    start,
    running: (view: string) => jobs.some(job => !job.done && job.view === view),
    setTitle(title: string) {
      baseTitle = title;
      if (jobs.length) render();
      else document.title = title;
    },
  };
}
