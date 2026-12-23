import { expect, test } from 'bun:test';
import { analyticStereo, resampleStereo, subPass } from './browser/subroformer-reference';
import { checkpoint } from '../src/audio/subroformer-gpu.ts';

test('SubRoFormer decodes FP16 weight values and rejects invalid offsets and infinities', () => {
  const bytes = new Uint8Array(144);
  const view = new DataView(bytes.buffer);
  view.setBigUint64(0, 120n, true);
  const header = JSON.stringify({ weight: { dtype: 'F16', shape: [4], data_offsets: [0,8] } });
  bytes.set(new TextEncoder().encode(header.padEnd(120)), 8);
  new Uint16Array(bytes.buffer,128,4).set([0,1,0x3c00,0xc000]);
  expect([...checkpoint(bytes)('weight')]).toEqual([0, 2**-24, 1, -2]);
  expect(() => checkpoint(bytes.subarray(0,130))('weight')).toThrow();
  view.setUint16(128,0x7c00,true);
  expect(() => checkpoint(bytes)('weight')).toThrow();
});

test('SubRoFormer analytic signal preserves separate stereo phases', () => {
  const phase = 2 * Math.PI / 48;
  const pcm = Float32Array.from({length:192000}, (_,i) =>
    i%2 ? Math.sin((i>>1)*phase*2) : Math.cos((i>>1)*phase));
  const data = analyticStereo()(pcm);
  let error = 0;
  for(let i=0;i<96000;i++){
    const j=4*(i+24000);
    error=Math.max(error, Math.abs(data[j+1]-Math.sin(i*phase)),Math.abs(data[j+3]+Math.cos(2*i*phase)));
  }
  expect(error).toBeLessThan(1e-6);
});

test('SubRoFormer streaming crossfades and shifted passes preserve stereo timing', async () => {
  const pcm = Float32Array.from({length: 258008},(_,i)=>0.6*Math.sin(i*0.073));
  const shift = 11025;
  const first = new Float32Array(pcm.length), second = new Float32Array(pcm.length);
  const segment = async (samples: Float32Array) => {
    const data = new Float32Array(384000);
    data.set(samples);
    data.set(samples.map(x=>-x),192000);
    return data;
  };
  await subPass({segment}, pcm, shift, [0,3], [first,second], () => {});
  const padded = new Float32Array(pcm.length + 2*shift);
  padded.set(pcm,shift*2);
  const whole = resampleStereo(resampleStereo(padded,160,147),147,160,padded.length/2);
  expect(first.every((x,i)=>Math.abs(x-whole[i+2*shift])<1e-6 && second[i]===-x)).toBe(true);
});