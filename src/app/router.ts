import type { AppView } from './app-pages.ts';
import { pageFor, pagePath, previewFile, relatedPages, pageSchema } from './app-pages.ts';
import { errorMessage as describeError } from './errors.ts';
import { getVisionTask } from '../vision/vision.ts';
import { isHistoryEnabled } from './history.ts';
import { formatBytes } from '../asr/audio.ts';
import { loadAudioEditor, loadConverterStudio, loadDocumentStudio, loadQuickTools, loadRecordStudio, loadVideoEditor, showToast } from './ui.ts';
import { byId } from './dom.ts';
import { renderReverbLanguages, renderTtsFormats, renderTtsModel, renderVoiceGallery } from '../tts/tts-controller.ts';
import { renderVisionTask, selectVisionTool } from '../vision/vision-controller.ts';
import { refreshHistory } from '../asr/queue-controller.ts';
import { currentModel, currentVariant, refreshCacheStatus, refreshStorageStatus, renderModelCards, scrollToSelectedModel, showModelPanel } from './model-picker.ts';
import { updateOfflineBadge } from './receipt.ts';
import { SIDEBAR_COLLAPSED_KEY, VIEW_META, appRoot, jobTray, runtime, sidebarActivities, siteRoot, state } from '../main.ts';
import { els } from './dom.ts';
import type { BusyState, SidebarActivity } from '../main.ts';

export function viewFromHash(): AppView | null {
  const raw = location.hash.replace(/^#\/?/, '').split('?')[0];
  // The queue now lives inside Audio to text; keep old links working.
  if (raw === 'queue') return 'transcribe';
  // The video editor has its own path route; keep the old hash alias working.
  if (raw === 'video' || raw === 'video-editor') return 'video';
  const views: AppView[] = [
    'home',
    'transcribe',
    'tts',
    'vision',
    'tools',
    'documents',
    'converter',
    'record',
    'audio',
    'video',
    'models',
    'history',
    'settings',
  ];
  return views.includes(raw as AppView) ? (raw as AppView) : null;
}

export function legacyTool(): string | undefined {
  return new URLSearchParams(location.hash.split('?')[1]).get('tool') ?? undefined;
}

export function setPage(view: AppView, tool?: string, keepSpeechLink = false): void {
  if (view !== runtime.currentView) return;
  const entry = pageFor(view, tool);
  const path = pagePath(entry, appRoot, location.search, keepSpeechLink);
  if (path !== location.pathname + location.search + location.hash) {
    history.replaceState(history.state, '', path);
  }
  jobTray.setTitle(entry.title);
  const url = siteRoot + (entry.slug ? entry.slug + '/' : '');
  document.getElementById('app-heading')!.textContent = entry.title;
  document.getElementById('app-summary')!.textContent = entry.description;
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="description"], meta[property="og:description"], meta[name="twitter:description"]')) {
    meta.content = entry.description;
  }
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[property="og:title"], meta[name="twitter:title"]')) {
    meta.content = entry.title;
  }
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[property="og:image"], meta[name="twitter:image"]')) {
    meta.content = siteRoot + previewFile(entry);
  }
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[property="og:image:alt"], meta[name="twitter:image:alt"]')) {
    meta.content = entry.title;
  }
  document.getElementById('footer-title')!.textContent = entry.title.split(' | ')[0];
  document.getElementById('footer-links-title')!.textContent = entry.slug ? 'Related tools' : 'Tools';
  document.querySelector('.footer-tools')!.replaceChildren(...relatedPages(entry).map(item => {
    const link = document.createElement('a');
    link.textContent = item.title.split(' | ')[0].replace(' in your browser', '');
    link.href = pagePath(item, appRoot, location.search);
    link.dataset.viewLink = item.view;
    if (item.tool) link.dataset.routeTool = item.tool;
    return link;
  }));
  const canonical = document.querySelector<HTMLLinkElement>('link[rel="canonical"]');
  if (canonical) canonical.href = url;
  const social = document.querySelector<HTMLMetaElement>('meta[property="og:url"]');
  if (social) social.content = url;
  const robots = document.querySelector<HTMLMetaElement>('meta[name="robots"]');
  if (robots) robots.content = entry.private ? 'noindex,follow' : 'index,follow,max-image-preview:large';
  const schema = document.querySelector('script[type="application/ld+json"]');
  if (schema) schema.textContent = JSON.stringify(pageSchema(entry, siteRoot));
}

export function focusQueue(): void {
  els.queueSection.open = true;
  els.queueSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

export function closeSidebar(): void {
  els.sidebar.classList.remove('open');
  els.sidebarOverlay.classList.add('hidden');
  els.menuToggle.setAttribute('aria-expanded', 'false');
  document.body.classList.remove('sidebar-open');
}

export function toggleSidebar(): void {
  const open = !els.sidebar.classList.contains('open');
  els.sidebar.classList.toggle('open', open);
  els.sidebarOverlay.classList.toggle('hidden', !open);
  els.menuToggle.setAttribute('aria-expanded', String(open));
  document.body.classList.toggle('sidebar-open', open);
}

export function setSidebarCollapsed(collapsed: boolean): void {
  document.body.classList.toggle('sidebar-collapsed', collapsed);
  els.sidebarCollapse.setAttribute('aria-expanded', String(!collapsed));
  els.sidebarCollapse.setAttribute('aria-label', collapsed ? 'Expand sidebar' : 'Collapse sidebar');
  els.sidebarCollapse.setAttribute('title', collapsed ? 'Expand sidebar' : 'Collapse sidebar');
  try {
    localStorage.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? '1' : '0');
  } catch {
    // Storage is optional.
  }
}

export function paintSidebarActivity(view: AppView): void {
  const link = els.sidebar.querySelector<HTMLElement>(`[data-view-link="${view}"]`);
  if (!link) return;
  const activity = sidebarActivities.get(view);
  const visible = Boolean(activity) && (runtime.currentView !== view || activity?.tone === 'busy');
  let dot = link.querySelector<HTMLElement>('.sidebar-activity');
  const base = link.querySelector('span')?.textContent?.trim() || link.title || view;
  if (!visible || !activity) {
    dot?.remove();
    link.classList.remove('has-activity');
    link.removeAttribute('data-activity-tone');
    link.title = base;
    link.removeAttribute('aria-label');
    return;
  }
  if (!dot) {
    dot = document.createElement('span');
    dot.className = 'sidebar-activity';
    dot.setAttribute('role', 'img');
    link.append(dot);
  }
  dot.dataset.tone = activity.tone;
  dot.title = activity.label;
  dot.setAttribute('aria-label', activity.label);
  link.classList.add('has-activity');
  link.dataset.activityTone = activity.tone;
  link.title = `${base}: ${activity.label}`;
  link.setAttribute('aria-label', `${base}, ${activity.label}`);
}

export function setSidebarActivity(view: AppView, activity: SidebarActivity | null): void {
  const previous = sidebarActivities.get(view);
  if (!activity) {
    if (!previous) return;
    sidebarActivities.delete(view);
  } else {
    if (previous?.tone === activity.tone && previous.label === activity.label) return;
    sidebarActivities.set(view, activity);
  }
  paintSidebarActivity(view);
}

export function paintAllSidebarActivities(): void {
  for (const view of sidebarActivities.keys()) paintSidebarActivity(view);
}

export function refreshSidebarActivities(): void {
  if (state.busy !== 'idle') {
    const labels: Record<BusyState, string> = {
      idle: '',
      decoding: 'Decoding audio',
      loading: 'Loading a speech model',
      transcribing: 'Transcribing audio',
      recording: 'Recording from the microphone',
      clearing: 'Clearing speech models',
      benchmarking: 'Benchmarking a speech model',
    };
    setSidebarActivity('transcribe', { tone: 'busy', label: labels[state.busy] });
  } else if (els.transcript.value.trim()) {
    setSidebarActivity('transcribe', { tone: 'ready', label: 'Transcript open' });
  } else if (state.audio) {
    setSidebarActivity('transcribe', { tone: 'ready', label: 'Audio open' });
  } else {
    setSidebarActivity('transcribe', null);
  }

  if (runtime.ttsBusy || runtime.reverbBusy || runtime.previewBusy) {
    setSidebarActivity('tts', { tone: 'busy', label: 'Generating speech' });
  } else {
    setSidebarActivity('tts', runtime.ttsObjectUrl ? { tone: 'ready', label: 'Speech ready' } : null);
  }

  if (runtime.visionBusy) {
    setSidebarActivity('vision', { tone: 'busy', label: 'Processing an image' });
  } else {
    setSidebarActivity(
      'vision',
      runtime.visionSource || runtime.visionResultUrl ? { tone: 'ready', label: 'Image open' } : null,
    );
  }

  setSidebarActivity('audio', runtime.audioEditor?.activity() ?? null);
  setSidebarActivity('video', runtime.videoEditor?.activity() ?? null);
  setSidebarActivity('record', runtime.recordStudio?.activity() ?? null);
  setSidebarActivity('documents', runtime.documentStudio?.activity() ?? null);
  setSidebarActivity('converter', runtime.converterStudio?.activity() ?? null);
}

export function activeTool(view: AppView) {
  if (view === 'tools') return runtime.quickTools?.current();
  if (view === 'audio' && runtime.audioEditor) return els.viewAudio.querySelector<HTMLElement>('[data-studio-tab][aria-selected="true"]')?.dataset.studioTab;
  if (view === 'documents' && runtime.documentStudio) return els.viewDocuments.querySelector<HTMLElement>('[data-doc-tab][aria-selected="true"]')?.dataset.docTab;
  if (view === 'vision') return runtime.visionTaskId;
}

export function navigate(
  view: AppView,
  options: { scroll?: boolean; keepSpeechLink?: boolean; tool?: string } = {},
): void {
  // Read before changing the view so navigation at the top avoids forcing layout.
  const shouldScroll = options.scroll !== false && window.scrollY !== 0;
  runtime.currentView = view;
  document.body.dataset.view = view;
  const selectedTool = view === 'vision' && runtime.visionTaskId === 'background-removal' ? undefined : activeTool(view);
  const tool = options.tool ?? selectedTool;
  setPage(view, tool, options.keepSpeechLink);

  const modelOperation = byId<HTMLDivElement>('model-operation');
  if (view === 'models') {
    if (els.progressPanel.parentElement !== modelOperation) modelOperation.append(els.progressPanel, els.errorBanner);
  } else if (els.progressPanel.parentElement === modelOperation) {
    byId<HTMLDivElement>('transcribe-progress-slot').after(els.progressPanel);
    byId<HTMLDivElement>('transcribe-error-slot').after(els.errorBanner);
  }

  els.viewHome.classList.toggle('hidden', view !== 'home');
  els.viewTranscribe.classList.toggle(
    'hidden',
    view !== 'transcribe' && view !== 'models',
  );
  els.viewTts.classList.toggle('hidden', view !== 'tts');
  els.viewVision.classList.toggle('hidden', view !== 'vision');
  els.viewTools.classList.toggle('hidden', view !== 'tools');
  els.viewDocuments.classList.toggle('hidden', view !== 'documents');
  els.viewConverter.classList.toggle('hidden', view !== 'converter');
  els.viewRecord.classList.toggle('hidden', view !== 'record');
  if (view === 'converter') {
    void loadConverterStudio().catch((error) => showToast(describeError(error)));
  }
  if (view === 'tools') {
    void loadQuickTools().then(studio => {
      if (runtime.currentView === 'tools') studio.show(tool);
    }).catch(error => showToast(describeError(error)));
  } else runtime.quickTools?.pause();
  if (view === 'documents') {
    void loadDocumentStudio().then(studio => {
      if (runtime.currentView === 'documents' && tool) studio.selectTab(tool);
    }).catch((error) => showToast(describeError(error)));
  }
  if (view === 'record') {
    void loadRecordStudio().then((studio) => {
      if (runtime.currentView === 'record') studio.show();
    }).catch((error) => showToast(describeError(error)));
  } else runtime.recordStudio?.pause();
  els.viewAudio.classList.toggle('hidden', view !== 'audio');
  els.viewVideo.classList.toggle('hidden', view !== 'video');
  if (view !== 'models') els.modelChart.querySelector('audio')?.pause();
  if (view !== 'audio') runtime.audioEditor?.pause();
  if (view !== 'video') runtime.videoEditor?.pause();
  if (view === 'video') {
    void loadVideoEditor().then((editor) => {
      if (runtime.currentView === 'video') editor.refresh();
    }).catch((error) => showToast(describeError(error)));
  }
  if (view === 'audio') {
    void loadAudioEditor().then((editor) => {
      if (runtime.currentView !== 'audio') return;
      if (tool) editor.selectTool(tool);
      editor.updateControls();
    }).catch((error) => showToast(describeError(error)));
  }
  els.viewHistory.classList.toggle('hidden', view !== 'history');
  els.viewSettings.classList.toggle('hidden', view !== 'settings');

  els.pageHeader.classList.toggle('hidden', view === 'home');
  const meta = VIEW_META[view];
  els.pageTitle.textContent = meta.title;
  if (view === 'transcribe') {
    document.getElementById('session-preferences')!.append(els.languageField, els.cleanModeField, els.batchDecodingField);
  } else if (view === 'models') {
    els.variantField.after(els.languageField);
    document.querySelector('#model-inspector .model-settings')!.after(els.cleanModeField, els.batchDecodingField);
  }

  for (const link of document.querySelectorAll<HTMLElement>(
    '#sidebar [data-view-link]',
  )) {
    if (link instanceof HTMLAnchorElement) {
      link.href = pagePath(pageFor(link.dataset.viewLink as AppView), appRoot, location.search);
    }
    if (link.dataset.viewLink === view) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  paintAllSidebarActivities();

  closeSidebar();

  if (view === 'tts') {
    renderTtsModel();
    renderTtsFormats();
    renderReverbLanguages();
    renderVoiceGallery();
  }
  if (view === 'vision') {
    renderVisionTask();
    if (tool) selectVisionTool(getVisionTask(tool).id);
    runtime.visionPicker?.resetFilters();
  }
  if (view === 'history') void refreshHistory();
  if (view === 'models') {
    showModelPanel('models');
    renderModelCards();
    void refreshCacheStatus();
    scrollToSelectedModel();
  }
  if (view === 'settings') {
    els.settingsHistory.checked = isHistoryEnabled();
    els.settingsHistory.disabled = els.historyEnabled.disabled;
    document.getElementById('settings-model')!.textContent = currentModel().name;
    document.getElementById('settings-variant')!.textContent = currentVariant().id === 'default'
      ? formatBytes(currentVariant().approxBytes) : currentVariant().id;
    void refreshStorageStatus();
    void refreshCacheStatus();
    updateOfflineBadge();
  }
  refreshSidebarActivities();
  if (shouldScroll) {
    window.scrollTo({ top: 0, behavior: 'auto' });
  }
}
