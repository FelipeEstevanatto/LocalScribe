import { els, VIEW_META, type BusyState } from './app/dom.ts';
export { els, VIEW_META } from './app/dom.ts';
export type { BusyState } from './app/dom.ts';

import { navigate, refreshSidebarActivities, setSidebarCollapsed } from './app/router.ts';
import { init } from './app/startup.ts';
import { feedInput, loadAudioEditor, loadConverterStudio, loadDocumentStudio, loadQuickTools, loadVideoEditor, showToast } from './app/ui.ts';
import { handleFile } from './asr/transcribe-controller.ts';
import { openTtsReference, registerTtsPlugin } from './tts/tts-controller.ts';
import './style.css';
import './asr/speech.css';
import './asr/transcribe.css';
import { pageAtPath, type AppView } from './app/app-pages.ts';

import { type DecodedAudio } from './asr/audio.ts';
import { defaultSelection, type ModelId } from './asr/catalog.ts';
import { errorMessage as describeError } from './app/errors.ts';
import { AsrClient } from './asr/asr-client.ts';

import type { setupAudioStudio } from './audio/audio-studio.ts';
import type { setupVideoMerge } from './video/video-merge.ts';
import type { setupDocumentStudio } from './documents/document-studio.ts';
import type { setupConverterStudio } from './quick-tools/converter-studio.ts';
import type { setupRecordStudio } from './audio/recorder-studio.ts';

import type { setupQuickTools } from './quick-tools/quick-tools.ts';
import { TransferMeter } from './app/transfer.ts';
import type { SpeakerLine } from './asr/diarization.ts';
import { KalePlugin } from './tts/kale.ts';
import { PokkaPlugin } from './tts/pokka.ts';
import { PhononPlugin, SupertonicPlugin, type TtsPlugin } from './tts/tts-plugins.ts';

import { setupVisionPicker } from './vision/vision-picker.ts';
import { setupJobTray, type JobHandle } from './app/jobs.ts';
import { setupOpenMenu, setupShortcutSheet } from './app/app-ux.ts';

import { type WaveSource } from './audio/wave-source.ts';
import { type ExportSegment } from './app/exports.ts';
import { loadRecoveryQueue, type RecoveryQueueEntry } from './asr/transcription-recovery.ts';
import { type DeviceProfile } from './app/capabilities.ts';

import { MicrophoneRecorder } from './audio/recorder.ts';

import { type HistoryEntry, type HistoryItem } from './app/history.ts';
import { KokoroEngine, TinyVocaEngine, type TtsFormat, type PhonemizerMode, type KokoroMode } from './tts/tts.ts';
import type { RawImage } from '@huggingface/transformers';
import { WoofTtsEngine } from './tts/woof-tts.ts';
import { paddlePrecision } from './ocr/paddleocr-vl-storage.ts';
import { VISION_TASKS, type VisionDevice, type VisionPrecision, type SelectPoint, type VisionTaskId } from './vision/vision.ts';
import { REVERB_LANGUAGES, ReverbEngine, type ReverbVoice } from './tts/reverb.ts';
import { type OtherCachedModel, type CacheStatus, type WebGpuStatus } from './asr/model.ts';

export const fallbackProfile: DeviceProfile = {
  cores: null,
  memoryGB: null,
  mobile: false,
  webgpu: false,
};

export const runtime = {
  currentView: ('home') as AppView,
  initialView: ('home') as AppView,
  webgpuReady: (Promise.resolve({ supported: false })) as Promise<WebGpuStatus>,
  cacheRequestId: 0,
  cacheStatusSnapshotAt: 0,
  cacheStatusScan: (null) as Promise<void> | null,
  toastTimer: (null) as number | null,
  lastInferencePercent: -1,
  waveformFrame: 0,
  waveformAnimation: 0,
  waveformPeaks: (null) as Float32Array | null,
  waveformPeaksFor: (null) as AppState['audio'],
  sourceWaveController: (null) as AbortController | null,
  sourceWaveComplete: false,
  waveformPeaksBuckets: 0,
  waveformGradient: (null) as CanvasGradient | null,
  waveformGradientWidth: -1,
  ttsEngine: (null) as TinyVocaEngine | null,
  kokoroEngine: (null) as KokoroEngine | null,
  woofEngine: (null) as WoofTtsEngine | null,
  reverbEngine: (null) as ReverbEngine | null,
  reverbVoice: (null) as ReverbVoice | null,
  reverbClip: (null) as { samples: Float32Array; sampleRate: number; name: string } | null,
  reverbBusy: false,
  reverbBuildToken: 0,
  reverbLanguage: ('en') as (typeof REVERB_LANGUAGES)[number]['id'],
  ttsModelId: ('tiny-voca') as TtsModelId,
  ttsLanguage: '',
  ttsPhonemizerMode: ('fast') as PhonemizerMode,
  kokoroPreference: ('auto') as KokoroMode | 'auto',
  kokoroCpuDefault: ('wasm') as KokoroMode,
  ttsFormatId: ('mp3') as TtsFormat,
  ttsBusy: false,
  ttsWarmStarted: false,
  ttsCancelled: false,
  ttsAbort: (null) as AbortController | null,
  ttsObjectUrl: (null) as string | null,
  visionPicker: (undefined) as ReturnType<typeof setupVisionPicker> | undefined,
  visionTaskId: ('background-removal') as VisionTaskId,
  visionDevice: ('wasm') as VisionDevice,
  visionSource: (null) as RawImage | null,
  visionPoints: ([]) as SelectPoint[],
  visionSourceUrl: (null) as string | null,
  visionSourceFile: (null) as File | null,
  visionImageLoading: false,
  visionDeviceTouched: false,
  visionBusy: false,
  visionResultUrl: (null) as string | null,
  sampleFile: (null) as File | null,
  recording: false,
  previewBusy: false,
  queueRunning: false,
  queueJob: undefined as JobHandle | undefined,
  queuePauseRequested: false,
  recoveryStorageWarning: false,
  deviceProfile: (fallbackProfile) as DeviceProfile,
  installPrompt: (null) as InstallPromptEvent | null,
  receiptArmed: false,
  receiptRunning: false,
  receiptStartedAt: 0,
  receiptBuckets: new Map<string, ReceiptBucket>(),
  lastRunStats: (null) as RunStats | null,
  audioEditor: (null) as AudioStudio | null,
  audioEditorPromise: (null) as Promise<AudioStudio> | null,
  videoEditor: (null) as VideoEditor | null,
  videoEditorPromise: (null) as Promise<VideoEditor> | null,
  documentStudio: (null) as DocumentStudio | null,
  documentStudioPromise: (null) as Promise<DocumentStudio> | null,
  recordStudio: (null) as RecordStudio | null,
  recordStudioPromise: (null) as Promise<RecordStudio> | null,
  quickTools: (null) as ReturnType<typeof setupQuickTools> | null,
  quickToolsPromise: (null) as Promise<ReturnType<typeof setupQuickTools>> | null,
  converterStudio: (null) as ReturnType<typeof setupConverterStudio> | null,
  converterStudioPromise: (null) as Promise<ReturnType<typeof setupConverterStudio>> | null,
  historyItems: ([]) as HistoryItem[],
  micJob: (undefined) as JobHandle | undefined,
  deviceChosen: false,
  speakerLines: (null) as SpeakerLine[] | null,
  speakerNames: ([]) as string[],
  diarizing: false,
  speakerProbCache: (null) as {
  audio: DecodedAudio | WaveSource;
  webgpu: boolean;
  shaderF16: boolean;
  probs: Float32Array;
  frames: number;
} | null,
  lastHistoryEntry: (null) as HistoryEntry | null,
  historyEditTimer: 0,
  pendingHistoryEdit: (null) as HistoryEntry | null,
  loadingJob: (undefined) as JobHandle | undefined,
  transcribeJob: (null) as JobHandle | null,
  otherCachedModels: ([]) as OtherCachedModel[],
  speechCachedBytes: 0,
  reviewDecisions: ([]) as NonNullable<HistoryEntry['review']>,
};

export interface TranscriptSegment extends ExportSegment {
  partial: boolean;
}

export interface ExportMeta {
  duration: number;
  fileName: string | null;
  modelName: string;
  createdAt: Date;
}

export interface AppState {
  file: File | null;
  audio: DecodedAudio | WaveSource | null;
  sourcePeaks: Float32Array | null;
  engine: AsrClient | null;
  busy: BusyState;
  controller: AbortController | null;
  objectUrl: string | null;
  webgpu: WebGpuStatus;
  cacheAvailable: boolean;
  modelId: ModelId;
  variantId: string;
  language: string;
  segments: TranscriptSegment[];
  forceCpu: boolean;
  exportMeta: ExportMeta | null;
}

export const initialSelection = defaultSelection();
export const state: AppState = {
  file: null,
  audio: null,
  sourcePeaks: null,
  engine: null,
  busy: 'idle',
  controller: null,
  objectUrl: null,
  webgpu: { supported: false },
  cacheAvailable: true,
  modelId: initialSelection.modelId,
  variantId: initialSelection.variantId,
  language: '',
  segments: [],
  forceCpu: false,
  exportMeta: null,
};

export const MODEL_KEY = 'localscribe:model';
export const VARIANT_KEY = 'localscribe:precision-variant';
export const CLEAN_KEY = 'localscribe:clean';
export const LANGUAGE_KEY = 'localscribe:language';
export const LEGACY_PRESET_KEY = 'localscribe:preset';

export const modelCacheStates = new Map<string, CacheStatus>();
export const CACHE_STATUS_TTL_MS = 5000;

export type TtsModelId = 'tiny-voca' | 'kokoro' | 'woof' | 'reverb' | 'phonon' | 'supertonic' | 'kale' | 'pokka';

export const TTS_PLUGINS = new Map<string, TtsPlugin>();

registerTtsPlugin(new KalePlugin());
registerTtsPlugin(new PokkaPlugin(() => state.webgpu.supported && !state.forceCpu));
registerTtsPlugin(new PhononPlugin(() => state.webgpu.supported));
registerTtsPlugin(new SupertonicPlugin(() => state.webgpu.supported && !state.forceCpu));

export const TTS_MODEL_IDS: TtsModelId[] = ['tiny-voca', 'kokoro', 'woof', 'reverb', 'phonon', 'supertonic', 'kale', 'pokka'];

export const entryPage = pageAtPath(location.pathname);
export const appBase = document.querySelector('base') ?? document.createElement('base');
appBase.href = new URL(entryPage ? '../' : './', location.href).href;
document.head.prepend(appBase);
export const appRoot = new URL(appBase.href).pathname;
export const siteRoot = new URL('./', document.querySelector<HTMLMetaElement>('meta[property="og:image"]')?.content || appBase.href).href;
export const SAMPLE_URL = new URL('samples/jfk.wav', document.baseURI).href;
export const TTS_TEXT_LIMIT = 8_000;

export const visionModelByTask = new Map<VisionTaskId, string>(
  VISION_TASKS.map((task) => [task.id, task.defaultModel]),
);

export const visionPrecisionByModel = new Map<string, VisionPrecision>();

export const PREVIEW_TEXT = 'This is how my voice sounds when I read a short sentence.';

export const recorder = new MicrophoneRecorder();

export const previewUrls = new Map<string, string>();

export type QueueEntry = RecoveryQueueEntry & { file?: File };
export const queueFiles: QueueEntry[] = loadRecoveryQueue();

export interface InstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

export interface ReceiptBucket {
  count: number;
  bytes: number;
  methods: Set<string>;
  failed: number;
  ranged: number;
}

export interface RunStats {
  loadMs: number;
  runMs: number;
  audioSeconds: number;
  backend: string;
  segments: number;
}

export const jobTray = setupJobTray({
  navigate: (view) => navigate(view as AppView),
  currentView: () => runtime.currentView,
  viewTitle: (view) => VIEW_META[view as AppView]?.title ?? view,
});

export type AudioStudio = ReturnType<typeof setupAudioStudio>;
export type VideoEditor = ReturnType<typeof setupVideoMerge>;

export type DocumentStudio = ReturnType<typeof setupDocumentStudio>;

export type RecordStudio = ReturnType<typeof setupRecordStudio>;

setupOpenMenu({
  transcribe: (file) => {
    navigate('transcribe');
    void handleFile(file);
  },
  queue: (files) => {
    navigate('transcribe');
    feedInput(els.queueInput, files);
  },
  studio: (file, tool) => {
    navigate('audio');
    void loadAudioEditor().then((editor) => editor.openFile(file, tool as Parameters<typeof editor.openFile>[1]));
  },
  studioBatch: (files) => {
    navigate('audio');
    void loadAudioEditor().then((editor) => editor.batchFiles(files));
  },
  studioJoin: (files) => {
    navigate('audio');
    void loadAudioEditor().then((editor) => editor.joinFiles(files));
  },
  video: (files) => {
    navigate('video');
    void loadVideoEditor().then((editor) => editor.addFiles(files));
  },
  documents: (files) => {
    navigate('documents');
    void loadDocumentStudio().then((studio) => studio.open(files)).catch((error) => showToast(describeError(error)));
  },
  vision: (file) => {
    navigate('vision');
    feedInput(els.visionInput, [file]);
  },
  ttsReference: (file) => {
    void openTtsReference(file).catch((error) => showToast(describeError(error)));
  },
  converter: (files) => {
    navigate('converter');
    void loadConverterStudio().then((studio) => studio.addFiles(files)).catch((error) => showToast(describeError(error)));
  },
  metadata: (file) => {
    navigate('documents');
    void loadDocumentStudio().then((studio) => studio.inspect(file)).catch((error) => showToast(describeError(error)));
  },
  cleanMetadata: (files) => {
    navigate('documents');
    void loadDocumentStudio().then((studio) => studio.clean(files)).catch((error) => showToast(describeError(error)));
  },
  quickTools: (file, tool) => {
    navigate('tools');
    void loadQuickTools().then((studio) => studio.openFile(file, tool)).catch((error) => showToast(describeError(error)));
  },
}, () =>['home', 'tts', 'models', 'history', 'settings'].includes(runtime.currentView));
setupShortcutSheet();

export const ttsMeter = new TransferMeter();
export const visionMeter = new TransferMeter();

void init();

export const SIDEBAR_COLLAPSED_KEY = 'localscribe.sidebar.collapsed';

try {
  setSidebarCollapsed(localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1');
} catch {
  setSidebarCollapsed(false);
}
els.sidebarCollapse.addEventListener('click', () => {
  setSidebarCollapsed(!document.body.classList.contains('sidebar-collapsed'));
});
for (const link of els.sidebar.querySelectorAll<HTMLElement>('[data-view-link]')) {
  const label = link.querySelector('span')?.textContent?.trim();
  if (label) link.title = label;
}

export type SidebarActivity = { tone: 'busy' | 'ready' | 'warn'; label: string };
export const sidebarActivities = new Map<AppView, SidebarActivity>();

refreshSidebarActivities();
window.setInterval(refreshSidebarActivities, 600);

export interface VoiceCard {
  id: string;
  title: string;
  meta: string;
  grade: string;
}

export const REVERB_MIN_SECONDS = 3;
export const REVERB_MAX_SECONDS = 20;

export const VISION_COLORS = [
  '#818cf8',
  '#22d3ee',
  '#34d399',
  '#fbbf24',
  '#fb7185',
  '#a78bfa',
  '#f97316',
  '#38bdf8',
  '#4ade80',
  '#f472b6',
  '#facc15',
  '#2dd4bf',
];

export const ocrPrecision = paddlePrecision === 'q8' ? 'q8' : 'fp16';

export const SPEAKER_COLORS = ['#818cf8', '#f472b6', '#34d399', '#fbbf24', '#38bdf8', '#fb923c', '#a78bfa', '#f87171'];
export const AUTO_SPEAKERS_KEY = 'localscribe.autoSpeakers';

