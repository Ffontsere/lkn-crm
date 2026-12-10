// Fitxers servits: index.html no torna a incrustar tipografies i el service worker desa les que fa servir.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = (f) => fileURLToPath(new URL('../' + f, import.meta.url));
const HTML = readFileSync(root('index.html'), 'utf8');
const SW = readFileSync(root('sw.js'), 'utf8');

test('index.html no porta tipografies en base64', () => {
  assert.equal((HTML.match(/data:font\//g) || []).length, 0);
});

test('cada tipografia enllaçada existeix a fonts/', () => {
  const used = [...new Set([...HTML.matchAll(/url\((fonts\/[^)'"]+)\)/g)].map((m) => m[1]))];
  assert.ok(used.length > 0);
  for (const f of used) assert.ok(existsSync(root(f)), `falta ${f}`);
});

test('el service worker desa totes les tipografies de fonts/', () => {
  const list = SW.match(/const FONTS = \[([\s\S]*?)\]/);
  assert.ok(list, 'sw.js no té la llista FONTS');
  const inSw = [...list[1].matchAll(/"([^"]+)"/g)].map((m) => m[1] + '.woff2').sort();
  const onDisk = readdirSync(root('fonts')).filter((f) => f.endsWith('.woff2')).sort();
  assert.deepEqual(inSw, onDisk);
});
