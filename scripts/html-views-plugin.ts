import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';

const VIEWS_DIR = fileURLToPath(new URL('../src/views/', import.meta.url));
const INCLUDE = /<!--\s*@include\s+views\/([a-z0-9-]+\.html)\s*-->/g;

export function expandHtmlViews(html: string, viewsDir = VIEWS_DIR): string {
  return html.replace(INCLUDE, (_, name: string) => {
    const file = path.join(viewsDir, name);
    if (!fs.existsSync(file)) throw new Error(`Missing HTML view: ${name}`);
    return fs.readFileSync(file, 'utf8').trimEnd();
  });
}

/** Expand `<!-- @include views/name.html -->` markers in index.html during dev and build. */
export function htmlViews(): Plugin {
  return {
    name: 'localscribe-html-views',
    enforce: 'pre',
    transformIndexHtml: {
      order: 'pre',
      handler: (html) => expandHtmlViews(html),
    },
    configureServer(server) {
      server.watcher.add(VIEWS_DIR);
      const reload = (file: string) => {
        if (path.resolve(file).startsWith(VIEWS_DIR)) server.ws.send({ type: 'full-reload' });
      };
      server.watcher.on('change', reload);
      server.watcher.on('add', reload);
      server.watcher.on('unlink', reload);
    },
  };
}
