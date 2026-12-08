# Pipeline CRM LKN

App Kanban d'ofertes HVAC de LKN Sistemes. Un sol `index.html` (HTML + CSS + JS, sense build) publicat amb GitHub Pages a https://ffontsere.github.io/lkn-crm/, i un Worker de Cloudflare a `worker/` (`lkn-crm.ffontsere.workers.dev`, KV `LKN_DATA`, Durable Object `PipelineStore`). Usuaris: FF (Francesc), MLL i JFT.

**Idioma:** respon sempre en català, curt i directe. La interfície és en català.

## Estructura

- `index.html`: tota l'app. `demo.html` i `?demo`: mode demo amb ofertes fictícies (fes-lo servir per provar; mai dades reals).
- `sw.js`: service worker. Puja `CACHE` (`lkn-crm-vN`) a cada canvi de fitxers servits.
- `worker/worker.js` + `worker/wrangler.toml`: API amb `Authorization: Bearer <token>` (un token per persona a `USER_TOKENS`), còpia nocturna, registre de canvis, resum diari per correu. Els endpoints i les variables estan documentats a la capçalera de `worker.js`.

## Regles que no es poden trencar

- Infraestructura LKN: prefix `lkn-` i KV `LKN_DATA`. Mai `ff-` ni `FF_DATA`.
- **Cap token ni secret al codi, als commits, als missatges ni a la consola.** El repo és públic. Els secrets es posen a Cloudflare (`wrangler secret put`) i els escriu Francesc.
- Etapes, en aquest ordre: Pdt. Ofertar → Inicial → Oferta enviada → Caliente → Adjudicada → Guanyada → Perduda.
- Importació de `2026_Ofertes.xlsx` (full «2026»):
  - `ESTADO Final` mana per als estats terminals: `Cerrada` + `Ganada` → Guanyada, `Cerrada` + `Perdida` → Perduda.
  - `FECHA ALTA` → `createdAt` (visible dd/mm/aaaa); `FECHA CIERRE` → `updatedAt`; timestamps en ISO complet.
  - Responsables al codi base («MLL (LRB)» → «MLL»). Codi postal separat de la població. Altes manuals amb seqüència N-0001.
  - Capçaleres en català o castellà.
- Export `.xlsx`: 30 columnes, capçaleres teal, autofiltre i fila 1 fixada. Un round-trip import → export → import no pot canviar res.
- Desat amb control de versió: `PUT` amb `expectedVersion` i 409 si no quadra. No ho treguis.
- Canvi mínim i dirigit: davant d'un error, causa arrel i arreglar aquell punt. No reescriure mòduls sencers.

## Com fer un canvi

Ganxos de Claude Code (`.claude/settings.json` + `.claude/hooks/`): aturen commits a `main` i commits amb secrets, passen `node --check` a cada edició, executen `npm test` quan es toca `index.html` o `worker/` i recorden pujar `CACHE` a `sw.js`.

1. Treballa en una branca, mai directament a `main`. Mostra el diff abans del commit.
2. Valida:
   - Extreu cada `<script>` d'`index.html` i passa-hi `node --check`; `node --check worker/worker.js`.
   - `npm test` (cal `npm install` la primera vegada) ha d'acabar amb 0 errors. Cobreix la importació i l'exportació d'Excel (detecció de capçaleres, estats, dates, imports, round-trip), la fusió local ↔ servidor i el Worker (autenticació, 409, desats simultanis, còpies, registre, resum). GitHub Actions («Proves») les repeteix a cada push.
   - Funció nova o tocada: afegeix-ne el cas a `tests/` (`tests/load-app.mjs` carrega funcions d'`index.html` pel nom, sense DOM).
   - Si toca import/export o càlculs: compara recomptes per etapa i per responsable abans i després. L'Excel real no és al repo: demana'l o fes servir dades fictícies.
3. Puja `CACHE` a `sw.js` si canvien fitxers servits.
4. Obre una PR amb un resum curt: què canvia i què ha de provar Francesc.
5. Worker: no despleguis (`wrangler deploy`) sense que Francesc ho aprovi. Digues exactament què cal desplegar i quins secrets o variables calen.

## Pendent conegut

- Quan FF, MLL i JFT entrin tots amb el seu token: `ALLOW_LEGACY=0` i esborrar el secret `CRM_AUTH_TOKEN`.
- `index.html` pesa uns 760 KB: treure'n les imatges o dades incrustades a fitxers a part.
- La capçalera catalana «Import» no es detecta com a valor (`XI_FIELD_HINTS.valor` només té «importe»).
