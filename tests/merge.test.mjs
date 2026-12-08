// Fusió local ↔ servidor quan hi ha conflicte (mergeCardSets a index.html).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './load-app.mjs';

const { mergeCardSets } = loadApp(['stableStr', 'sameVal', 'MERGE_ARRAYS', 'mergeList', 'isNewer', 'mergeCard', 'mergeCardSets']);
const plain = (x) => JSON.parse(JSON.stringify(x));
const card = (o) => ({ id: 'x', col: 'inicial', nom: 'Obra', valor: 1000, updatedAt: '2026-01-01T00:00:00Z', followups: [], ...o });
const byId = (arr) => Object.fromEntries(plain(arr).map((c) => [c.id, c]));

test('canvis en camps diferents: es conserven tots dos', () => {
  const b = [card()];
  const l = [card({ valor: 2000, updatedAt: '2026-01-02T00:00:00Z' })];
  const s = [card({ col: 'ofertada', updatedAt: '2026-01-03T00:00:00Z' })];
  const out = byId(mergeCardSets(b, l, s)).x;
  assert.equal(out.valor, 2000);
  assert.equal(out.col, 'ofertada');
  assert.equal(out.updatedAt, '2026-01-03T00:00:00Z');
});

test('el mateix camp tocat pels dos: guanya la versió més recent', () => {
  const b = [card()];
  const l = [card({ valor: 2000, updatedAt: '2026-01-05T00:00:00Z' })];
  const s = [card({ valor: 3000, updatedAt: '2026-01-03T00:00:00Z' })];
  assert.equal(byId(mergeCardSets(b, l, s)).x.valor, 2000);
  assert.equal(byId(mergeCardSets(b, s, l)).x.valor, 2000);
});

test('esborrada al servidor i no tocada aquí: desapareix', () => {
  const out = mergeCardSets([card()], [card()], []);
  assert.equal(out.length, 0);
});

test('esborrada al servidor però editada aquí: es conserva', () => {
  const out = mergeCardSets([card()], [card({ valor: 5 })], []);
  assert.equal(out.length, 1);
});

test('esborrada aquí i no tocada al servidor: desapareix; nova al servidor: arriba', () => {
  const out = byId(mergeCardSets([card()], [], [card(), card({ id: 'nova' })]));
  assert.deepEqual(Object.keys(out), ['nova']);
});

test('seguiments: unió dels dos costats, respectant esborrats', () => {
  const f = (date, text) => ({ date, user: 'FF', text });
  const b = [card({ followups: [f('2026-01-01', 'a'), f('2026-01-02', 'b')] })];
  const l = [card({ followups: [f('2026-01-01', 'a'), f('2026-01-03', 'local')], updatedAt: '2026-01-03T00:00:00Z' })]; // ha esborrat «b»
  const s = [card({ followups: [f('2026-01-01', 'a'), f('2026-01-02', 'b'), f('2026-01-04', 'servidor')], updatedAt: '2026-01-04T00:00:00Z' })];
  const out = byId(mergeCardSets(b, l, s)).x;
  assert.deepEqual(out.followups.map((x) => x.text), ['a', 'local', 'servidor']);
});

test('sense base (primera sincronia): no es perd cap oferta', () => {
  const out = byId(mergeCardSets(null, [card({ id: 'l' })], [card({ id: 's' })]));
  assert.deepEqual(Object.keys(out).sort(), ['l', 's']);
});
