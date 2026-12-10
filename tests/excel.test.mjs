// Importació i exportació d'Excel (2026_Ofertes.xlsx) amb dades fictícies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './load-app.mjs';

const A = loadApp([
  'XI_FIELDS', 'XI_FIELD_HINTS', 'xiNormHint', 'xiDetectMapping', 'xiNormColValue', 'xiNormMotiuPerduda',
  'xiSplitPobCp', 'xiNormResp', 'xiCleanProx', 'xiToIsoDate', 'xiParseDate', 'xiParseMonth', 'xiParseNumber', 'xiMergeRaw',
  'xiTransformRow', 'genId', 'XE_COLS', 'xeReverseEstat', 'xeIsoToDate', 'xeProxToDate', 'xeCardToRow',
  'PROJECT_CODE_RE', 'extractProjectCode',
]);

const HEADERS = A.XE_COLS.map((c) => c.h);           // capçaleres reals del full «2026»
const MAP = A.xiDetectMapping(HEADERS);
const row = (o) => HEADERS.map((h) => o[h] ?? '');  // fila de l'Excel a partir de {capçalera: valor}
const imp = (o) => A.xiTransformRow(row(o), MAP).card;

test("l'export té 30 columnes", () => {
  assert.equal(A.XE_COLS.length, 30);
});

test("detecta les columnes del full «2026»", () => {
  const got = Object.fromEntries(Object.entries(MAP).map(([k, i]) => [k, HEADERS[i]]));
  assert.deepEqual(got, {
    nom: 'NOMBRE', client: 'Client', valor: 'Total Ofertado', col: 'ESTADO', estat_final: 'ESTADO Final',
    motiu_perdua: 'Motivo Pérdida', resp: 'Resp.', linia: 'Linea Negocio', linia_grup: 'Pett/LKN/TRR',
    zona: 'Zona', obra: 'TIPO_OBRA', producte: 'Producte', poblacio: 'POBLACIÓN -  C.Postal', any: 'AÑO',
    fecha_alta: 'FECHA ALTA', fecha_cierre: 'FECHA CIERRE', prox: 'PRÓXIMO CONTACTO', notes: 'Observacions/Seguiment',
  });
});

test('detecta capçaleres en català', () => {
  const h = ['ANY', 'DATA ALTA', 'NOM', 'Població - CP', 'Client', 'Responsable', 'ESTAT', 'ESTAT FINAL', 'DATA TANCAMENT', 'Import'];
  const m = A.xiDetectMapping(h);
  assert.deepEqual(
    { any: h[m.any], fecha_alta: h[m.fecha_alta], nom: h[m.nom], poblacio: h[m.poblacio], client: h[m.client],
      resp: h[m.resp], col: h[m.col], estat_final: h[m.estat_final], fecha_cierre: h[m.fecha_cierre], valor: h[m.valor] },
    { any: 'ANY', fecha_alta: 'DATA ALTA', nom: 'NOM', poblacio: 'Població - CP', client: 'Client',
      resp: 'Responsable', col: 'ESTAT', estat_final: 'ESTAT FINAL', fecha_cierre: 'DATA TANCAMENT', valor: 'Import' });
});

test('ESTADO Final mana per als estats terminals', () => {
  const cas = [
    ['Cerrada', 'Ganada', 'guanyada'], ['Cerrada', 'Perdida', 'perduda'], ['En curso', 'Ganada', 'guanyada'],
    ['Cerrada', 'No contabilizar', 'perduda'], ['', 'pdte OFERTAR!', 'pdte'], ['Adjudicada', '', 'adjudicada'],
    ['Caliente', '', 'caliente'], ['Inicial', '', 'inicial'], ['En curso', 'Ofertada', 'ofertada'],
    ['Proyecto', '', 'adjudicada'], ['Proyecto', 'Ofertada', 'ofertada'], ['Standby', '', 'ofertada'],
    ['Cerrada', '', 'perduda'],
  ];
  for (const [est, fin, esperat] of cas) assert.equal(A.xiNormColValue(est, fin), esperat, `${est} + ${fin}`);
});

test('responsable al codi base', () => {
  assert.equal(A.xiNormResp('MLL (LRB)'), 'MLL');
  assert.equal(A.xiNormResp('jft'), 'JFT');
  assert.equal(A.xiNormResp(''), '');
});

test('separa el codi postal de la població', () => {
  assert.deepEqual({ ...A.xiSplitPobCp('GIRONA 17001') }, { poblacio: 'GIRONA', cp: '17001' });
  assert.deepEqual({ ...A.xiSplitPobCp('Sant Cugat del Vallès, 08172') }, { poblacio: 'Sant Cugat del Vallès', cp: '08172' });
  assert.deepEqual({ ...A.xiSplitPobCp('LLEIDA') }, { poblacio: 'LLEIDA', cp: '' });
});

test('imports en format europeu i americà', () => {
  const cas = [['2.035', 2035], ['1.234,56', 1234.56], ['1,234.56', 1234.56], ['5.50', 5.5], ['12.500 €', 12500],
    ['1.234.567', 1234567], ['1234,5', 1234.5], ['', null], [1500, 1500]];
  for (const [v, esperat] of cas) assert.equal(A.xiParseNumber(v), esperat, String(v));
});

test('dates: dd/mm/aaaa, ISO, número de sèrie i any sol', () => {
  assert.equal(A.xiToIsoDate('15/01/2026'), '2026-01-15T00:00:00.000Z');
  assert.equal(A.xiToIsoDate('2026-01-15'), '2026-01-15T00:00:00.000Z');
  assert.equal(A.xiToIsoDate('46037'), '2026-01-15T00:00:00.000Z');
  assert.equal(A.xiToIsoDate('2025'), '2025-01-01T00:00:00.000Z');
  assert.equal(A.xiToIsoDate('standby'), null);
  assert.equal(A.xiCleanProx('-'), '');
  assert.equal(A.xiCleanProx('satndby'), '');
  assert.equal(A.xiCleanProx('2026-12-20'), '20/12/2026');
});

test('FECHA ALTA → createdAt i FECHA CIERRE → updatedAt (tancades)', () => {
  const c = imp({ NOMBRE: '0012138 Hospital', ESTADO: 'Cerrada', 'ESTADO Final': 'Ganada',
    'FECHA ALTA': '15/01/2026', 'FECHA CIERRE': '02/03/2026', 'AÑO': '2026' });
  assert.equal(c.col, 'guanyada');
  assert.equal(c.createdAt, '2026-01-15T00:00:00.000Z');
  assert.equal(c.updatedAt, '2026-03-02T00:00:00.000Z');
});

test('ofertes obertes: updatedAt = FECHA ALTA, mai «ara»', () => {
  const c = imp({ NOMBRE: 'Obra oberta', ESTADO: 'En curso', 'FECHA ALTA': '10/02/2026', 'FECHA CIERRE': '01/06/2026' });
  assert.equal(c.updatedAt, '2026-02-10T00:00:00.000Z');
  const s = imp({ NOMBRE: 'Sense dates', ESTADO: 'Inicial', 'AÑO': '2025' });
  assert.equal(s.createdAt, '2025-01-15T00:00:00.000Z');
});

test('motiu de pèrdua normalitzat, amb el text original com a nota', () => {
  const c = imp({ NOMBRE: 'X', ESTADO: 'Cerrada', 'ESTADO Final': 'Perdida', 'Motivo Pérdida': 'Precio muy alto' });
  assert.equal(c.motiuPerduda, 'Preu');
  assert.equal(c.motiuPerdudaNota, 'Precio muy alto');
});

test('fila sense nom: error, no targeta', () => {
  assert.ok(A.xiTransformRow(row({ Client: 'X' }), MAP).error);
});

const CARDS = [
  { id: 'a', col: 'guanyada', nom: '0012138 Hospital Girona', client: 'Instal·lacions X', valor: 12500.5, resp: 'MLL',
    zona: 'Catalunya', linia: 'PETT', linia_grup: 'PETT', producte: 'Vàlvules', obra: 'Hospital', estat: 'Cerrada',
    estat_final: 'Ganada', notes: 'nota', prox: '', cp: '17001', poblacio: 'GIRONA', any: 2026, mes: null,
    motiuPerduda: '', motiuPerdudaNota: '', createdAt: '2026-01-15T00:00:00.000Z', updatedAt: '2026-03-02T00:00:00.000Z' },
  { id: 'b', col: 'perduda', nom: '0012200 Hotel Sitges', client: 'Y SL', valor: 3000, resp: 'JFT', zona: '', linia: 'TRR',
    linia_grup: 'TRR', producte: '', obra: 'Hotel', estat: 'Cerrada', estat_final: 'Perdida', notes: '', prox: '', cp: '',
    poblacio: 'SITGES', any: 2026, mes: null, motiuPerduda: 'Preu', motiuPerdudaNota: '',
    createdAt: '2026-02-01T00:00:00.000Z', updatedAt: '2026-04-10T00:00:00.000Z' },
  { id: 'c', col: 'caliente', nom: 'Bloc vivendes Lleida', client: 'Z', valor: null, resp: 'FF', zona: '', linia: '',
    linia_grup: '', producte: '', obra: '', estat: '', estat_final: '', notes: '', prox: '20/12/2026', cp: '',
    poblacio: '', any: 2026, mes: null, motiuPerduda: '', motiuPerdudaNota: '',
    createdAt: '2026-05-05T00:00:00.000Z', updatedAt: '2026-05-05T00:00:00.000Z' },
];
const exportImport = (c) => {
  const r = A.xeCardToRow(c);
  return { ...A.xiTransformRow(A.XE_COLS.map((x) => r[x.key]), MAP).card, id: c.id };
};
const sense = (c, ...keys) => Object.fromEntries(Object.entries(c).filter(([k]) => !keys.includes(k)));

test('round-trip export → import no canvia res', () => {
  for (const c of CARDS) {
    const back = exportImport(c);
    // Una targeta feta a mà (sense ESTADO original) rep el text d'ESTADO a la primera exportació.
    const ignora = c.estat ? [] : ['estat', 'estat_final'];
    for (const k of Object.keys(c)) if (!ignora.includes(k)) assert.deepEqual(back[k], c[k], `${c.id}.${k}`);
  }
});

test('round-trip repetit: després del primer, és estable', () => {
  for (const c of CARDS) {
    const un = exportImport(c), dos = exportImport(un);
    assert.deepEqual(sense(dos, 'colHistory', 'followups', 'order'), sense(un, 'colHistory', 'followups', 'order'), c.id);
  }
});

test("l'export torna el codi de projecte i ESTADO coherent amb la columna", () => {
  assert.equal(A.xeCardToRow(CARDS[0]).codigo, '0012138');
  assert.deepEqual([...A.xeReverseEstat({ col: 'ofertada' })], ['En curso', 'Ofertada']);
  // Si la targeta s'ha mogut, l'ESTADO original ja no val i es regenera
  assert.deepEqual([...A.xeReverseEstat({ col: 'guanyada', estat: 'En curso', estat_final: 'Ofertada' })], ['Cerrada', 'Ganada']);
});

test('import amb separador de milers: es fa servir el número de la cel·la', () => {
  const shown = [['Total Ofertado', 'CP', 'Obra'], ['26,900 €', '08001', 'Bloc 1, escala A'], ['1,234.50 €', '', '4,000 €']];
  const raw   = [['Total Ofertado', 'CP', 'Obra'], [26900, 8001, 'Bloc 1, escala A'], [1234.5, '', '4,000 €']];
  const out = A.xiMergeRaw(shown, raw);
  assert.deepEqual(out[1], [26900, '08001', 'Bloc 1, escala A']);
  assert.equal(out[2][0], 1234.5);
  assert.equal(out[2][2], '4,000 €');   // text escrit a mà: no es toca
  assert.equal(A.xiParseNumber(String(out[1][0])), 26900);
});
