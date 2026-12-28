/**
 * Lightweight per-transcription profiler shared by the engine and the direct
 * benchmark runner. It is inactive unless the caller requests a profile, so
 * normal transcriptions pay no timer or allocation cost.
 */

export interface ProfileStage {
  calls: number;
  ms: number;
}

export interface TranscribeProfile {
  totalMs: number;
  stages: Record<string, ProfileStage>;
  counters: Record<string, number>;
  notes: Record<string, string | boolean | number>;
}

export class ProfileRecorder {
  private readonly start = performance.now();
  private readonly stages = new Map<string, ProfileStage>();
  private readonly counters: Record<string, number> = {};
  private readonly notes: Record<string, string | boolean | number> = {};

  add(name: string, ms: number): void {
    if (!Number.isFinite(ms)) return;
    const stage = this.stages.get(name) ?? { calls: 0, ms: 0 };
    stage.calls += 1;
    stage.ms += Math.max(0, ms);
    this.stages.set(name, stage);
  }

  async timeAsync<T>(name: string, action: () => Promise<T>): Promise<T> {
    const start = performance.now();
    try {
      return await action();
    } finally {
      this.add(name, performance.now() - start);
    }
  }

  count(name: string, value = 1): void {
    this.counters[name] = (this.counters[name] ?? 0) + value;
  }

  set(name: string, value: string | boolean | number): void {
    this.notes[name] = value;
  }

  finish(): TranscribeProfile {
    const stages: Record<string, ProfileStage> = {};
    for (const [name, stage] of this.stages) {
      stages[name] = { calls: stage.calls, ms: Math.round(stage.ms * 1000) / 1000 };
    }
    return {
      totalMs: Math.round((performance.now() - this.start) * 1000) / 1000,
      stages,
      counters: { ...this.counters },
      notes: { ...this.notes },
    };
  }
}
