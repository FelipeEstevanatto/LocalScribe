import type { InferenceSession, Tensor } from 'onnxruntime-web';
import type { OrtModule } from '../app/ort-runtime.ts';

type Feeds = Record<string, Tensor>;
interface Row {
  feeds: Feeds;
  resolve: (outputs: Feeds) => void;
  reject: (error: unknown) => void;
}

/**
 * One independent greedy TDT loop per segment. Only combine calls when every
 * unfinished loop is waiting for its next decoder step. Blank tokens, duration
 * advances, word times and recurrent-state updates stay in the serial loop.
 * The two pinned Parakeet FP32 graphs use [layers, batch, hidden] states.
 */
export class ParakeetBatch {
  private waiting: Row[] = [];
  private encoderTail: Promise<void> = Promise.resolve();

  constructor(private readonly ort: OrtModule, private readonly decoder: InferenceSession, private remaining: number) {}

  encode<T>(run: () => Promise<T>): Promise<T> {
    // Sharing a session does not permit overlapping ORT calls.
    const result = this.encoderTail.then(run);
    this.encoderTail = result.then(() => {}, () => {});
    return result;
  }

  finish(): void {
    this.remaining--;
    this.flush();
  }

  decode(feeds: Feeds): Promise<Feeds> {
    if (this.remaining === 1) return this.decoder.run(feeds);
    return new Promise((resolve, reject) => {
      this.waiting.push({ feeds, resolve, reject });
      this.flush();
    });
  }

  private flush(): void {
    if (this.waiting.length !== this.remaining || !this.remaining) return;
    const rows = this.waiting;
    this.waiting = [];
    this.run(rows).then(
      results => rows.forEach((row, i) => row.resolve(results[i])),
      error => rows.forEach(row => row.reject(error)),
    );
  }

  private async run(rows: Row[]): Promise<Feeds[]> {
    const { Tensor } = this.ort;
    const size = rows.length;
    const stack = (name: string, layers: number) => {
      const width = rows[0].feeds[name].size / layers;
      const data = new Float32Array(layers * size * width);
      for (let i = 0; i < size; i++) {
        const src = rows[i].feeds[name].data as Float32Array;
        for (let layer = 0; layer < layers; layer++) {
          data.set(src.subarray(layer * width, (layer + 1) * width), (layer * size + i) * width);
        }
      }
      return new Tensor('float32', data, layers === 1 ? [size, width, 1] : [layers, size, width]);
    };
    const feeds = {
      encoder_outputs: stack('encoder_outputs', 1),
      targets: new Tensor('int32', Int32Array.from(rows, row => Number(row.feeds.targets.data[0])), [size, 1]),
      target_length: new Tensor('int32', new Int32Array(size).fill(1), [size]),
      input_states_1: stack('input_states_1', 2),
      input_states_2: stack('input_states_2', 2),
    };
    const outputs = await this.decoder.run(feeds, ['outputs', 'output_states_1', 'output_states_2'])
      .finally(() => Object.values(feeds).forEach(t => t.dispose()));
    try {
      const logits = outputs.outputs.data as Float32Array;
      const stride = logits.length / size;
      if (outputs.outputs.dims[0] !== size || stride !== 8198) throw Error('Unexpected Parakeet batch layout.');
      const state = (t: Tensor, i: number) => {
        const width = t.dims[2];
        if (t.dims[0] !== 2 || t.dims[1] !== size) throw Error('Unexpected Parakeet state shape.');
        const data = new Float32Array(2 * width);
        const src = t.data as Float32Array;
        for (const layer of [0, 1]) {
          const offset = (layer * size + i) * width;
          data.set(src.subarray(offset, offset + width), layer * width);
        }
        return new Tensor('float32', data, [2, 1, width]);
      };
      return rows.map((_, i) => ({
        outputs: new Tensor('float32', logits.subarray(i * stride, (i + 1) * stride), [1, 1, 1, stride]),
        output_states_1: state(outputs.output_states_1, i),
        output_states_2: state(outputs.output_states_2, i),
      }));
    } finally {
      Object.values(outputs).forEach(t => t.dispose());
    }
  }
}
