import { readFile, writeFile } from 'node:fs/promises';
import { APP_VERSION } from '../js/util.js';

const check = process.argv.includes('--check');
const root = new URL('../', import.meta.url);

function versioned(path) {
  if (/^(?:[a-z]+:|\/\/|#)/i.test(path)) return path;
  const [url, fragment] = path.split('#', 2);
  const [file, search] = url.split('?', 2);
  const params = new URLSearchParams(search);
  params.set('v', APP_VERSION);
  return file + '?' + params + (fragment === undefined ? '' : '#' + fragment);
}

const files = {
  'sw.js': text => text.replace(/^const APP_VERSION = '[^']+';$/m, `const APP_VERSION = '${APP_VERSION}';`),
  'index.html': text => text.replace(/<(?:link|script)\b[^>]*>/g, tag =>
    tag.replace(/\b(href|src)="([^"]+)"/g, (_, attribute, path) => `${attribute}="${versioned(path)}"`)),
  'manifest.webmanifest': text => text.replace(/"src": "([^"]+)"/g, (_, path) => `"src": "${versioned(path)}"`),
};

for (const [path, update] of Object.entries(files)) {
  const file = new URL(path, root);
  const before = await readFile(file, 'utf8');
  const after = update(before);
  if (before === after) continue;
  if (check) {
    console.error(path + ' 的版本需同步。请运行 npm run release:pwa。');
    process.exitCode = 1;
  } else await writeFile(file, after);
}
