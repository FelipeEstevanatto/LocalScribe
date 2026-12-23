import { deleteCachedAsset, readCachedAsset, writeCachedAsset } from './video-asset-cache.ts';
import { makeEnvelope, type WaveEnvelope } from './video-waveform.ts';

const SECTION_BUCKETS = 8192;
const READ_BATCH = 16;

/** Durable exact peaks for completed, fixed-size sections of a long scan. */
export class WaveformCheckpoints {
  private readonly sections: number;
  private next = 0;
  private writes: Promise<unknown> = Promise.resolve();

  constructor(private readonly key: string, private readonly duration: number, buckets: number) {
    // The terminal section is represented by the completed overview.
    this.sections = Math.floor((buckets - 1) / SECTION_BUCKETS);
  }

  private sectionKey(index: number): string {
    return `${this.key}:section:${this.duration}:${index}`;
  }

  async restore(): Promise<WaveEnvelope | undefined> {
    const saved: WaveEnvelope[] = [];
    for (let from = 0; from < this.sections; from += READ_BATCH) {
      const entries = await Promise.all(Array.from({ length: Math.min(READ_BATCH, this.sections - from) }, (_, offset) =>
        readCachedAsset<WaveEnvelope>(this.sectionKey(from + offset))));
      let missing = false;
      for (const section of entries) {
        if (!section || section.power?.length !== SECTION_BUCKETS || section.min.length !== SECTION_BUCKETS || section.max.length !== SECTION_BUCKETS) {
          missing = true;
          break;
        }
        saved.push(section);
      }
      if (missing) break;
    }
    this.next = saved.length;
    if (!this.next) return undefined;
    const result = makeEnvelope(this.next * SECTION_BUCKETS);
    for (const [index, section] of saved.entries()) {
      result.power.set(section.power, index * SECTION_BUCKETS);
      result.min.set(section.min, index * SECTION_BUCKETS);
      result.max.set(section.max, index * SECTION_BUCKETS);
    }
    return result;
  }

  record(base: WaveEnvelope, through: number): void {
    const completed = Math.min(this.sections, Math.floor(through / SECTION_BUCKETS));
    for (; this.next < completed; this.next += 1) {
      const start = this.next * SECTION_BUCKETS;
      const end = start + SECTION_BUCKETS;
      const key = this.sectionKey(this.next);
      const peaks = { power: base.power.slice(start, end), min: base.min.slice(start, end), max: base.max.slice(start, end) };
      this.writes = this.writes.then(() => writeCachedAsset(key, peaks));
    }
  }

  async clear(): Promise<void> {
    await this.writes;
    for (let from = 0; from < this.sections; from += READ_BATCH) {
      await Promise.all(Array.from({ length: Math.min(READ_BATCH, this.sections - from) }, (_, offset) =>
        deleteCachedAsset(this.sectionKey(from + offset))));
    }
  }
}
