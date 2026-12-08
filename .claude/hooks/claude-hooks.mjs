#!/usr/bin/env node
// Ganxos de Claude Code (vegeu .claude/settings.json). El comportament de cada repo és a .claude/hooks/config.json.
// Modes:
//   pre-bash   PreToolUse Bash        → atura commits/push a main i commits amb secrets
//   pre-edit   PreToolUse Edit|Write  → atura l'edició de fitxers protegits (generats)
//   post-edit  PostToolUse Edit|Write → sintaxi (JS, <script> d'HTML, JSON) i comprovacions del repo
//   stop       Stop                   → recorda pujar la versió del service worker
// Sortida 2 = bloqueja i el missatge (stderr) li arriba a Claude.
import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, relative, extname } from 'node:path';
import { tmpdir } from 'node:os';

const mode = process.argv[2];
const root = process.env.CLAUDE_PROJECT_DIR || process.cwd();
let cfg = {};
try { cfg = JSON.parse(readFileSync(join(root, '.claude/hooks/config.json'), 'utf8')); }
catch (e) {
  if (existsSync(join(root, '.claude/hooks/config.json'))) {
    const msg = `config.json dels ganxos no és vàlid: ${e.message}`;
    // En mode stop, sortir amb 2 faria continuar Claude sense fi: només s'avisa.
    if (mode === 'stop') { process.stderr.write(msg + '\n'); process.exit(1); }
    fail(msg);
  }
}
let input = {};
try { input = JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch (e) { input = {}; }

function fail(msg) { process.stderr.write(msg + '\n'); process.exit(2); }
function git(args) {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  return r.status === 0 ? r.stdout : '';
}
const rel = (p) => relative(root, p).split('\\').join('/');

// ---------- pre-bash ----------
const SECRET_PATTERNS = [
  [/sk-ant-[A-Za-z0-9_-]{20,}/, "clau de l'API d'Anthropic"],
  [/gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}/, 'token de GitHub'],
  [/AKIA[0-9A-Z]{16}/, "clau d'AWS"],
  [/xox[abprs]-[A-Za-z0-9-]{10,}/, 'token de Slack'],
  [/\b\d{8,10}:AA[A-Za-z0-9_-]{30,}\b/, 'token de bot de Telegram'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'clau privada'],
  [/(X-Auth-Token|Authorization|api[_-]?key|secret|password)["']?\s*[:=]\s*["'](Bearer\s+)?[A-Za-z0-9._~+\/-]{24,}["']/i, 'credencial escrita al codi'],
];
const mask = (t) => t.slice(0, 6) + '…';
const unquote = (t) => t.replace(/^(["'])(.*)\1$/, '$2');
// Divideix l'ordre en trossos (&&, ||, ;, |, salts de línia) i cada tros en paraules.
const segments = (cmd) => cmd.split(/&&|\|\||[;|\n]/).map((x) => x.trim().split(/\s+/).filter(Boolean).map(unquote)).filter((w) => w.length);
// Paraules d'una ordre git a partir del subordre (salta `git -C dir`, `git -c a=b`...).
function gitSub(w) {
  const g = w.findIndex((x) => x === 'git' || /\/git$/.test(x)); if (g < 0) return null;
  let i = g + 1;
  while (i < w.length && w[i].startsWith('-')) i += /^(-C|-c|--git-dir|--work-tree)$/.test(w[i]) ? 2 : 1;
  return i < w.length ? { sub: w[i], args: w.slice(i + 1) } : null;
}
function scanSecrets(text, where, out) {
  for (const line of text.split('\n')) for (const [re, what] of SECRET_PATTERNS) {
    const m = line.match(re); if (m) out.push(`${where}: ${what} (${mask(m[0])})`);
  }
}
function preBash() {
  const cmd = String(input.tool_input?.command || '');
  const segs = segments(cmd).map((w) => ({ w, g: gitSub(w) })).filter((x) => x.g);
  if (!segs.some(({ g }) => g.sub === 'commit' || g.sub === 'push')) return;
  const prot = cfg.protectedBranches || ['main', 'master'];
  const isProt = (b) => prot.includes(String(b || '').replace(/^refs\/heads\//, ''));
  let branch = git(['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  let adds = false;
  for (const { g: { sub, args } } of segs) {
    const pos = args.filter((a) => !a.startsWith('-'));
    if (sub === 'checkout' || sub === 'switch') {
      // checkout -b X / switch -c X / checkout X (no fitxers: «checkout -- f» o «checkout X f» no canvien de branca)
      const flag = args.findIndex((a) => /^-(b|B|c|C)$/.test(a) || a === '--orphan');
      if (flag >= 0 && args[flag + 1]) branch = args[flag + 1];
      else if (!args.includes('--') && pos.length === 1) branch = pos[0];
    } else if (sub === 'add') adds = true;
    else if (sub === 'commit' && isProt(branch))
      fail(`Ganxo: el commit aniria a la branca «${branch}». Les regles del repo diuen que no es treballa directament a ${branch}: crea una branca (git checkout -b ...) i fes-hi el commit.`);
    else if (sub === 'push') {
      // pos[0] = remot; la resta, refspecs. Sense refspec: es puja la branca actual.
      const specs = pos.slice(1);
      const dests = specs.length ? specs.map((sp) => {
        const [src, dst] = sp.replace(/^\+/, '').split(':');
        return dst !== undefined ? dst : (src === 'HEAD' ? branch : src);
      }) : (args.includes('--all') || args.includes('--mirror') ? prot : [branch]);
      const bad = dests.find(isProt);
      if (bad) fail(`Ganxo: aquest push aniria a «${bad.replace(/^refs\/heads\//, '')}». No es fa push directe a ${prot.join('/')}: puja la branca de treball i obre una PR.`);
    }
  }
  if (segs.some(({ g }) => g.sub === 'commit')) {
    const found = [];
    let file = '?';
    for (const line of (git(['diff', 'HEAD', '--no-color', '-U0']) || git(['diff', '--cached', '--no-color', '-U0'])).split('\n')) {
      if (line.startsWith('+++ ')) file = line.replace(/^\+\+\+ (b\/)?/, '');
      else if (line.startsWith('+')) scanSecrets(line, file, found);
    }
    // Fitxers nous que el mateix `git add` de l'ordre afegirà al commit
    if (adds) for (const f of git(['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean)) {
      try { scanSecrets(readFileSync(join(root, f), 'utf8'), f, found); } catch (e) { process.stderr.write(`(Ganxo: no he pogut llegir ${f}: ${e.message})\n`); }
    }
    if (found.length) fail(`Ganxo: sembla que el commit conté secrets. El repo és públic: treu-los del codi i posa'ls a Cloudflare o als secrets de GitHub.\n${[...new Set(found)].slice(0, 10).join('\n')}`);
  }
}

// ---------- pre-edit ----------
function preEdit() {
  const f = input.tool_input?.file_path; if (!f) return;
  const r = rel(f);
  for (const p of cfg.protectedFiles || [])
    if (r === p.file) fail(`Ganxo: ${p.file} no s'edita a mà. ${p.why || ''}`.trim());
}

// ---------- post-edit ----------
function checkJs(file, asModule) {
  const args = asModule ? ['--input-type=module', '--check'] : ['--check', file];
  const r = asModule ? spawnSync('node', args, { input: readFileSync(file, 'utf8'), encoding: 'utf8' })
                     : spawnSync('node', args, { encoding: 'utf8' });
  return r.status === 0 ? null : (r.stderr || r.stdout).trim().split('\n').slice(0, 6).join('\n');
}
function isModuleFile(file) {
  if (file.endsWith('.mjs')) return true;
  if (file.endsWith('.cjs')) return false;
  try { return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).type === 'module'; } catch { return false; }
}
function postEdit() {
  const f = input.tool_input?.file_path; if (!f || !existsSync(f)) return;
  const r = rel(f), ext = extname(f).toLowerCase(), errs = [];
  if (r.startsWith('.claude/') && ext !== '.json') return;
  if (['.js', '.mjs', '.cjs'].includes(ext)) {
    const e = checkJs(f, isModuleFile(f)); if (e) errs.push(`Sintaxi de ${r}:\n${e}`);
  } else if (ext === '.json') {
    try { JSON.parse(readFileSync(f, 'utf8')); } catch (e) { errs.push(`${r} no és JSON vàlid: ${e.message}`); }
  } else if (ext === '.html') {
    const src = readFileSync(f, 'utf8');
    const dir = mkdtempSync(join(tmpdir(), 'hk-'));
    try {
      let i = 0;
      for (const m of src.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
        const attrs = m[1], body = m[2]; i++;
        if (/\bsrc\s*=/.test(attrs) || !body.trim()) continue;
        const type = (attrs.match(/type\s*=\s*["']?([^"'\s>]+)/i) || [])[1] || '';
        if (type && !/^(module|text\/javascript|application\/javascript)$/i.test(type)) continue;
        const line = src.slice(0, m.index).split('\n').length;
        const tf = join(dir, `s${i}.js`); writeFileSync(tf, body);
        const e = checkJs(tf, /^module$/i.test(type));
        if (e) errs.push(`Sintaxi del <script> núm. ${i} de ${r} (comença a la línia ${line}):\n${e.split(tf + ':').join('\u0000').replace(/\u0000(\d+)/g, (_, n) => `${r}:${+n + line - 1}`)}`);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  for (const p of cfg.preserved || []) if (r === p.file) {
    const n = (readFileSync(f, 'utf8').match(new RegExp(p.marker, 'g')) || []).length;
    if (n < p.min) errs.push(`${r}: hi ha ${n} blocs «${p.marker}» i n'hi ha d'haver com a mínim ${p.min}. Alguna funcionalitat preservada ha desaparegut: restaura-la.`);
  }
  if (cfg.noEmptyCatch && cfg.noEmptyCatch.some((p) => r.startsWith(p)) && /\.(m?js|html)$/.test(r)) {
    const txt = readFileSync(f, 'utf8'); const re = /catch\s*(\([^)]*\))?\s*\{\s*\}/g; let m;
    while ((m = re.exec(txt))) errs.push(`${r}:${txt.slice(0, m.index).split('\n').length}: catch buit. Regla del repo: cap error silenciós; mostra'l o registra'l.`);
  }
  for (const c of cfg.afterEdit || []) if (r.startsWith(c.when) && (!c.ext || r.endsWith(c.ext))) {
    if (c.requires && !existsSync(join(root, c.requires))) { errs.push(`Falta ${c.requires}: executa «npm ci» (o «npm install») perquè el ganxo pugui passar «${c.run}» després d'editar ${r}.`); continue; }
    const res = spawnSync(c.run, { cwd: root, shell: true, encoding: 'utf8', timeout: (c.timeout || 120) * 1000 });
    if (res.status !== 0) errs.push(`«${c.run}» ha fallat després d'editar ${r}:\n${(res.stdout + res.stderr).trim().split('\n').slice(-25).join('\n')}`);
  }
  if (errs.length) fail('Ganxo post-edició:\n' + errs.join('\n\n'));
}

// ---------- stop ----------
function stop() {
  const sw = cfg.serviceWorker; if (!sw || input.stop_hook_active) return;
  const base = git(['merge-base', 'HEAD', 'origin/' + (cfg.mainBranch || 'main')]).trim();
  const changed = new Set();
  if (base) git(['diff', '--name-only', base]).split('\n').forEach((x) => x && changed.add(x));
  git(['status', '--porcelain']).split('\n').forEach((l) => { const p = l.slice(3).trim().split(' -> ').pop(); if (p) changed.add(p.replace(/^"|"$/g, '')); });
  if (!changed.size || changed.has(sw.file)) return;
  const served = [...changed].filter((p) => !(sw.ignore || []).some((i) => p.startsWith(i) || p.endsWith(i)));
  if (served.length)
    process.stdout.write(JSON.stringify({ decision: 'block', reason:
      `Han canviat fitxers que serveix l'app (${served.slice(0, 5).join(', ')}${served.length > 5 ? '…' : ''}) però ${sw.file} no. ` +
      `Puja ${sw.what} a ${sw.file}${sw.extra ? ' ' + sw.extra : ''}. Si el canvi encara no es publica, digues-ho i acaba.` }));
}

try {
  ({ 'pre-bash': preBash, 'pre-edit': preEdit, 'post-edit': postEdit, stop })[mode]?.();
} catch (e) {
  // Un error intern del ganxo no ha de bloquejar la feina, però s'ha de veure.
  process.stderr.write(`Error intern del ganxo (${mode}): ${e.message}\n`);
  process.exit(1);
}
