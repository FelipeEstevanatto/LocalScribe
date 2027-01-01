import type { InferenceSession, Tensor } from 'onnxruntime-web';
import type { OrtModule } from '../app/ort-runtime.ts';

type Feeds = Record<string, Tensor>;
export type BatchEncoder = (rows: Feeds[]) => Promise<Feeds[]>;
interface Row {
  session: InferenceSession | null;
  feeds: Feeds;
  resolve: (outputs: Feeds) => void;
  reject: (error: unknown) => void;
}

/**
 * One independent greedy TDT loop per segment. Only combine calls when every
 * unfinished loop is waiting for its next step. Blank tokens, duration
 * advances, word times and recurrent-state updates stay in the serial loop.
 * All supported TDT graphs use [layers, batch, hidden] states.
 */
export class TdtBatch {
  private waiting: Row[] = [];
  private encoderTail: Promise<void> = Promise.resolve();

  constructor(
    private readonly ort: OrtModule,
    private readonly decoder: InferenceSession,
    private remaining: number,
    private readonly batchEncoder?: BatchEncoder,
  ) {}

  encodeFrames(run: () => Promise<Feeds>, feeds: Feeds): Promise<Feeds> {
    // Even with a single remaining row, the encoder may require extra masks.
    return this.batchEncoder ? this.enqueue(feeds, null) : this.encode(run);
  }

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

  decode(feeds: Feeds, session = this.decoder): Promise<Feeds> {
    if (this.remaining === 1) return session.run(feeds);
    return this.enqueue(feeds, session);
  }

  private enqueue(feeds: Feeds, session: InferenceSession | null): Promise<Feeds> {
    return new Promise((resolve, reject) => {
      this.waiting.push({ session, feeds, resolve, reject });
      this.flush();
    });
  }

  private flush(): void {
    if (this.waiting.length !== this.remaining || !this.remaining) return;
    // Mini skips the predictor on blanks. Let predictors catch up before
    // combining all the joint calls for this iteration.
    const mixed = this.waiting.some(row => row.session !== this.decoder)
      && this.waiting.some(row => row.session === this.decoder);
    const rows = mixed ? this.waiting.filter(row => row.session === this.decoder) : this.waiting;
    this.waiting = mixed ? this.waiting.filter(row => row.session !== this.decoder) : [];
    this.run(rows).then(
      results => rows.forEach((row, i) => row.resolve(results[i])),
      error => {
        // A failed predictor also invalidates joint rows waiting for it.
        const pending = this.waiting;
        this.waiting = [];
        for (const row of [...rows, ...pending]) row.reject(error);
      },
    );
  }

  private async run(rows: Row[]): Promise<Feeds[]> {
    const { Tensor } = this.ort;
    const size = rows.length;
    const { session, feeds: first } = rows[0];
    if (!session) return this.batchEncoder!(rows.map(row => row.feeds));
    if (size === 1) return [await session.run(first)];

    const feeds: Feeds = {};
    for (const [name, t] of Object.entries(first)) {
      const dims = [...t.dims];
      const state = isState(name);
      dims[state ? 1 : 0] = size;
      if (t.type === 'int32') {
        feeds[name] = new Tensor('int32', Int32Array.from(rows, r => Number(r.feeds[name].data[0])), dims);
      } else if (t.type === 'int64') {
        feeds[name] = new Tensor('int64', BigInt64Array.from(rows, r => r.feeds[name].data[0] as bigint), dims);
      } else {
        const layers = state ? t.dims[0] : 1;
        const width = t.size / layers;
        const data = new Float32Array(t.size * size);
        for (let i = 0; i < size; i++) {
          const src = rows[i].feeds[name].data as Float32Array;
          for (let layer = 0; layer < layers; layer++) {
            data.set(src.subarray(layer * width, (layer + 1) * width), (layer * size + i) * width);
          }
        }
        feeds[name] = new Tensor('float32', data, dims);
      }
    }

    // Parakeet also returns a length tensor that the greedy loop doesn't use.
    const outputs = await (first.targets
      ? session.run(feeds, ['outputs', 'output_states_1', 'output_states_2'])
      : session.run(feeds)).finally(() => Object.values(feeds).forEach(t => t.dispose()));
    try {
      const results = rows.map((): Feeds => ({}));
      for (const [name, t] of Object.entries(outputs)) {
        const state = isState(name);
        const axis = state ? 1 : 0;
        const dims = [...t.dims];
        if (t.type !== 'float32' || dims[axis] !== size ||
            (state && dims[0] !== 2) || ((name === 'outputs' || name === 'logits') && t.size !== size * 8198)) {
          throw Error('Unexpected TDT batch layout for ' + name);
        }
        dims[axis] = 1;
        const stride = t.size / size;
        const src = t.data as Float32Array;
        for (let i = 0; i < size; i++) {
          let data = src.subarray(i * stride, (i + 1) * stride);
          if (state) {
            data = new Float32Array(stride);
            for (let layer = 0; layer < 2; layer++) {
              const offset = (layer * size + i) * stride / 2;
              data.set(src.subarray(offset, offset + stride / 2), layer * stride / 2);
            }
          }
          results[i][name] = new Tensor('float32', data, dims);
        }
      }
      return results;
    } finally {
      Object.values(outputs).forEach(t => t.dispose());
    }
  }
}

function isState(name: string): boolean {
  return name.includes('states_') || /^[hc](_in|_out)?$/.test(name);
}
