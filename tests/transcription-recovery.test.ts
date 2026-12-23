import { expect, test } from 'bun:test';
import {
  loadRecoveryQueue, recoveryFile, resumeSegments, saveRecoveryQueue, saveRecoverySegments, setRecoveryEnabled,
} from '../src/asr/transcription-recovery.ts';

test('recovery only restores completed segments for the same file, settings and timeline', () => {
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const records = new Map<string, string>();
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => records.get(key),
      setItem: (key: string, value: string) => records.set(key, value),
      removeItem: (key: string) => records.delete(key),
    },
  });
  try {
    const file = new File(['original'], 'recording.wav', { lastModified: 100 });
    const source = recoveryFile(file);
    const segment = { start: 0, end: 2, text: 'completed segment' };
    const timeline = [segment, { start: 2, end: 4 }];
    expect(setRecoveryEnabled(true)).toBe(true);
    expect(saveRecoverySegments('batch', { source, settings: 'model-1', total: 2, segments: [segment] })).toBe(true);
    expect(resumeSegments('batch', source, 'model-1', timeline)).toEqual([segment]);
    expect(resumeSegments('single', source, 'model-1', timeline)).toEqual([]);
    expect(resumeSegments('batch', { ...source, lastModified: 200 }, 'model-1', timeline)).toEqual([]);
    expect(resumeSegments('batch', source, 'model-2', timeline)).toEqual([]);
    expect(resumeSegments('batch', source, 'model-1', [{ start: 0, end: 3 }, timeline[1]])).toEqual([]);

    const entry = { source, status: 'running' as const, file };
    expect(saveRecoveryQueue([entry])).toBe(true);
    expect(loadRecoveryQueue()).toEqual([{ source, status: 'queued' }]);
    expect(setRecoveryEnabled(false)).toBe(true);
    expect(records.size).toBe(0);
  } finally {
    if (originalStorage) Object.defineProperty(globalThis, 'sessionStorage', originalStorage);
    else Reflect.deleteProperty(globalThis, 'sessionStorage');
  }
});
