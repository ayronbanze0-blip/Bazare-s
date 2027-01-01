'use strict';
// Base simulada em memória + carregamento de rotas reais sem dependências externas além do express.
// Não substitui testes com PostgreSQL: não há bloqueios, concorrência real nem restrições da base.
const Module = require('module');
const path = require('path');

const RAIZ = path.join(__dirname, '../../../src');
let express;
try { express = require('express'); } catch { express = require(process.env.EXPRESS_PATH || '/opt/node-tools/node_modules/express'); }

const comparar = (v, c) => {
  if (c === null) return v === null || v === undefined;
  if (c instanceof Date) return v instanceof Date && v.getTime() === c.getTime();
  if (typeof c !== 'object') return v === c;
  const txt = (x) => (c.mode === 'insensitive' ? String(x ?? '').toLowerCase() : String(x ?? ''));
  return Object.entries(c).every(([op, a]) => {
    if (op === 'mode') return true;
    if (op === 'equals') return txt(v) === txt(a);
    if (op === 'contains') return txt(v).includes(txt(a));
    if (op === 'in') return a.includes(v);
    if (op === 'notIn') return !a.includes(v);
    if (op === 'not') return !comparar(v, a);
    if (v === null || v === undefined) return false;
    if (op === 'gt') return v > a;
    if (op === 'gte') return v >= a;
    if (op === 'lt') return v < a;
    if (op === 'lte') return v <= a;
    throw new Error(`operador não simulado: ${op}`);
  });
};
const REL = { job: ['jobId', 'job'], order: ['orderId', 'order'], wallet: ['walletId', 'wallet'], item: ['itemId', 'learnItem'] };

function criar(inicial = {}) {
  const t = {};
  let n = 0;
  const tabela = (m) => (t[m] ||= []);
  for (const [m, linhas] of Object.entries(inicial)) tabela(m).push(...linhas);
  const casa = (r, w = {}) => Object.entries(w).every(([k, c]) => {
    if (c === undefined) return true;
    if (k === 'OR') return c.some((x) => casa(r, x));
    if (k === 'AND') return c.every((x) => casa(r, x));
    if (REL[k]) { const alvo = tabela(REL[k][1]).find((x) => x.id === r[REL[k][0]]); return !!alvo && casa(alvo, c); }
    if (c && typeof c === 'object' && k.includes('_') && !(k in r)) return casa(r, c); // chave composta
    return comparar(r[k], c);
  });
  const aplicar = (r, data) => {
    for (const [k, v] of Object.entries(data)) {
      if (v === undefined) continue;
      if (v && typeof v === 'object' && 'increment' in v) r[k] = (r[k] || 0) + v.increment;
      else if (v && typeof v === 'object' && 'decrement' in v) r[k] = (r[k] || 0) - v.decrement;
      else r[k] = v;
    }
    return r;
  };
  const OMISSAO = { adCampaign: { billing: 'DIA', spent: 0, unitPrice: 0, status: 'PENDENTE', views: 0, clicks: 0, invalidClicks: 0 }, serviceRequest: { status: 'PENDENTE', payStatus: null, paidAmount: 0, feeAmount: 0, price: null }, job: { status: 'ACTIVA', views: 0 }, user: { verificationSuspendedAt: null, verificationRequestedAt: null }, boost: { viewsEnd: null } };
  const copia = (r) => (r ? { ...r } : null);
  const relacoes = (m, r, args) => {
    if (!r || !args?.include) return r;
    if (m === 'learnItem' && args.include.purchases) r.purchases = tabela('learnPurchase').filter((p) => p.itemId === r.id);
    if (m === 'job' && args.include.applications) r.applications = tabela('jobApplication').filter((a) => a.jobId === r.id);
    if (m === 'ticket' && args.include.event) r.event = tabela('event').find((e) => e.id === r.eventId);
    return r;
  };
  const modelo = (m) => ({
    findUnique: async (a) => relacoes(m, copia(tabela(m).find((r) => casa(r, a.where))), a),
    findFirst: async (a = {}) => relacoes(m, copia(tabela(m).find((r) => casa(r, a.where))), a),
    findMany: async (a = {}) => tabela(m).filter((r) => casa(r, a.where)).slice(0, a.take || 1e9).map((r) => relacoes(m, copia(r), a)),
    count: async (a = {}) => tabela(m).filter((r) => casa(r, a.where)).length,
    create: async ({ data }) => { const r = { id: `${m}-${++n}`, createdAt: new Date(), ...OMISSAO[m], ...data }; tabela(m).push(r); return copia(r); },
    update: async ({ where, data }) => { const r = tabela(m).find((x) => casa(x, where)); if (!r) throw new Error(`${m}: não existe`); return copia(aplicar(r, data)); },
    updateMany: async ({ where, data }) => { const l = tabela(m).filter((r) => casa(r, where)); l.forEach((r) => aplicar(r, data)); return { count: l.length }; },
    upsert: async ({ where, create, update }) => { const r = tabela(m).find((x) => casa(x, where)); if (r) return copia(aplicar(r, update)); const novo = { id: `${m}-${++n}`, createdAt: new Date(), ...create }; tabela(m).push(novo); return copia(novo); },
    delete: async ({ where }) => { const i = tabela(m).findIndex((r) => casa(r, where)); return tabela(m).splice(i, 1)[0]; },
    deleteMany: async ({ where }) => { const antes = tabela(m).length; t[m] = tabela(m).filter((r) => !casa(r, where)); return { count: antes - t[m].length }; },
    aggregate: async (a) => {
      const l = tabela(m).filter((r) => casa(r, a.where));
      const op = (campos, f) => Object.fromEntries(Object.keys(campos || {}).map((k) => [k, l.length ? f(l.map((r) => r[k] || 0)) : null]));
      return { _sum: op(a._sum, (v) => v.reduce((x, y) => x + y, 0)), _avg: op(a._avg, (v) => v.reduce((x, y) => x + y, 0) / v.length), _count: op(a._count, (v) => v.length) };
    },
    groupBy: async () => [],
  });
  const db = new Proxy({}, { get: (_, p) => {
    if (p === 't') return t;
    if (p === '$executeRaw' || p === '$queryRaw') return async () => 1;
    if (p === '$transaction') return async (fn) => { const antes = structuredClone(t); try { return await fn(db); } catch (e) { Object.keys(t).forEach((k) => delete t[k]); Object.assign(t, antes); throw e; } };
    if (p === 'then') return undefined;
    return modelo(p);
  } });
  return db;
}

// Carrega a aplicação com a base simulada. `env.db` troca a base entre testes.
const env = { db: null, avisos: [], auditoria: [] };
const proxyDb = new Proxy({}, { get: (_, p) => env.db[p] });
const passa = (req, res, next) => next();
const falsos = {
  'config/database': proxyDb,
  'middleware/auth': {
    authenticate: (req, res, next) => (req.headers['x-user'] ? next() : res.status(401).json({})),
    optionalAuth: passa,
    isAdmin: (req, res, next) => (req.user?.role === 'ADMIN' ? next() : res.status(403).json({})),
  },
  'middleware/rateLimiter': { walletMoneyLimiter: passa, uploadLimiter: passa },
  'services/notificationService': { push: async (userId, x) => { env.avisos.push({ userId, ...x }); } },
  'services/auditService': { record: (req, action, o) => { env.auditoria.push({ action, ...o }); } },
  'services/uploadService': { upload: { single: () => passa, array: () => passa }, uploadMany: async () => [], deleteFromCloud: async () => {} },
  'services/manoSoko': { avisarVaga: async () => {} },
  'utils/logger': { info() {}, warn: (m) => process.env.MOSTRAR && console.error(m), error: (m) => process.env.MOSTRAR && console.error(m), debug() {} },
  'services/zumboPayService': { isConfigured: () => true, initiateCharge: async () => ({ reference: 'ref1', channel: 'mpesa', status: 'pending' }) },
  'utils/suspensos': { semSuspensos: async (_, l) => l, estaSuspenso: async () => false },
};
const externos = {
  express,
  xss: (s) => s,
  multer: Object.assign(() => ({ single: () => passa, array: () => passa }), { memoryStorage: () => ({}) }),
};
const original = Module._load;
Module._load = function (pedido, pai, ...resto) {
  if (externos[pedido]) return externos[pedido];
  if (pai?.filename?.startsWith(RAIZ) && pedido.startsWith('.')) {
    const chave = path.relative(RAIZ, path.resolve(path.dirname(pai.filename), pedido)).replace(/\.js$/, '');
    if (falsos[chave]) return falsos[chave];
  }
  return original.call(this, pedido, pai, ...resto);
};

// Servidor com as rotas pedidas; devolve uma função para fazer pedidos como um utilizador.
async function servidor(rotas) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { const id = req.headers['x-user']; if (id) req.user = { id, name: id, role: id.startsWith('admin') ? 'ADMIN' : 'USER' }; next(); });
  app.use(original.call(Module, path.join(RAIZ, 'middleware/publisher.js'), module));
  for (const [base, ficheiro] of Object.entries(rotas)) app.use(base, require(path.join(RAIZ, 'routes', ficheiro)));
  const s = app.listen(0);
  await new Promise((r) => s.once('listening', r));
  const pedir = async (user, method, url, body, ua = 'Mozilla/5.0') => {
    const res = await fetch(`http://127.0.0.1:${s.address().port}${url}`, { method, headers: { 'content-type': 'application/json', 'user-agent': ua, ...(user && { 'x-user': user }) }, body: body ? JSON.stringify(body) : undefined });
    const j = await res.json().catch(() => ({}));
    return { status: res.status, ...j };
  };
  return { pedir, fechar: () => new Promise((r) => s.close(r)) };
}

module.exports = { criar, env, servidor, RAIZ };
