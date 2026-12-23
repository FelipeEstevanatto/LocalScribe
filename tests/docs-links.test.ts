import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'temp']);
const SKIP_LINK = /^(?:[a-z][a-z0-9+.-]*:|#|\/)/i;

function markdownFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = resolve(directory, entry.name);
    if (entry.isDirectory()) files.push(...markdownFiles(full));
    else if (entry.name.endsWith('.md')) files.push(full);
  }
  return files;
}

function relativeLinks(markdown: string): string[] {
  const withoutFences = markdown.replace(/```[\s\S]*?```/g, '');
  const links: string[] = [];
  for (const match of withoutFences.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const target = match[1];
    if (SKIP_LINK.test(target)) continue;
    const pathPart = decodeURIComponent(target.split(/[?#]/)[0]);
    if (pathPart) links.push(pathPart);
  }
  return links;
}

describe('Markdown links', () => {
  test('every relative link points to an existing file or directory', () => {
    const broken: string[] = [];
    for (const file of markdownFiles('.')) {
      const content = readFileSync(file, 'utf8');
      for (const link of relativeLinks(content)) {
        const target = resolve(dirname(file), link);
        if (!existsSync(target)) broken.push(`${file} -> ${link}`);
        else if (!statSync(target).isFile() && !statSync(target).isDirectory()) broken.push(`${file} -> ${link}`);
      }
    }
    expect(broken).toEqual([]);
  });

  test('markdown files stay free of em dashes', () => {
    for (const file of markdownFiles('.')) {
      expect(readFileSync(file, 'utf8').includes('\u2014'), file).toBe(false);
    }
  });
});
