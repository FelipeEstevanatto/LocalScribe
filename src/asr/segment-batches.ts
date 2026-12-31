// Read ahead only one batch, even for streamed WAV files. Present each segment
// in order for timestamping and checkpoints. Only the first carries the batch.
export async function* segmentBatches<T>(
  source: Iterable<T> | AsyncIterable<T>, limit: number | (() => number), restored: number,
): AsyncGenerator<{ chunk: T; batch?: T[] }> {
  function* flush(group: T[]) {
    for (const [i, chunk] of group.entries()) {
      yield { chunk, batch: i === 0 && group.length > 1 ? group : undefined };
    }
  }
  let group: T[] = [];
  let index = 0;
  for await (const chunk of source) {
    const size = typeof limit === 'number' ? limit : limit();
    if (size === 1 || index++ < restored) {
      yield { chunk };
      continue;
    }
    group.push(chunk);
    if (group.length === size) {
      yield* flush(group);
      group = [];
    }
  }
  yield* flush(group);
}
