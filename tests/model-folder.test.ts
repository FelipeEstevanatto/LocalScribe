import { expect, test } from 'bun:test';
import { resolveModelFiles, SUPPORTED_MODELS } from '../src/asr/catalog.ts';
import { modelFilename, modelFileUrl, SpeechCache } from '../src/asr/model-folder.ts';

test('every catalog URL and chunk key round trips as a short, case-safe filename', () => {
  const names = new Map<string, string>();
  for (const model of SUPPORTED_MODELS) {
    for (const variant of model.variants) {
      for (const file of resolveModelFiles(model.id, variant.id, true)) {
        for (const suffix of ['', '::chunk:123', '::complete']) {
          const key = file.url + suffix;
          const name = modelFilename('speech', key);
          // Leave space for a Windows parent path and Chromium's temporary suffix.
          expect(name.length).toBeLessThan(150);
          expect(name).not.toMatch(/[<>:"/\\|?*]/);
          expect(modelFileUrl('speech', name)).toBe(key);
          expect(modelFileUrl('transformers', name)).toBeNull();
          const lower = name.toLowerCase();
          expect(names.get(lower) ?? key).toBe(key);
          names.set(lower, key);
        }
      }
    }
  }
  const url = 'https://huggingface.co/Org/Repo/resolve/main/~/a!+@=/F.onnx';
  expect(modelFilename('speech', url).toLowerCase()).not.toBe(modelFilename('speech', url.toLowerCase()).toLowerCase());
  expect(modelFileUrl('speech', modelFilename('speech', url))).toBe(url);
  expect(modelFileUrl('speech', 'ls1-speech-%gg.bin')).toBeNull();
  expect(modelFileUrl('speech', 'readme.txt')).toBeNull();
});

test('failed disk writes warn and never divert large downloads to browser storage', async () => {
  const warnings: string[] = [];
  let browserWrites = 0;
  const browser = { put: async () => { browserWrites++; } } as unknown as Cache;
  const directory = {
    getFileHandle: async () => { throw new DOMException('Denied', 'NotAllowedError'); },
  } as unknown as FileSystemDirectoryHandle;
  const cache = new SpeechCache('speech', browser, directory, message => warnings.push(message));
  await expect(cache.put('https://huggingface.co/test/model', new Response('weights'))).rejects.toThrow('Denied');
  expect(warnings.length).toBe(1);
  expect(browserWrites).toBe(0);
});
