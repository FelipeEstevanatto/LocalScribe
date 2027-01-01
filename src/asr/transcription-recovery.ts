import type { ExportSegment } from '../app/exports.ts';

const PREFIX = 'localscribe:transcription-recovery:';
export type RecoveryRun = 'single' | 'batch';

export interface RecoveryFile {
  name: string;
  size: number;
  lastModified: number;
}

export interface RecoveryQueueEntry {
  source: RecoveryFile;
  status: 'queued' | 'running' | 'failed' | 'cancelled' | 'empty' | 'done';
  text?: string;
  segments?: ExportSegment[];
  error?: string;
}

interface Checkpoint {
  source: RecoveryFile;
  settings: string;
  total: number;
  segments: ExportSegment[];
}

type RecoveryRecords = {
  enabled: boolean;
  queue: RecoveryQueueEntry[];
  single: Checkpoint;
  batch: Checkpoint;
};

function read<K extends keyof RecoveryRecords>(key: K): RecoveryRecords[K] | null {
  try {
    return JSON.parse(sessionStorage.getItem(PREFIX + key) ?? 'null');
  } catch {
    return null;
  }
}

function write<K extends keyof RecoveryRecords>(key: K, value: RecoveryRecords[K] | null): boolean {
  try {
    if (value === null) sessionStorage.removeItem(PREFIX + key);
    else sessionStorage.setItem(PREFIX + key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function recoveryFile(file: File): RecoveryFile {
  return { name: file.name, size: file.size, lastModified: file.lastModified };
}

export function sameRecoveryFile(a: RecoveryFile, b: RecoveryFile): boolean {
  return a.name === b.name && a.size === b.size && a.lastModified === b.lastModified;
}

export function isRecoveryEnabled(): boolean {
  return read('enabled') === true;
}

export function setRecoveryEnabled(enabled: boolean): boolean {
  if (enabled) return write('enabled', true);
  const disabled = write('enabled', null);
  const singleCleared = write('single', null);
  const batchCleared = write('batch', null);
  const queueCleared = write('queue', null);
  return disabled && singleCleared && batchCleared && queueCleared;
}

export function loadRecoveryQueue(): RecoveryQueueEntry[] {
  const queue = isRecoveryEnabled() ? read('queue') : null;
  if (!Array.isArray(queue)) return [];
  return queue.map((entry) => ({ ...entry, status: entry.status === 'running' ? 'queued' : entry.status }));
}

export function saveRecoveryQueue(entries: RecoveryQueueEntry[]): boolean {
  return write('queue', entries.length ? entries.map(({ source, status, text, segments, error }) => ({
    source, status, text, segments, error,
  })) : null);
}

export function pendingRecoveryFile(run: RecoveryRun): RecoveryFile | null {
  return isRecoveryEnabled() ? read(run)?.source ?? null : null;
}

export function resumeSegments(
  run: RecoveryRun,
  source: RecoveryFile,
  settings: string,
  timeline?: ReadonlyArray<Pick<ExportSegment, 'start' | 'end'>>,
): ExportSegment[] {
  const checkpoint = isRecoveryEnabled() ? read(run) : null;
  if (!checkpoint || !sameRecoveryFile(checkpoint.source, source)
    || checkpoint.settings !== settings || !Array.isArray(checkpoint.segments)) return [];
  if (!timeline) {
    // The streaming caller validates each saved boundary as it plans that segment.
    return checkpoint.segments.every((segment) => segment && typeof segment.text === 'string') ? checkpoint.segments : [];
  }
  if (checkpoint.total !== timeline.length || checkpoint.segments.length > timeline.length) return [];
  return checkpoint.segments.every((segment, i) =>
    segment.start === timeline[i].start && segment.end === timeline[i].end && typeof segment.text === 'string',
  ) ? checkpoint.segments : [];
}

export function saveRecoverySegments(run: RecoveryRun, checkpoint: Checkpoint): boolean {
  return write(run, checkpoint);
}

export function clearRecoverySegments(run: RecoveryRun, source?: RecoveryFile): void {
  const saved = pendingRecoveryFile(run);
  if (saved && (!source || sameRecoveryFile(saved, source))) write(run, null);
}
