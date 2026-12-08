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
 *
 * Resum diari per correu (dilluns a divendres, 7:30 hora de Madrid):
 *   DIGEST_RECIPIENTS  JSON {"MLL":"correu1","JFT":"correu2","FF":"correu3"}
 *   DIGEST_FROM        remitent (ha de ser d'un domini verificat a Cloudflare Email Service o a Brevo)
 *   DIGEST_FROM_NAME   opcional, per defecte "Pipeline LKN"
 *   DIGEST_MANAGER     qui rep, a més, el resum de l'equip (per defecte FF)
 *   DIGEST_ENABLED     "0" per aturar els enviaments
 *   APP_URL            adreça de l'aplicació (per defecte https://ffontsere.github.io/lkn-crm/)
 *   Enviament: binding "EMAIL" (Cloudflare Email Service) o secret BREVO_API_KEY.
 *   Activadors Cron: "0 2 * * *" (còpia), "30 5 * * 1-5" i "30 6 * * 1-5" (resum).
 *   Proves: POST /crm-pipeline/digest/send  ·  GET /crm-pipeline/digest/preview?format=html
 *   MAX_BACKUPS      per defecte 30
 *   BACKUP_ADMINS    qui pot esborrar còpies (llista separada per comes), per defecte "FF".
 *                    Amb un sol token (o el token antic) no es poden esborrar còpies i buidar les dades.
 * Binding KV: LKN_DATA (el mateix que ja tenies). Secret CRM_AUTH_TOKEN: el mateix.
 * Durable Object CRM_STORE (classe PipelineStore): font de veritat de les ofertes, perquè
 *   dos desats simultanis no es puguin trepitjar. Configuració a wrangler.toml. Si no hi és,
 *   el Worker funciona com abans (només KV). GET /crm-pipeline/whoami diu quin fa servir.
 */

const DATA_KEY = "crm-pipeline";          // array d'ofertes (igual que la versió anterior)
const META_KEY = "crm-pipeline-meta";     // {version, updatedAt, lastBackupAt}
const SETTINGS_KEY = "crm-settings";
const BACKUP_PREFIX = "crm-backup-";
const AUDIT_PREFIX = "crm-audit-";
const AUTO_BACKUP_MS = 6 * 60 * 60 * 1000;
const AUDIT_TTL = 60 * 60 * 24 * 90; // 90 dies
// Un desat que treu la meitat o més de les ofertes (amb ≥ SHRINK_MIN) fa sempre una còpia abans,
// i les còpies "nit" i "abans de buidar" dels últims PROTECT_DAYS no les esborra la rotació.
const SHRINK_MIN = 10;
const SHRINK_LABEL = "abans de buidar";
const PROTECT_DAYS = 7;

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
async function createBackup(kv, env, by, data) {
  data = data || await loadData(kv);
  if (!data.cards.length) return null;
  const createdAt = new Date().toISOString();
  let key = BACKUP_PREFIX + createdAt.replace(/[:.]/g, "-");
  // Dues còpies en el mateix mil·lisegon no es poden trepitjar (p. ex. «abans de buidar» + manual)
  if (await kv.get(key)) key += "-" + crypto.randomUUID().slice(0, 8);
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

function isProtectedBackup(b, now) {
  const label = String(b.label || "");
  if (label !== "nit" && !label.startsWith(SHRINK_LABEL)) return false;
  const t = new Date(b.createdAt).getTime();
  return Number.isFinite(t) && now - t < PROTECT_DAYS * 86400000;
}

async function pruneBackups(kv, env) {
  const max = Number(env.MAX_BACKUPS) || 30;
  const all = await listBackups(kv);
  const now = Date.now();
  for (const b of all.slice(max)) if (!isProtectedBackup(b, now)) await kv.delete(b.key);
}

function canDeleteBackups(env, auth) {
  const admins = String(env.BACKUP_ADMINS || "FF").split(",").map(s => s.trim().toUpperCase()).filter(Boolean);
  return !auth.legacy && !!auth.user && admins.includes(auth.user.toUpperCase());
}

// ── RESUM DIARI PER CORREU ───────────────────────────────────────────────
// Cada dia feiner a les 7:30 (hora de Madrid) cada responsable rep un correu amb:
// contactes vençuts, d'avui i de la setmana, ofertes parades i moviments recents.
// El responsable de l'equip (DIGEST_MANAGER, per defecte FF) hi afegeix un resum per persona.
const TZ = "Europe/Madrid";
const DIGEST_HOUR = 7;
const DIGEST_CRONS = new Set(["30 5 * * 1-5", "30 6 * * 1-5"]); // 5:30 i 6:30 UTC: només una és les 7:30 locals
const DIGEST_LAST_KEY = "crm-digest-last";
const STALE_DAYS = 15;
const OPEN_COLS = ["pdte", "inicial", "ofertada", "caliente", "adjudicada"];
const STAGE_NAMES = { pdte: "Pdt. ofertar", inicial: "Inicial", ofertada: "Oferta enviada", caliente: "Caliente", adjudicada: "Adjudicada", guanyada: "Guanyada", perduda: "Perduda" };
const PROB_DEFAULT = { pdte: 5, inicial: 10, ofertada: 25, caliente: 60, adjudicada: 90 };
const DOW = ["diumenge", "dilluns", "dimarts", "dimecres", "dijous", "divendres", "dissabte"];

function madridParts(date) {
  const f = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hour12: false });
  const p = Object.fromEntries(f.formatToParts(date).map(x => [x.type, x.value]));
  return { ymd: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) % 24 };
}
const dayNum = ymd => { const [y, m, d] = ymd.split("-").map(Number); return Math.round(Date.UTC(y, m - 1, d) / 86400000); };
function parseProxN(s) {
  if (!s) return null;
  s = String(s).replace(/\s+\d{2}:\d{2}:\d{2}$/, "").trim();
  let m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return Math.round(Date.UTC(+m[3], +m[2] - 1, +m[1]) / 86400000);
  m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return Math.round(Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000);
  return null;
}
const respCode = c => String(c.resp || "").toUpperCase().trim().split(/[^A-Z]/)[0] || "";
const esc = t => String(t == null ? "" : t).replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
const eur = v => String(Math.round(Number(v) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ".") + " €";
const clip = (t, n) => { t = String(t || "").trim(); return t.length > n ? t.slice(0, n - 1) + "…" : t; };

function buildDigest(cards, user, o) {
  const { todayN, nowMs, probs, appUrl, isManager } = o;
  const all = cards.filter(c => c && respCode(c) === user);
  const open = all.filter(c => OPEN_COLS.includes(c.col));
  const proxN = c => parseProxN(c.prox);
  const byProx = (a, b) => proxN(a) - proxN(b);
  const overdue = open.filter(c => proxN(c) !== null && proxN(c) < todayN).sort(byProx);
  const today = open.filter(c => proxN(c) === todayN);
  const week = open.filter(c => proxN(c) > todayN && proxN(c) <= todayN + 7).sort(byProx);
  const ageDays = c => c.updatedAt ? (nowMs - new Date(c.updatedAt).getTime()) / 86400000 : 0;
  const stalled = open.filter(c => ["ofertada", "caliente", "adjudicada"].includes(c.col) && ageDays(c) > STALE_DAYS && !(proxN(c) !== null && proxN(c) >= todayN))
    .sort((a, b) => (Number(b.valor) || 0) - (Number(a.valor) || 0));
  const since = nowMs - 3 * 86400000;
  const moved = [];
  all.forEach(c => (Array.isArray(c.colHistory) ? c.colHistory : []).forEach(h => {
    if (h && h.date && new Date(h.date).getTime() >= since && ["caliente", "adjudicada", "guanyada", "perduda"].includes(h.col) && c.col === h.col) moved.push({ c, h });
  }));
  moved.sort((a, b) => String(b.h.date).localeCompare(String(a.h.date)));
  const weighted = list => list.reduce((t, c) => t + (Number(c.valor) || 0) * (probs[c.col] || 0) / 100, 0);
  const pipeline = open.reduce((t, c) => t + (Number(c.valor) || 0), 0);

  let team = null;
  if (isManager) {
    const codes = [...new Set(cards.filter(c => c && OPEN_COLS.includes(c.col)).map(respCode).filter(Boolean))];
    team = codes.map(r => {
      const mine = cards.filter(c => c && respCode(c) === r && OPEN_COLS.includes(c.col));
      return {
        r, n: mine.length,
        overdue: mine.filter(c => proxN(c) !== null && proxN(c) < todayN).length,
        today: mine.filter(c => proxN(c) === todayN).length,
        pipe: mine.reduce((t, c) => t + (Number(c.valor) || 0), 0), fc: weighted(mine),
      };
    }).sort((a, b) => b.pipe - a.pipe);
  }

  const empty = !overdue.length && !today.length && !week.length && !stalled.length && !moved.length && !(team && team.some(t => t.overdue || t.today));
  const link = c => `${appUrl}#id-${encodeURIComponent(c.id)}`;
  const dt = new Date(todayN * 86400000);
  const dateTxt = `${DOW[dt.getUTCDay()]} ${dt.getUTCDate()}/${dt.getUTCMonth() + 1}`;
  const subject = `Pipeline LKN · ${dateTxt}: ${today.length} per avui, ${overdue.length} vençuts`;

  const MAX = 10;
  const rowHtml = (c, extra) => `<tr><td style="padding:8px 0;border-bottom:1px solid #eef0f2">
    <a href="${esc(link(c))}" style="color:#1d6458;text-decoration:none;font-weight:600;font-size:14px">${esc(clip(c.nom, 78))}</a><br>
    <span style="color:#6b7280;font-size:12px">${esc(c.client || "—")}${c.valor ? " · " + eur(c.valor) : ""} · ${esc(STAGE_NAMES[c.col] || c.col)}${extra ? " · " + extra : ""}</span></td></tr>`;
  const section = (icon, title, color, items, fmt) => !items.length ? "" : `
    <tr><td style="padding:18px 0 4px"><span style="font-size:13px;font-weight:700;letter-spacing:.4px;text-transform:uppercase;color:${color}">${icon} ${esc(title)} <span style="font-weight:400;color:#9ca3af">(${items.length})</span></span></td></tr>
    <tr><td><table width="100%" cellpadding="0" cellspacing="0" role="presentation">${items.slice(0, MAX).map(fmt).join("")}</table>
    ${items.length > MAX ? `<div style="padding:6px 0;color:#9ca3af;font-size:12px">… i ${items.length - MAX} més a l'aplicació</div>` : ""}</td></tr>`;

  const sections =
    section("⏰", "Contactes vençuts", "#c62828", overdue, c => rowHtml(c, `<b style="color:#c62828">fa ${todayN - proxN(c)} d</b>`)) +
    section("📞", "Per fer avui", "#1d6458", today, c => rowHtml(c, "")) +
    section("🗓", "Propers 7 dies", "#1565c0", week, c => rowHtml(c, esc(c.prox))) +
    section("🐢", "Ofertes parades (+15 dies sense moviment)", "#b45309", stalled, c => rowHtml(c, `${Math.round(ageDays(c))} d sense canvis`)) +
    section("🔥", "Moviments dels últims 3 dies", "#6a1b9a", moved, ({ c, h }) => rowHtml(c, `→ ${esc(STAGE_NAMES[h.col])}${h.user ? " (" + esc(h.user) + ")" : ""}`));

  const teamHtml = !team || !team.length ? "" : `
    <tr><td style="padding:22px 0 6px"><span style="font-size:13px;font-weight:700;letter-spacing:.4px;text-transform:uppercase;color:#374151">👥 Resum de l'equip</span></td></tr>
    <tr><td><table width="100%" cellpadding="6" cellspacing="0" role="presentation" style="font-size:13px;border-collapse:collapse">
      <tr style="color:#6b7280;font-size:11px;text-align:right"><td style="text-align:left">Responsable</td><td>Obertes</td><td>Vençuts</td><td>Avui</td><td>Pipeline</td><td>Previsió pond.</td></tr>
      ${team.map(t => `<tr style="text-align:right;border-top:1px solid #eef0f2"><td style="text-align:left;font-weight:600">${esc(t.r)}</td><td>${t.n}</td><td style="color:${t.overdue ? "#c62828" : "#374151"}">${t.overdue}</td><td>${t.today}</td><td>${eur(t.pipe)}</td><td>${eur(t.fc)}</td></tr>`).join("")}
    </table></td></tr>`;

  const hello = empty
    ? "No tens cap contacte pendent ni cap oferta parada. Bon dia! 🎉"
    : `Tens <b>${today.length}</b> contacte${today.length === 1 ? "" : "s"} per avui${overdue.length ? ` i <b style="color:#c62828">${overdue.length}</b> de vençut${overdue.length === 1 ? "" : "s"}` : ""}.`;

  const html = `<!DOCTYPE html><html lang="ca"><body style="margin:0;background:#eef2f0;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1f2937">
  <table width="100%" cellpadding="0" cellspacing="0" role="presentation"><tr><td align="center" style="padding:16px 8px">
  <table width="620" cellpadding="0" cellspacing="0" role="presentation" style="max-width:620px;width:100%;background:#fff;border-radius:12px;overflow:hidden">
    <tr><td style="background:#1d6458;color:#fff;padding:18px 22px"><div style="font-size:12px;opacity:.8;letter-spacing:.5px">LKN SISTEMES · PIPELINE CRM</div>
      <div style="font-size:20px;font-weight:700;margin-top:2px">Bon dia, ${esc(user)}</div><div style="font-size:13px;opacity:.85">${esc(dateTxt)}</div></td></tr>
    <tr><td style="padding:16px 22px 22px"><table width="100%" cellpadding="0" cellspacing="0" role="presentation">
      <tr><td style="font-size:15px;padding-bottom:4px">${hello}</td></tr>
      <tr><td style="font-size:12px;color:#6b7280;padding-bottom:2px">Pipeline obert: <b>${eur(pipeline)}</b> · Previsió ponderada: <b>${eur(weighted(open))}</b></td></tr>
      ${sections}${teamHtml}
      <tr><td style="padding-top:22px"><a href="${esc(appUrl)}" style="display:inline-block;background:#1d6458;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600;font-size:14px">Obrir el pipeline</a></td></tr>
    </table></td></tr></table></td></tr></table></body></html>`;

  const L = [`Bon dia, ${user} · ${dateTxt}`, `Per avui: ${today.length} · Vençuts: ${overdue.length} · Pipeline obert: ${eur(pipeline)}`, ""];
  const tl = (t, a, f) => { if (a.length) { L.push(t.toUpperCase() + ` (${a.length})`); a.slice(0, MAX).forEach(x => L.push("- " + f(x))); L.push(""); } };
  tl("Contactes vençuts", overdue, c => `${clip(c.nom, 70)} · ${c.client || "—"} (fa ${todayN - proxN(c)} d)`);
  tl("Per fer avui", today, c => `${clip(c.nom, 70)} · ${c.client || "—"}`);
  tl("Propers 7 dies", week, c => `${c.prox} · ${clip(c.nom, 70)} · ${c.client || "—"}`);
  tl("Ofertes parades", stalled, c => `${clip(c.nom, 70)} · ${c.client || "—"} (${Math.round(ageDays(c))} d)`);
  tl("Moviments dels últims 3 dies", moved, ({ c, h }) => `${clip(c.nom, 70)} → ${STAGE_NAMES[h.col]}`);
  L.push(appUrl);

  return { subject, html, text: L.join("\n"), empty, counts: { overdue: overdue.length, today: today.length, week: week.length, stalled: stalled.length, moved: moved.length } };
}

async function sendMail(env, m) {
  const from = env.DIGEST_FROM;
  if (!from) throw new Error("Falta la variable DIGEST_FROM (adreça remitent)");
  const fromName = env.DIGEST_FROM_NAME || "Pipeline LKN";
  if (env.EMAIL && typeof env.EMAIL.send === "function") {
    const r = await env.EMAIL.send({ from: { email: from, name: fromName }, to: { email: m.to, name: m.toName }, subject: m.subject, html: m.html, text: m.text });
    return { via: "cloudflare", id: r && r.messageId };
  }
  if (env.BREVO_API_KEY) {
    const res = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": env.BREVO_API_KEY, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ sender: { name: fromName, email: from }, to: [{ email: m.to, name: m.toName }], subject: m.subject, htmlContent: m.html, textContent: m.text }),
    });
    if (!res.ok) throw new Error("Brevo " + res.status + ": " + (await res.text()).slice(0, 200));
    return { via: "brevo" };
  }
  throw new Error("No hi ha cap sistema d'enviament configurat (binding EMAIL o secret BREVO_API_KEY)");
}

function digestRecipients(env) {
  try {
    const r = JSON.parse(env.DIGEST_RECIPIENTS || "{}");
    return Object.fromEntries(Object.entries(r).filter(([, e]) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(e))));
  } catch { return {}; }
}

// opts: {only: "MLL", force: bool (envia encara que estigui buit), dryRun: bool}
async function runDigest(env, opts) {
  opts = opts || {};
  const kv = getKV(env);
  const recipients = digestRecipients(env);
  const now = new Date();
  const todayYmd = madridParts(now).ymd;
  if (!opts.force && !opts.dryRun && (await kv.get(DIGEST_LAST_KEY)) === todayYmd) return { skipped: "ja enviat avui", results: [] };
  const data = await loadData(kv);
  const st = (await kv.get(SETTINGS_KEY, "json")) || {};
  const probs = { ...PROB_DEFAULT, ...(st.probs || {}) };
  const appUrl = env.APP_URL || "https://ffontsere.github.io/lkn-crm/";
  const manager = (env.DIGEST_MANAGER || "FF").toUpperCase();
  const results = [];
  for (const [user, to] of Object.entries(recipients)) {
    if (opts.only && opts.only !== user) continue;
    const d = buildDigest(data.cards, user, { todayN: dayNum(todayYmd), nowMs: now.getTime(), probs, appUrl, isManager: user === manager });
    if (opts.dryRun) { results.push({ user, to, ...d }); continue; }
    if (d.empty && !opts.force) { results.push({ user, to, skipped: "res a comunicar" }); continue; }
    try { results.push({ user, to, ...(await sendMail(env, { to, toName: user, subject: d.subject, html: d.html, text: d.text })), counts: d.counts }); }
    catch (err) { results.push({ user, to, error: String(err && err.message || err) }); }
  }
  if (!opts.force && !opts.dryRun && results.some(r => r.via)) await kv.put(DIGEST_LAST_KEY, todayYmd);
  return { date: todayYmd, results };
}

// ── Desat amb control de versió ──────────────────────────────────────────
// cur: {cards, version, updatedAt, lastBackupAt}. No escriu les dades: retorna
// {status, body, next?, audit?} perquè qui la crida ho desi on toqui.
async function applyPut(kv, env, cur, body, user) {
  if (!body || !Array.isArray(body.cards)) return { status: 400, body: { error: "Falta 'cards'" } };
  if (Number(body.expectedVersion) !== Number(cur.version)) {
    return { status: 409, body: { error: "Conflict", serverCards: cur.cards, serverVersion: cur.version, serverUpdatedAt: cur.updatedAt } };
  }
  // Qui ha canviat què: el servidor marca l'autor real de cada oferta tocada
  const prev = new Map(cur.cards.map(c => [c && c.id, cardSig(c)]));
  const nextIds = new Set();
  const changed = [], added = [];
  const cards = body.cards.map(c => {
    if (!c || !c.id) return c;
    nextIds.add(c.id);
    const before = prev.get(c.id);
    if (before === undefined) added.push(c.id);
    else if (before !== cardSig(c)) changed.push(c.id);
    else return c;
    return user ? { ...c, updatedBy: user } : c;
  });
  const removed = cur.cards.filter(c => c && c.id && !nextIds.has(c.id)).map(c => c.id);
  const updatedAt = new Date().toISOString();
  const version = Number(cur.version) + 1;
  let lastBackupAt = cur.lastBackupAt || null;
  const shrinks = cur.cards.length >= SHRINK_MIN && removed.length * 2 >= cur.cards.length;
  if (shrinks) {
    await createBackup(kv, env, `${SHRINK_LABEL} v${cur.version} (${user || "token antic"})`, { cards: cur.cards, version: cur.version });
    lastBackupAt = updatedAt;
  } else if (cur.cards.length && (!lastBackupAt || Date.now() - new Date(lastBackupAt).getTime() > AUTO_BACKUP_MS)) {
    await createBackup(kv, env, "auto-v" + cur.version, { cards: cur.cards, version: cur.version });
    lastBackupAt = updatedAt;
  }
  const audit = (added.length || changed.length || removed.length) ? {
    t: updatedAt, user: user || "(token antic)", v: version,
    added: added.slice(0, 50), changed: changed.slice(0, 50), removed: removed.slice(0, 50),
    n: { added: added.length, changed: changed.length, removed: removed.length },
  } : null;
  return { status: 200, body: { version, updatedAt }, next: { cards, version, updatedAt, lastBackupAt }, audit };
}

// Escriu l'estat al KV (format de sempre: la versió antiga del Worker el pot seguir llegint)
async function writeKV(kv, s) {
  await kv.put(DATA_KEY, JSON.stringify(s.cards));
  await kv.put(META_KEY, JSON.stringify({ version: s.version, updatedAt: s.updatedAt, lastBackupAt: s.lastBackupAt }));
}

// ── Durable Object: font de veritat de les ofertes ───────────────────────
// KV no és atòmic i pot servir dades endarrerides fins a ~60 s: dos desats gairebé
// simultanis podien passar tots dos el control de versió i un es perdia sense avís.
// Ara hi ha UNA sola instància ("main") que atén les peticions d'una en una i desa
// a l'emmagatzematge propi del Durable Object (consistent). Després de cada desat
// copia l'estat al KV, perquè les còpies, el resum diari i la versió antiga del
// Worker continuïn funcionant.
const STORE_NAME = "main";
const CHUNK_CHARS = 400000; // trossos de ≤ ~800 KB (límit: 2 MB per valor)

export class PipelineStore {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.state = null;
    this.queue = Promise.resolve();
  }

  // Executa les operacions estrictament una darrere l'altra (també mentre s'espera el KV)
  serial(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  async load() {
    if (this.state) return this.state;
    const st = this.ctx.storage;
    const meta = await st.get("meta");
    if (meta) {
      const keys = Array.from({ length: meta.chunks }, (_, i) => "chunk:" + i);
      const got = keys.length ? await st.get(keys) : new Map();
      const raw = keys.map(k => got.get(k) || "").join("");
      this.state = { cards: raw ? JSON.parse(raw) : [], version: meta.version, updatedAt: meta.updatedAt, lastBackupAt: meta.lastBackupAt || null };
    }
    // Primera arrencada, o algú ha desat amb la versió antiga del Worker (només KV): importa del KV
    const kvData = await loadData(getKV(this.env));
    if (!this.state || kvData.version > this.state.version) {
      this.state = { cards: kvData.cards, version: kvData.version, updatedAt: kvData.updatedAt, lastBackupAt: kvData.meta.lastBackupAt || null };
      await this.persist();
    }
    return this.state;
  }

  async persist() {
    const s = this.state, st = this.ctx.storage;
    const raw = JSON.stringify(s.cards);
    const entries = {};
    let n = 0;
    for (let i = 0; i < raw.length; ) {
      let end = Math.min(i + CHUNK_CHARS, raw.length);
      const cc = raw.charCodeAt(end - 1);
      if (end < raw.length && cc >= 0xd800 && cc <= 0xdbff) end--; // no partir un parell substitut
      entries["chunk:" + n++] = raw.slice(i, end);
      i = end;
    }
    if (n > 120) throw new Error("Massa dades per desar (" + raw.length + " caràcters)");
    const old = await st.get("meta");
    entries.meta = { version: s.version, updatedAt: s.updatedAt, lastBackupAt: s.lastBackupAt, chunks: n };
    await st.put(entries); // una sola crida = escriptura atòmica
    if (old && old.chunks > n) await st.delete(Array.from({ length: old.chunks - n }, (_, i) => "chunk:" + (n + i)));
  }

  async fetch(req) {
    const user = req.headers.get("X-LKN-User") || "";
    const body = req.method === "PUT" ? await req.text() : null;
    return this.serial(async () => {
      const send = (data, status) => new Response(JSON.stringify(data), { status: status || 200, headers: { "Content-Type": "application/json; charset=utf-8" } });
      const s = await this.load();
      if (req.method === "GET") return send({ cards: s.cards, version: s.version, updatedAt: s.updatedAt, user });
      if (req.method !== "PUT") return send({ error: "Mètode no permès" }, 405);
      let parsed;
      try { parsed = JSON.parse(body); } catch { return send({ error: "JSON invàlid" }, 400); }
      const kv = getKV(this.env);
      const r = await applyPut(kv, this.env, s, parsed, user);
      if (r.status !== 200) return send(r.body, r.status);
      const before = this.state;
      this.state = r.next;
      try { await this.persist(); } catch (e) { this.state = before; throw e; }
      // Còpia al KV i registre de canvis: si fallen, les dades ja són segures al Durable Object
      try { await writeKV(kv, r.next); } catch (e) { console.error("Còpia al KV fallida:", e); }
      if (r.audit) { try { await appendAudit(kv, r.audit); } catch (e) { console.error("Registre fallit:", e); } }
      return send(r.body, 200);
    });
  }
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
  if (sub === "" && (req.method === "GET" || req.method === "PUT")) {
    if (env.CRM_STORE) {
      // Camí bo: tot passa per un únic Durable Object, que atén les peticions d'una en una
      const stub = env.CRM_STORE.get(env.CRM_STORE.idFromName(STORE_NAME));
      const r = await stub.fetch("https://crm-store/data", {
        method: req.method,
        headers: { "X-LKN-User": auth.user || "", "Content-Type": "application/json" },
        body: req.method === "PUT" ? await req.text() : undefined,
      });
      return new Response(r.body, { status: r.status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...cors } });
    }
    // Sense Durable Object (configuració antiga): només KV, amb el risc de perdre desats simultanis
    if (req.method === "GET") {
      const d = await loadData(kv);
      return json({ cards: d.cards, version: d.version, updatedAt: d.updatedAt, user: auth.user }, 200, cors);
    }
    let body;
    try { body = await req.json(); } catch { return json({ error: "JSON invàlid" }, 400, cors); }
    const cur = await loadData(kv);
    const r = await applyPut(kv, env, { cards: cur.cards, version: cur.version, updatedAt: cur.updatedAt, lastBackupAt: cur.meta.lastBackupAt || null }, body, auth.user);
    if (r.status === 200) await writeKV(kv, r.next);
    if (r.audit) await appendAudit(kv, r.audit);
    return json(r.body, r.status, cors);
  }

  if (sub === "/whoami" && req.method === "GET") return json({ user: auth.user, legacy: auth.legacy, store: env.CRM_STORE ? "durable-object" : "kv" }, 200, cors);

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
    if (req.method === "DELETE") {
      if (!canDeleteBackups(env, auth)) return json({ error: "Només " + (env.BACKUP_ADMINS || "FF") + " pot esborrar còpies" }, 403, cors);
      await kv.delete(key);
      return json({ ok: true, deleted: key }, 200, cors);
    }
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

  if (sub === "/digest/preview" && req.method === "GET") {
    const user = (auth.user || url.searchParams.get("user") || "").toUpperCase();
    const r = await runDigest(env, { only: user, dryRun: true });
    const d = r.results[0];
    if (!d) return json({ error: "Aquest usuari no té adreça a DIGEST_RECIPIENTS" }, 404, cors);
    if (url.searchParams.get("format") === "html") {
      return new Response(d.html, { headers: { "Content-Type": "text/html; charset=utf-8", ...cors } });
    }
    return json({ user, to: d.to, subject: d.subject, text: d.text, counts: d.counts }, 200, cors);
  }
  if (sub === "/digest/send" && req.method === "POST") {
    // Prova: només s'envia a l'adreça de qui fa la petició (amb el token antic, a la de ?user=)
    const user = (auth.user || url.searchParams.get("user") || "").toUpperCase();
    if (!user) return json({ error: "Falta l'usuari" }, 400, cors);
    const r = await runDigest(env, { only: user, force: true });
    const d = r.results[0];
    if (!d) return json({ error: "Aquest usuari no té adreça a DIGEST_RECIPIENTS" }, 404, cors);
    return json(d.error ? { error: d.error } : { ok: true, to: d.to, via: d.via, counts: d.counts }, d.error ? 502 : 200, cors);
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
    if (DIGEST_CRONS.has(event.cron)) {
      // Dos activadors (5:30 i 6:30 UTC) cobreixen l'hora d'estiu i d'hivern: només un compleix les 7 locals
      if (env.DIGEST_ENABLED === "0") return;
      if (madridParts(new Date(event.scheduledTime || Date.now())).hour !== DIGEST_HOUR) return;
      ctx.waitUntil(runDigest(env, {}));
      return;
    }
    ctx.waitUntil(createBackup(getKV(env), env, "nit"));
  },
};
