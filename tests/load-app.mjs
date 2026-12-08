// Carrega funcions concretes d'index.html dins d'un context de Node, sense DOM.
// L'app és un sol fitxer sense mòduls: analitzem els <script> amb acorn, agafem el
// codi font de les declaracions de nivell superior que es demanen pel nom i
// l'avaluem en un context aïllat (node:vm). La resta del codi (DOM, xarxa) no s'executa.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { parse } from 'acorn';

const HTML = readFileSync(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
const SCRIPTS = [...HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);

const DECLS = new Map();
for (const src of SCRIPTS) {
  const ast = parse(src, { ecmaVersion: 'latest', sourceType: 'script' });
  for (const node of ast.body) {
    if (node.type === 'FunctionDeclaration') DECLS.set(node.id.name, src.slice(node.start, node.end));
    if (node.type === 'VariableDeclaration')
      for (const d of node.declarations)
        if (d.id.type === 'Identifier') DECLS.set(d.id.name, `${node.kind} ${src.slice(d.start, d.end)};`); // const/let/var tal com és
  }
}

export function loadApp(names, globals = {}) {
  const missing = names.filter((n) => !DECLS.has(n));
  if (missing.length) throw new Error(`No trobo a index.html: ${missing.join(', ')}`);
  // Date compartit: el codi fa `v instanceof Date` amb dates que venen de les proves.
  const ctx = vm.createContext({ console, Date, ...globals });
  const code = names.map((n) => DECLS.get(n)).join('\n\n') + `\n;globalThis.__out = { ${names.join(', ')} };`;
  vm.runInContext(code, ctx, { filename: 'index.html (extracte)' });
  return ctx.__out;
}
