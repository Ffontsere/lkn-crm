// Worker lkn-crm amb un KV i un Durable Object simulats (sense Cloudflare ni xarxa).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker, { PipelineStore } from '../worker/worker.js';

// Tokens inventats només per a les proves.
const TOK = { FF: 'prova-ff-0000000000', MLL: 'prova-mll-000000000' };

class FakeKV {
  constructor() { this.m = new Map(); }
  async get(k, type) { const e = this.m.get(k); if (!e) return null; return type === 'json' ? JSON.parse(e.v) : e.v; }
  async put(k, v, opts = {}) { this.m.set(k, { v, metadata: opts.metadata }); }
  async delete(k) { this.m.delete(k); }
  async list({ prefix = '' } = {}) {
    return { list_complete: true, keys: [...this.m].filter(([k]) => k.startsWith(prefix)).map(([name, e]) => ({ name, metadata: e.metadata })) };
  }
}
class FakeStorage {
  constructor() { this.m = new Map(); }
  async get(k) { return Array.isArray(k) ? new Map(k.filter((x) => this.m.has(x)).map((x) => [x, this.m.get(x)])) : this.m.get(k); }
  async put(entries) { for (const [k, v] of Object.entries(entries)) this.m.set(k, structuredClone(v)); }
  async delete(keys) { for (const k of [].concat(keys)) this.m.delete(k); }
}

function setup({ durable = true, extra = {} } = {}) {
  const env = { LKN_DATA: new FakeKV(), USER_TOKENS: JSON.stringify(TOK), ALLOW_LEGACY: '0', ...extra };
  if (durable) {
    const store = new PipelineStore({ storage: new FakeStorage() }, env);
    env.CRM_STORE = { idFromName: () => 'main', get: () => ({ fetch: (url, init) => store.fetch(new Request(url, init)) }) };
  }
  const call = async (method, path, { user = 'FF', body, token } = {}) => {
    const headers = { Origin: 'https://ffontsere.github.io' };
    if (user || token) headers.Authorization = `Bearer ${token ?? TOK[user]}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await worker.fetch(new Request('https://lkn-crm.test' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env);
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  return { env, call };
}
const oferta = (id, o = {}) => ({ id, col: 'inicial', nom: 'Obra ' + id, valor: 1000, resp: 'FF', ...o });

for (const durable of [true, false]) {
  const modo = durable ? 'Durable Object' : 'només KV';

  test(`[${modo}] sense token o amb un token dolent: 401`, async () => {
    const { call } = setup({ durable });
    assert.equal((await call('GET', '/crm-pipeline', { user: null })).status, 401);
    assert.equal((await call('GET', '/crm-pipeline', { token: 'dolent' })).status, 401);
  });

  test(`[${modo}] PUT amb la versió correcta desa i puja la versió`, async () => {
    const { call } = setup({ durable });
    const g = await call('GET', '/crm-pipeline');
    assert.equal(g.status, 200);
    assert.equal(g.body.version, 0);
    const p = await call('PUT', '/crm-pipeline', { body: { cards: [oferta('a')], expectedVersion: 0 } });
    assert.equal(p.status, 200);
    assert.equal(p.body.version, 1);
    const g2 = await call('GET', '/crm-pipeline', { user: 'MLL' });
    assert.equal(g2.body.version, 1);
    assert.equal(g2.body.cards[0].updatedBy, 'FF');
    assert.equal(g2.body.user, 'MLL');
  });

  test(`[${modo}] PUT amb una versió vella: 409 amb les dades del servidor`, async () => {
    const { call } = setup({ durable });
    await call('PUT', '/crm-pipeline', { body: { cards: [oferta('a')], expectedVersion: 0 } });
    const p = await call('PUT', '/crm-pipeline', { user: 'MLL', body: { cards: [oferta('b')], expectedVersion: 0 } });
    assert.equal(p.status, 409);
    assert.equal(p.body.serverVersion, 1);
    assert.deepEqual(p.body.serverCards.map((c) => c.id), ['a']);
  });

  test(`[${modo}] PUT sense cards: 400`, async () => {
    const { call } = setup({ durable });
    assert.equal((await call('PUT', '/crm-pipeline', { body: { expectedVersion: 0 } })).status, 400);
  });

  test(`[${modo}] només es marca l'autor de les ofertes que canvien`, async () => {
    const { call } = setup({ durable });
    await call('PUT', '/crm-pipeline', { body: { cards: [oferta('a'), oferta('b')], expectedVersion: 0 } });
    const { body } = await call('GET', '/crm-pipeline', { user: 'MLL' });
    const cards = body.cards.map((c) => (c.id === 'b' ? { ...c, valor: 9 } : c));
    await call('PUT', '/crm-pipeline', { user: 'MLL', body: { cards, expectedVersion: 1 } });
    const fin = (await call('GET', '/crm-pipeline')).body.cards;
    assert.equal(fin.find((c) => c.id === 'a').updatedBy, 'FF');
    assert.equal(fin.find((c) => c.id === 'b').updatedBy, 'MLL');
  });

  test(`[${modo}] registre de canvis i còpia automàtica abans de sobreescriure`, async () => {
    const { call, env } = setup({ durable });
    await call('PUT', '/crm-pipeline', { body: { cards: [oferta('a')], expectedVersion: 0 } });
    await call('PUT', '/crm-pipeline', { body: { cards: [oferta('b')], expectedVersion: 1 } });
    const audit = (await call('GET', '/crm-pipeline/audit?days=1')).body.entries;
    assert.equal(audit.length, 2);
    assert.deepEqual(audit.find((e) => e.v === 2).n, { added: 1, changed: 0, removed: 1 });
    const backups = (await call('GET', '/crm-pipeline/backups')).body.backups;
    assert.equal(backups.length, 1, 'una còpia (de la versió 1) abans del segon desat');
    assert.equal(backups[0].count, 1);
    // El KV conserva el format antic (array d'ofertes) per a les còpies i el resum
    assert.deepEqual(JSON.parse(env.LKN_DATA.m.get('crm-pipeline').v).map((c) => c.id), ['b']);
  });
}

test('[Durable Object] dos desats simultanis amb la mateixa versió: un guanya i l’altre rep 409', async () => {
  const { call } = setup();
  await call('PUT', '/crm-pipeline', { body: { cards: [oferta('a')], expectedVersion: 0 } });
  const [r1, r2] = await Promise.all([
    call('PUT', '/crm-pipeline', { user: 'FF', body: { cards: [oferta('a', { valor: 1 })], expectedVersion: 1 } }),
    call('PUT', '/crm-pipeline', { user: 'MLL', body: { cards: [oferta('a', { valor: 2 })], expectedVersion: 1 } }),
  ]);
  assert.deepEqual([r1.status, r2.status].sort(), [200, 409]);
  assert.equal((await call('GET', '/crm-pipeline')).body.version, 2);
});

test('token antic: només val mentre ALLOW_LEGACY no sigui "0"', async () => {
  const legacy = 'prova-legacy-00000000';
  const on = setup({ extra: { ALLOW_LEGACY: '1', CRM_AUTH_TOKEN: legacy } });
  assert.equal((await on.call('GET', '/crm-pipeline/whoami', { user: null, token: legacy })).body.legacy, true);
  const off = setup({ extra: { CRM_AUTH_TOKEN: legacy } });
  assert.equal((await off.call('GET', '/crm-pipeline/whoami', { user: null, token: legacy })).status, 401);
});

test('paràmetres compartits: es fusionen i es marca qui els ha canviat', async () => {
  const { call } = setup();
  await call('PUT', '/crm-pipeline/settings', { body: { settings: { probs: { inicial: 15 } } } });
  await call('PUT', '/crm-pipeline/settings', { user: 'MLL', body: { settings: { altre: 1 } } });
  const s = (await call('GET', '/crm-pipeline/settings')).body.settings;
  assert.deepEqual(s.probs, { inicial: 15 });
  assert.equal(s.altre, 1);
  assert.equal(s._updatedBy, 'MLL');
});

test("còpies: només es pot llegir o esborrar una clau de còpia", async () => {
  const { call } = setup();
  assert.equal((await call('GET', '/crm-pipeline/backup/crm-pipeline')).status, 400);
  assert.equal((await call('DELETE', '/crm-pipeline/backup/crm-settings')).status, 400);
  assert.equal((await call('POST', '/crm-pipeline/backup')).status, 404, 'sense dades no hi ha còpia');
  await call('PUT', '/crm-pipeline', { body: { cards: [oferta('a')], expectedVersion: 0 } });
  const b = await call('POST', '/crm-pipeline/backup');
  assert.equal(b.status, 201);
  const r = await call('GET', '/crm-pipeline/backup/' + encodeURIComponent(b.body.key));
  assert.deepEqual(r.body.cards.map((c) => c.id), ['a']);
});

test('còpies: només BACKUP_ADMINS (per defecte FF) les pot esborrar; el token antic tampoc', async () => {
  const { call } = setup({ extra: { ALLOW_LEGACY: '1', CRM_AUTH_TOKEN: 'prova-antic-0000000' } });
  await call('PUT', '/crm-pipeline', { body: { cards: [oferta('a')], expectedVersion: 0 } });
  const key = encodeURIComponent((await call('POST', '/crm-pipeline/backup')).body.key);
  assert.equal((await call('DELETE', '/crm-pipeline/backup/' + key, { user: 'MLL' })).status, 403);
  assert.equal((await call('DELETE', '/crm-pipeline/backup/' + key, { token: 'prova-antic-0000000' })).status, 403);
  assert.equal((await call('GET', '/crm-pipeline/backup/' + key, { user: 'MLL' })).status, 200, 'llegir sí que pot');
  assert.equal((await call('DELETE', '/crm-pipeline/backup/' + key)).status, 200);
  const { call: call2 } = setup({ extra: { BACKUP_ADMINS: 'FF, mll' } });
  await call2('PUT', '/crm-pipeline', { body: { cards: [oferta('a')], expectedVersion: 0 } });
  const k2 = encodeURIComponent((await call2('POST', '/crm-pipeline/backup')).body.key);
  assert.equal((await call2('DELETE', '/crm-pipeline/backup/' + k2, { user: 'MLL' })).status, 200);
});

test('buidar: un desat que treu la meitat o més de les ofertes sempre deixa còpia abans', async () => {
  const { call } = setup();
  const deu = Array.from({ length: 10 }, (_, i) => oferta('o' + i));
  await call('PUT', '/crm-pipeline', { body: { cards: deu, expectedVersion: 0 } });
  await call('PUT', '/crm-pipeline', { body: { cards: deu, expectedVersion: 1 } }); // còpia automàtica (v1)
  await call('PUT', '/crm-pipeline', { user: 'MLL', body: { cards: deu.slice(0, 6).concat(oferta('n1'), oferta('n2'), oferta('n3'), oferta('n4')), expectedVersion: 2 } }); // treu 4 de 10: sense còpia (<6 h)
  assert.equal((await call('GET', '/crm-pipeline/backups')).body.backups.length, 1);
  const p = await call('PUT', '/crm-pipeline', { user: 'MLL', body: { cards: deu.slice(0, 4), expectedVersion: 3 } }); // treu 6 de 10
  assert.equal(p.status, 200, 'no es bloqueja: restaurar i importar han de continuar funcionant');
  const bk = (await call('GET', '/crm-pipeline/backups')).body.backups;
  assert.equal(bk.length, 2);
  const buidar = bk.find((b) => b.label.startsWith('abans de buidar'));
  assert.equal(buidar && buidar.label, 'abans de buidar v3 (MLL)');
  assert.equal(buidar.count, 10);
});

test('rotació: les còpies «nit» i «abans de buidar» dels últims 7 dies no s\'esborren', async () => {
  const { call, env } = setup({ extra: { MAX_BACKUPS: '3' } });
  const ago = (d) => new Date(Date.now() - d * 86400000).toISOString();
  const put = (name, label, createdAt) => env.LKN_DATA.put('crm-backup-' + name, '[]', { metadata: { createdAt, count: 1, label } });
  await put('a-nit-vella', 'nit', ago(9));
  await put('b-nit', 'nit', ago(2));
  await put('c-buidar', 'abans de buidar v5 (MLL)', ago(1));
  for (let i = 0; i < 5; i++) await put('d-manual' + i, 'manual MLL', ago(0.5 - i / 100));
  await call('PUT', '/crm-pipeline', { body: { cards: [oferta('a')], expectedVersion: 0 } });
  await call('POST', '/crm-pipeline/backup');
  const keys = (await call('GET', '/crm-pipeline/backups')).body.backups.map((b) => b.key).sort();
  assert.ok(keys.includes('crm-backup-b-nit') && keys.includes('crm-backup-c-buidar'), keys.join());
  assert.ok(!keys.includes('crm-backup-a-nit-vella'));
  assert.equal(keys.length, 5, '3 de les més noves + 2 protegides');
});

test('CORS: només ffontsere.github.io i localhost', async () => {
  const { env } = setup();
  const pre = (origin) => worker.fetch(new Request('https://lkn-crm.test/crm-pipeline', { method: 'OPTIONS', headers: { Origin: origin } }), env);
  assert.equal((await pre('https://ffontsere.github.io')).headers.get('Access-Control-Allow-Origin'), 'https://ffontsere.github.io');
  assert.equal((await pre('http://localhost:8080')).headers.get('Access-Control-Allow-Origin'), 'http://localhost:8080');
  assert.equal((await pre('https://dolent.example')).headers.get('Access-Control-Allow-Origin'), 'https://ffontsere.github.io');
});

test('resum diari (vista prèvia): vençuts i per avui del responsable', async () => {
  const { call } = setup({ extra: { DIGEST_RECIPIENTS: JSON.stringify({ FF: 'ff@example.com' }) } });
  const avui = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Madrid' }).format(new Date()); // dd/mm/aaaa
  await call('PUT', '/crm-pipeline', { body: { expectedVersion: 0, cards: [
    oferta('a', { prox: '01/01/2020' }), oferta('b', { prox: avui }), oferta('c', { prox: '01/01/2020', resp: 'MLL' }),
    oferta('d', { prox: '01/01/2020', col: 'guanyada' }),
  ] } });
  const r = await call('GET', '/crm-pipeline/digest/preview');
  assert.equal(r.status, 200);
  assert.equal(r.body.counts.overdue, 1);
  assert.equal(r.body.counts.today, 1);
});
