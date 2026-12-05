/**
 * Pipeline CRM LKN — Cloudflare Worker (v3)
 *
 * Novetats respecte a la versió anterior:
 *  - Un token per persona (secret USER_TOKENS). El servidor sap qui fa cada canvi
 *    i ho escriu a cada oferta (updatedBy) i al registre de canvis.
 *  - Còpia automàtica cada nit (Cron Trigger). Es guarden les 30 últimes.
 *  - Paràmetres compartits per a tot l'equip (p. ex. probabilitats per fase).
 *  - Mateixes claus de KV que la versió anterior ("crm-pipeline", "crm-pipeline-meta",
 *    "crm-backup-…"): no cal migrar res i es pot tornar a la versió antiga en qualsevol moment.
 *  - A més de la còpia de cada nit, fa una còpia automàtica abans de desar si l'última
 *    té més de 6 hores (abans se'n feia una a cada desat i només se'n guardaven 10).
 *
 * Endpoints (tots amb "Authorization: Bearer <token>"):
 *   GET    /crm-pipeline                → {cards, version, updatedAt, user}
 *   PUT    /crm-pipeline                → body {cards, expectedVersion}; 409 si la versió no quadra
 *   GET    /crm-pipeline/whoami         → {user}
 *   GET    /crm-pipeline/settings       → {settings}
 *   PUT    /crm-pipeline/settings       → body {settings}
 *   GET    /crm-pipeline/backups        → {backups:[{key, createdAt, count, version, by}]}
 *   POST   /crm-pipeline/backup         → crea còpia ara
 *   GET    /crm-pipeline/backup/:key    → {cards, version, createdAt}
 *   DELETE /crm-pipeline/backup/:key
 *   GET    /crm-pipeline/audit?days=7   → {entries:[...]}
 *
 * Variables / secrets:
 *   USER_TOKENS      (secret) JSON {"FF":"token…","MLL":"token…",…}
 *   CRM_AUTH_TOKEN   (secret, opcional) token antic compartit; funciona mentre ALLOW_LEGACY != "0"
 *   ALLOW_LEGACY     "1" per defecte. Posa "0" quan tothom tingui el seu token.
 *   ALLOWED_ORIGINS  per defecte "https://ffontsere.github.io"
 *   MAX_BACKUPS      per defecte 30
 * Binding KV: LKN_DATA (el mateix que ja tenies). Secret CRM_AUTH_TOKEN: el mateix.
 */

const DATA_KEY = "crm-pipeline";          // array d'ofertes (igual que la versió anterior)
const META_KEY = "crm-pipeline-meta";     // {version, updatedAt, lastBackupAt}
const SETTINGS_KEY = "crm-settings";
const BACKUP_PREFIX = "crm-backup-";
const AUDIT_PREFIX = "crm-audit-";
const AUTO_BACKUP_MS = 6 * 60 * 60 * 1000;
const AUDIT_TTL = 60 * 60 * 24 * 90; // 90 dies

// ── Utilitats ────────────────────────────────────────────────────────────
function getKV(env) {
  if (env.LKN_DATA) return env.LKN_DATA;
  for (const v of Object.values(env)) {
    if (v && typeof v.get === "function" && typeof v.put === "function" && typeof v.list === "function") return v;
  }
  throw new Error("No hi ha cap KV vinculat al Worker");
}

function corsHeaders(env, req) {
  const allowed = (env.ALLOWED_ORIGINS || "https://ffontsere.github.io").split(",").map(s => s.trim());
  const origin = req.headers.get("Origin") || "";
  const ok = allowed.includes("*") || allowed.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  return {
    "Access-Control-Allow-Origin": ok ? origin || allowed[0] : allowed[0],
    "Access-Control-Allow-Methods": "GET, PUT, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

function json(data, status, cors) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...cors },
  });
}

// Comparació de cadenes en temps constant
function safeEqual(a, b) {
  a = String(a || ""); b = String(b || "");
  if (!a || !b || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

function authenticate(req, env) {
  const h = req.headers.get("Authorization") || "";
  const token = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
  if (!token) return null;
  let tokens = {};
  try { tokens = JSON.parse(env.USER_TOKENS || "{}"); } catch {}
  for (const [user, t] of Object.entries(tokens)) {
    if (safeEqual(token, t)) return { user, legacy: false };
  }
  if (env.ALLOW_LEGACY !== "0" && env.CRM_AUTH_TOKEN && safeEqual(token, env.CRM_AUTH_TOKEN)) {
    return { user: "", legacy: true };
  }
  return null;
}

function stableStr(v) {
  if (Array.isArray(v)) return "[" + v.map(stableStr).join(",") + "]";
  if (v && typeof v === "object")
    return "{" + Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => JSON.stringify(k) + ":" + stableStr(v[k])).join(",") + "}";
  return JSON.stringify(v === undefined ? null : v);
}
const cardSig = c => { const { updatedBy, ...rest } = c || {}; return stableStr(rest); };

// ── Dades ────────────────────────────────────────────────────────────────
async function loadMeta(kv) {
  return (await kv.get(META_KEY, "json")) || { version: 0, updatedAt: null };
}
async function loadData(kv) {
  const raw = await kv.get(DATA_KEY, "json");
  const meta = await loadMeta(kv);
  const cards = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.cards) ? raw.cards : []);
  return { cards, version: Number(meta.version) || 0, updatedAt: meta.updatedAt || null, meta };
}

async function appendAudit(kv, entry) {
  const key = AUDIT_PREFIX + entry.t.slice(0, 10);
  const list = (await kv.get(key, "json")) || [];
  list.push(entry);
  await kv.put(key, JSON.stringify(list.slice(-500)), { expirationTtl: AUDIT_TTL });
}

// ── Còpies ───────────────────────────────────────────────────────────────
async function createBackup(kv, env, by) {
  const data = await loadData(kv);
  if (!data.cards.length) return null;
  const createdAt = new Date().toISOString();
  const key = BACKUP_PREFIX + createdAt.replace(/[:.]/g, "-");
  const meta = { createdAt, count: data.cards.length, version: data.version, label: by || "" };
  // Mateix format que la versió anterior: el valor és l'array d'ofertes
  await kv.put(key, JSON.stringify(data.cards), { metadata: meta });
  await pruneBackups(kv, env);
  return { key, ...meta };
}

async function listBackups(kv) {
  const out = [];
  let cursor;
  do {
    const page = await kv.list({ prefix: BACKUP_PREFIX, cursor });
    cursor = page.list_complete ? undefined : page.cursor;
    page.keys.forEach(k => out.push({ key: k.name, createdAt: null, count: null, ...(k.metadata || {}) }));
  } while (cursor);
  return out.sort((a, b) => String(b.createdAt || b.key).localeCompare(String(a.createdAt || a.key)));
}

async function pruneBackups(kv, env) {
  const max = Number(env.MAX_BACKUPS) || 30;
  const all = await listBackups(kv);
  for (const b of all.slice(max)) await kv.delete(b.key);
}

// ── Router ───────────────────────────────────────────────────────────────
async function handle(req, env) {
  const cors = corsHeaders(env, req);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "");
  if (!path.startsWith("/crm-pipeline")) return json({ error: "Not found" }, 404, cors);

  const auth = authenticate(req, env);
  if (!auth) return json({ error: "No autoritzat" }, 401, cors);
  const kv = getKV(env);
  const sub = path.slice("/crm-pipeline".length);

  // GET/PUT dades
  if (sub === "") {
    if (req.method === "GET") {
      const d = await loadData(kv);
      return json({ cards: d.cards, version: d.version, updatedAt: d.updatedAt, user: auth.user }, 200, cors);
    }
    if (req.method === "PUT") {
      let body;
      try { body = await req.json(); } catch { return json({ error: "JSON invàlid" }, 400, cors); }
      if (!body || !Array.isArray(body.cards)) return json({ error: "Falta 'cards'" }, 400, cors);
      const cur = await loadData(kv);
      if (Number(body.expectedVersion) !== Number(cur.version)) {
        return json({ error: "Conflict", serverCards: cur.cards, serverVersion: cur.version, serverUpdatedAt: cur.updatedAt }, 409, cors);
      }
      // Qui ha canviat què: el servidor marca l'autor real de cada oferta tocada
      const prev = new Map(cur.cards.map(c => [c.id, cardSig(c)]));
      const nextIds = new Set();
      const changed = [], added = [];
      const cards = body.cards.map(c => {
        if (!c || !c.id) return c;
        nextIds.add(c.id);
        const before = prev.get(c.id);
        if (before === undefined) added.push(c.id);
        else if (before !== cardSig(c)) changed.push(c.id);
        else return c;
        return auth.user ? { ...c, updatedBy: auth.user } : c;
      });
      const removed = cur.cards.filter(c => c && c.id && !nextIds.has(c.id)).map(c => c.id);
      const updatedAt = new Date().toISOString();
      const version = Number(cur.version) + 1;
      let lastBackupAt = cur.meta.lastBackupAt || null;
      if (cur.cards.length && (!lastBackupAt || Date.now() - new Date(lastBackupAt).getTime() > AUTO_BACKUP_MS)) {
        await createBackup(kv, env, "auto-v" + cur.version);
        lastBackupAt = updatedAt;
      }
      await kv.put(DATA_KEY, JSON.stringify(cards));
      await kv.put(META_KEY, JSON.stringify({ version, updatedAt, lastBackupAt }));
      if (added.length || changed.length || removed.length) {
        await appendAudit(kv, {
          t: updatedAt, user: auth.user || "(token antic)", v: version,
          added: added.slice(0, 50), changed: changed.slice(0, 50), removed: removed.slice(0, 50),
          n: { added: added.length, changed: changed.length, removed: removed.length },
        });
      }
      return json({ version, updatedAt }, 200, cors);
    }
  }

  if (sub === "/whoami" && req.method === "GET") return json({ user: auth.user, legacy: auth.legacy }, 200, cors);

  if (sub === "/settings") {
    if (req.method === "GET") return json({ settings: (await kv.get(SETTINGS_KEY, "json")) || {} }, 200, cors);
    if (req.method === "PUT") {
      let body;
      try { body = await req.json(); } catch { return json({ error: "JSON invàlid" }, 400, cors); }
      const cur = (await kv.get(SETTINGS_KEY, "json")) || {};
      const next = { ...cur, ...(body && body.settings || {}), _updatedAt: new Date().toISOString(), _updatedBy: auth.user };
      await kv.put(SETTINGS_KEY, JSON.stringify(next));
      return json({ settings: next }, 200, cors);
    }
  }

  if (sub === "/backups" && req.method === "GET") return json({ backups: await listBackups(kv), max: Number(env.MAX_BACKUPS) || 30 }, 200, cors);
  if (sub === "/backup" && req.method === "POST") {
    const r = await createBackup(kv, env, "manual " + (auth.user || ""));
    return r ? json(r, 201, cors) : json({ error: "No hi ha dades per fer còpia" }, 404, cors);
  }

  const m = sub.match(/^\/backup\/(.+)$/);
  if (m) {
    const key = decodeURIComponent(m[1]);
    if (!key.startsWith(BACKUP_PREFIX)) return json({ error: "Clau no vàlida" }, 400, cors);
    if (req.method === "GET") {
      const b = await kv.get(key, "json");
      if (!b) return json({ error: "No existeix" }, 404, cors);
      const page = await kv.list({ prefix: key });
      const meta = (page.keys[0] && page.keys[0].metadata) || {};
      return json({ key, ...meta, cards: Array.isArray(b) ? b : (b.cards || []) }, 200, cors);
    }
    if (req.method === "DELETE") { await kv.delete(key); return json({ ok: true, deleted: key }, 200, cors); }
  }

  if (sub === "/audit" && req.method === "GET") {
    const days = Math.min(Number(url.searchParams.get("days")) || 7, 90);
    const entries = [];
    for (let i = 0; i < days; i++) {
      const day = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
      const list = await kv.get(AUDIT_PREFIX + day, "json");
      if (list) entries.push(...list);
    }
    return json({ entries: entries.sort((a, b) => String(b.t).localeCompare(String(a.t))) }, 200, cors);
  }

  return json({ error: "Not found" }, 404, cors);
}

export default {
  async fetch(req, env) {
    try { return await handle(req, env); }
    catch (err) { return json({ error: String(err && err.message || err) }, 500, corsHeaders(env, req)); }
  },
  // Cron Trigger: còpia automàtica cada nit
  async scheduled(event, env, ctx) {
    ctx.waitUntil(createBackup(getKV(env), env, "nit"));
  },
};
