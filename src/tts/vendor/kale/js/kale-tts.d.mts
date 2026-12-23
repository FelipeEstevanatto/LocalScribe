import type { OrtModule } from '../../../ort-runtime';
export class KaleTTS {
  static load(base: string, options: {
    signal?: AbortSignal; progress: (loaded: number, total: number) => void;
    frontend: string; ort: OrtModule; graph: string; executionProviders: string[];
  }): Promise<KaleTTS>;
  stream(text: string, options: { voice: string }): AsyncIterable<{ audio: Float32Array }>;
  session: { release(): Promise<void> };
}
