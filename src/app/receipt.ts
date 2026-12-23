import { formatBytes } from '../asr/audio.ts';
import { setBadge } from './model-picker.ts';
import { showToast } from './ui.ts';
import { runtime } from '../main.ts';
import { els } from './dom.ts';
import type { InstallPromptEvent } from '../main.ts';

export function registerServiceWorker(): void {
  if (import.meta.env.DEV) return;
  if (typeof window === 'undefined' || !window.isSecureContext) return;
  if (!('serviceWorker' in navigator)) return;

  const script = new URL('coi-serviceworker.js', document.baseURI);
  const build = document.querySelector<HTMLScriptElement>('script[type="module"][src]')
    ?.src.match(/-([A-Za-z0-9_-]{8,})\.js$/)?.[1];
  if (build) script.searchParams.set('v', build);
  const scope = new URL('./', document.baseURI).href;

  navigator.serviceWorker.addEventListener('message', handleServiceWorkerMessage);
  navigator.serviceWorker.addEventListener('controllerchange', updateOfflineBadge);

  // Static hosts cannot send COOP/COEP directly; the worker adds them from the
  // next navigation. Without them the first visit has no SharedArrayBuffer, so
  // FFmpeg, ONNX Runtime and the AVIF encoder run on one thread (a 1 MP AVIF:
  // about 7.8 s against 3 s). The first visit therefore reloads once when the
  // worker is ready, but only before the person has done anything on the page
  // and while the tab is visible; otherwise the badge says to reload.
  let interacted = false;
  const markInteraction = (): void => {
    interacted = true;
  };
  const interactionEvents = ['pointerdown', 'keydown', 'dragenter', 'drop', 'wheel', 'touchstart'] as const;
  for (const name of interactionEvents) window.addEventListener(name, markInteraction, { capture: true, passive: true, once: true });
  const firstVisit = !navigator.serviceWorker.controller;

  navigator.serviceWorker
    .register(script, { scope })
    .then(() => navigator.serviceWorker.ready)
    .then(() => {
      updateOfflineBadge();
      if (window.crossOriginIsolated) return;
      let tried = false;
      try {
        tried = sessionStorage.getItem('localscribe.isolationReload') === '1';
      } catch {
        tried = true;
      }
      if (firstVisit && !tried && !interacted && document.visibilityState === 'visible') {
        try {
          sessionStorage.setItem('localscribe.isolationReload', '1');
        } catch {
          // No session storage: never reload, so a reload loop cannot happen.
          return;
        }
        location.reload();
        return;
      }
      els.offlineBadge.title = 'Reload once to enable multithreaded processing.';
    })
    .catch(() => undefined)
    .finally(() => {
      for (const name of interactionEvents) window.removeEventListener(name, markInteraction, { capture: true });
    });
}

export function updateOfflineBadge(): void {
  const controlled = Boolean(navigator.serviceWorker?.controller);
  setBadge(
    els.offlineBadge,
    controlled ? 'Offline ready' : 'Offline after first visit',
    controlled ? 'good' : 'muted',
  );
}

export function handleServiceWorkerMessage(event: MessageEvent): void {
  const data = event.data as
    | {
        type?: string;
        host?: string;
        method?: string;
        bytes?: number | null;
        status?: number;
      }
    | null;

  if (!data) return;

  if (data.type === 'localscribe:receipt-ready') {
    els.receiptStatus.textContent =
      'Receipt connected. Requests are counted while a transcription runs.';
    return;
  }

  if (data.type !== 'localscribe:request') return;
  if (!runtime.receiptRunning) return;

  const host = data.host || 'unknown';
  const bucket = runtime.receiptBuckets.get(host) ?? {
    count: 0,
    bytes: 0,
    methods: new Set<string>(),
    failed: 0,
    ranged: 0,
  };
  bucket.count += 1;
  bucket.methods.add((data.method || 'GET').toUpperCase());

  const status = typeof data.status === 'number' ? data.status : 0;
  if (status === 206) {
    // Transformers.js probes metadata with one-byte range requests. They are
    // successful, but summing their Content-Length as "received" is misleading.
    bucket.ranged += 1;
  } else if (status >= 200 && status < 300) {
    bucket.bytes +=
      typeof data.bytes === 'number' && data.bytes > 0 ? data.bytes : 0;
  } else {
    bucket.failed += 1;
  }

  runtime.receiptBuckets.set(host, bucket);
}

export function beginReceiptRun(): void {
  runtime.receiptBuckets = new Map();
  runtime.receiptStartedAt = performance.now();
  runtime.receiptRunning = true;
  els.receiptResult.classList.add('hidden');
  els.receiptStatus.textContent = 'Recording request destinations for this run…';
}

export function endReceiptRun(): void {
  if (!runtime.receiptRunning) return;
  runtime.receiptRunning = false;
  renderReceipt();
  if (runtime.receiptArmed) {
    runtime.receiptArmed = false;
    els.receiptStatus.textContent = 'Audit complete. Nothing was uploaded.';
  }
}

export function renderReceipt(): void {
  const entries = [...runtime.receiptBuckets.entries()].sort(
    (a, b) => b[1].count - a[1].count,
  );
  const seconds = runtime.receiptStartedAt
    ? (performance.now() - runtime.receiptStartedAt) / 1000
    : 0;
  const totalRequests = entries.reduce((sum, [, bucket]) => sum + bucket.count, 0);
  const totalBytes = entries.reduce((sum, [, bucket]) => sum + bucket.bytes, 0);
  const totalFailed = entries.reduce((sum, [, bucket]) => sum + bucket.failed, 0);
  const totalRanged = entries.reduce((sum, [, bucket]) => sum + bucket.ranged, 0);
  const uploads = entries.reduce(
    (sum, [, bucket]) =>
      sum + [...bucket.methods].filter((method) => method !== 'GET').length,
    0,
  );

  els.receiptResult.classList.remove('hidden');

  if (!entries.length) {
    els.receiptResult.textContent =
      'No requests were recorded. The service worker is production-only; the built site records requests after one reload.';
    els.receiptStatus.textContent =
      'No receipt data in this development session.';
    return;
  }

  const rows = entries
    .map(([host, bucket]) => {
      const bytes = bucket.bytes > 0 ? ` · ${formatBytes(bucket.bytes)}` : '';
      const failed = bucket.failed > 0 ? ` · ${bucket.failed} failed` : '';
      const ranged = bucket.ranged > 0 ? ` · ${bucket.ranged} range` : '';
      const methods = [...bucket.methods].join('/');
      const isModelHost = /huggingface\.co|hf\.co|cdn-lfs/i.test(host);
      return `${isModelHost ? 'model' : 'site '}  ${host.padEnd(28)} ${String(
        bucket.count,
      ).padStart(3)} req${bytes}${ranged}${failed} · ${methods}`;
    })
    .join('\n');

  const received = totalBytes > 0 ? ` · ${formatBytes(totalBytes)} received` : '';

  els.receiptResult.textContent =
    `Last run · ${seconds.toFixed(1)} s · ${totalRequests} requests${received}` +
    `${totalRanged > 0 ? ` · ${totalRanged} range probes` : ''}` +
    `${totalFailed > 0 ? ` · ${totalFailed} failed` : ''}\n` +
    `${rows}\n` +
    `Uploads: ${uploads === 0 ? '0 request bodies sent' : `${uploads} non-GET requests`}`;

  els.receiptStatus.textContent =
    `Recorded ${totalRequests} request${totalRequests === 1 ? '' : 's'} during the last run` +
    (totalFailed > 0
      ? `, ${totalFailed} of which failed (likely cached or offline).`
      : totalRanged > 0 && totalBytes === 0
        ? ': metadata range probes only; model weights came from local cache.'
        : '.') +
    ' Audio and text are never part of this report.';
}

export function resetReceipt(): void {
  runtime.receiptBuckets = new Map();
  runtime.receiptArmed = false;
  runtime.receiptStartedAt = 0;
  els.receiptResult.classList.add('hidden');
  els.receiptStatus.textContent =
    'No audit yet. The service worker records destinations, methods, and response sizes, never audio or text.';
}

export async function sendReceiptPing(): Promise<void> {
  if (import.meta.env.DEV) return;
  if (!('serviceWorker' in navigator)) return;
  try {
    const registration = await navigator.serviceWorker.ready;
    registration.active?.postMessage({ type: 'localscribe:receipt-ping' });
  } catch {
    // The receipt is an enhancement; no worker means no receipt.
  }
}

export function setupInstallPrompt(): void {
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    runtime.installPrompt = event as InstallPromptEvent;
    els.installApp.classList.remove('hidden');
  });

  window.addEventListener('appinstalled', () => {
    runtime.installPrompt = null;
    els.installApp.classList.add('hidden');
    showToast('LocalScribe installed.');
  });
}

export async function installApp(): Promise<void> {
  if (!runtime.installPrompt) {
    showToast('Use the browser menu → Install app.');
    return;
  }

  try {
    await runtime.installPrompt.prompt();
    const choice = await runtime.installPrompt.userChoice.catch(() => null);
    runtime.installPrompt = null;
    els.installApp.classList.add('hidden');

    if (choice?.outcome === 'accepted') showToast('Installing LocalScribe…');
  } catch {
    runtime.installPrompt = null;
    els.installApp.classList.add('hidden');
    showToast('Use the browser menu → Install app.');
  }
}
