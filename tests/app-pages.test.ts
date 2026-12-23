import { expect, test } from 'bun:test';
import { appPages, homePage, pageAtPath, pageFor, pagePath, previewFile, relatedPages } from '../src/app/app-pages.ts';
import { QUICK_TOOLS } from '../src/quick-tools/quick-catalog.ts';
import { VISION_TASKS } from '../src/vision/vision.ts';
import { appShell } from '../scripts/seo-plugin';
import { ALL_PAGES } from '../seo/pages';

test('speech preferences stay out of general links', () => {
  const legacy = '?model=moonshine-base&lang=en&cpu=1&variant=q8&clean=1&preset=meeting';
  expect(pagePath(homePage, '/', legacy)).toBe('/');
  expect(pagePath(pageFor('tts'), '/demo/', legacy + '&ui=pt')).toBe('/demo/text-to-speech/?ui=pt');
  expect(pagePath(pageFor('transcribe'), '/', legacy, true)).toBe('/transcribe/' + legacy);
  expect(pagePath(pageFor('transcribe'), '/', legacy)).toBe('/transcribe/');
});

test('tools have stable deployment-relative paths distinct from guides', () => {
  const slugs = new Set(ALL_PAGES.map(page => page.slug));
  for (const entry of appPages) {
    expect(slugs.has(entry.slug)).toBe(false);
    slugs.add(entry.slug);
    if (entry.slug) expect(pageAtPath(pagePath(entry, '/demo/', ''))).toBe(entry);
  }
  for (const [id] of QUICK_TOOLS) expect(pageFor('tools', id).tool).toBe(id);
  for (const { id } of VISION_TASKS) expect(pageFor('vision', id).tool).toBe(id);
});

test('the initial HTML has matching titles, summaries and canonical URLs before JS runs', async () => {
  const index = await Bun.file('index.html').text();
  for (const entry of appPages) {
    const html = appShell(index, entry);
    const url = html.match(/<link rel="canonical" href="([^"]+)"/)?.[1];
    expect(url).toBeTruthy();
    expect(html).toContain('property="og:url" content="' + url + '"');
    expect(html.match(/<meta name="description"/g)).toHaveLength(1);
    for (const field of ['title', 'description'] as const) {
      const value = entry[field].replaceAll('&', '&amp;');
      expect(html).toContain('property="og:' + field + '" content="' + value + '"');
      expect(html).toContain('name="twitter:' + field + '" content="' + value + '"');
    }
    const schema = JSON.parse(html.match(/application\/ld\+json">([^<]+)/)![1]);
    expect(schema[0].url).toBe(url);
    const image = new URL(previewFile(entry), entry.slug ? new URL('../', url) : url).href;
    expect(schema[0].image).toBe(image);
    expect(html).toContain('property="og:image" content="' + image + '"');
    expect(html).toContain('name="twitter:image" content="' + image + '"');
    const links = html.match(/<nav class="footer-tools"[^>]*>(.*?)<\/nav>/)![1];
    expect(relatedPages(entry).length).toBeGreaterThan(0);
    for (const tool of relatedPages(entry)) {
      expect(tool).not.toBe(entry);
      expect(links).toContain('href="./' + tool.slug + '/"');
    }
    expect(schema[0].description).toBe(entry.description);
    expect(html.includes('noindex,follow')).toBe(Boolean(entry.private));
  }
});
