import { expect, test } from 'bun:test';
import { packStream, packedRows, quantizedExport } from '../src/ocr/paddleocr-quant.ts';

test('Paddle block scales preserve signed values and the last short block', () => {
  const bytes = new ArrayBuffer(70);
  new Uint16Array(bytes, 0, 2).set([0x3800, 0x4000]);
  const q = new Int8Array(bytes, 4);
  q[0] = -2;
  q[63] = 3;
  q[64] = 7;
  q[65] = -127;
  const read = packedRows(bytes, 66);
  const result = new Float16Array(66);
  read(0, result);
  expect([result[0], result[63], result[64], result[65]]).toEqual([-1, 1.5, 14, -254]);
  const tail = new Float16Array(2);
  read(64, tail);
  expect(tail).toEqual(result.slice(64));
  expect(() => read(-64, tail)).toThrow();
  expect(() => read(1, tail)).toThrow();
  expect(() => read(64, result)).toThrow();
  expect(() => packedRows(bytes, 68)).toThrow();
});

test('Paddle decoder profiles have separate caches and Q4 stays packed', () => {
  const a = quantizedExport('local/', 'q4');
  const b = quantizedExport('local/', 'q8');
  expect(a.cache).not.toBe(b.cache);
  const sample = new ArrayBuffer(4);
  expect(a.unpack?.('decoder', sample)).toBe(sample);
  expect(() => b.unpack?.('decoder', sample)).toThrow();
});

test('stream conversion handles odd chunk boundaries and a partial block', async () => {
  const raw = new Float16Array(65);
  raw[0] = -127;
  raw[63] = 64;
  raw[64] = 254;
  const bytes = new Uint8Array(raw.buffer);
  const input = new ReadableStream({
    start(c) {
      c.enqueue(bytes.subarray(0, 3));
      c.enqueue(bytes.subarray(3));
      c.close();
    },
  });
  const out = new Uint8Array(69);
  let closed = false;
  await packStream(
    input,
    {
      write({ position, data }) {
        out.set(data, position);
      },
      close() {
        closed = true;
      },
    } as unknown as FileSystemWritableFileStream,
    130,
  );
  expect(closed).toBe(true);
  const result = new Float16Array(65);
  packedRows(out.buffer, 65)(0, result);
  expect(result).toEqual(raw);
});
test('truncated weight streams abort before replacing cached files', async () => {
  let aborted = false;
  const input = new ReadableStream({
    start(c) {
      c.close();
    },
  });
  await expect(
    packStream(
      input,
      {
        async abort() {
          aborted = true;
        },
      } as unknown as FileSystemWritableFileStream,
      130,
    ),
  ).rejects.toThrow();
  expect(aborted).toBe(true);
});
