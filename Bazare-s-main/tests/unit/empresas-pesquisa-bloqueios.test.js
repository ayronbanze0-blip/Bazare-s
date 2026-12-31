// Rotas e regras novas, com BD simulada (sem Prisma/Postgres).
const Module = require('module');
const path = require('path');
const assert = require('assert');
const { test } = require('node:test');
const root = process.cwd();

const chamadas = [];
let banido = false, nomeOcupado = false;
const reg = (nome, ret) => async (a) => { chamadas.push([nome, a]); return typeof ret === 'function' ? ret(a) : ret; };
const prisma = {
  user: { findMany: reg('user.findMany', [{ id: 'mau' }]), findUnique: reg('user.findUnique', { id: 'x' }) },
  service: { findMany: reg('service', [{ id: 's1', sellerId: 'ok' }, { id: 's2', sellerId: 'mau' }]) },
  job: { findMany: reg('job', () => { throw new Error('tabela em falta'); }) },
  event: { findMany: reg('event', [{ id: 'e1', organizerId: 'ok' }]) },
  community: { findMany: reg('community', []), findFirst: reg('community.findFirst', { id: 'c1', ownerId: 'O', name: 'C' }) },
  businessProfile: {
    findMany: reg('biz', []), findFirst: reg('biz.findFirst', () => (nomeOcupado ? { ownerId: 'outra' } : null)),
    upsert: reg('biz.upsert', (a) => a.create)
  },
  communityBan: { findUnique: reg('ban.find', () => (banido ? {} : null)), upsert: reg('ban.upsert', {}), deleteMany: reg('ban.del', {}) },
  communityMember: { findUnique: reg('m.find', null), deleteMany: reg('m.del', {}) },
  communityJoinRequest: { deleteMany: reg('req.del', {}) },
  $transaction: async (l) => Promise.all(l)
};
const rotas = {};
const router = () => new Proxy({}, { get: (_t, verbo) => (caminho, ...fns) => { rotas[`${String(verbo)} ${caminho}`] = fns[fns.length - 1]; } });
const stubs = {
  express: { Router: router },
  '../config/database': prisma,
  '../utils/logger': { error() {}, warn() {}, info() {} },
  '../utils/helpers': { sanitize: (s) => String(s), paginate: () => ({}), paginateMeta: () => ({}), uniqueSlug: async () => 'x' },
  '../middleware/auth': { authenticate() {}, optionalAuth() {} },
  '../middleware/rateLimiter': { uploadLimiter() {} },
  '../services/uploadService': { upload: { single: () => () => {} } },
  '../services/identidadeService': { identidades: async () => [] },
  '../services/mentionService': {}, '../services/feedEngagementService': {},
  '../services/blockService': { isBlockedEither: async () => false },
  '../services/notificationService': { push: async () => {} },
  '../services/communityService': { getMembership: async () => null, isAdmin: async (c, u) => u === c.ownerId, isModOrAdmin: async () => true }
};
const orig = Module._load;
Module._load = function (req, parent, ...r) { if (stubs[req] && parent && /(searchExtras|businessRoutes|communityController)/.test(parent.filename)) return stubs[req]; return orig.call(this, req, parent, ...r); };
const { extras } = require(path.join(root, 'src/services/searchExtras.js'));
require(path.join(root, 'src/routes/businessRoutes.js'));
const ctrl = require(path.join(root, 'src/controllers/communityController.js'));

const call = async (fn, { user = { id: 'O' }, params = {}, body = {}, query = {} } = {}) => {
  let out; const res = { status(c) { this.code = c; return this; }, json(b) { out = { code: this.code || 200, body: b }; return this; } };
  await fn({ user, params, body, query }, res); return out;
};

test('pesquisa: esconde suspensos, sobrevive a uma fonte partida e só dá eventos com sessão', async () => {
  const anon = await extras('x', 'outros', 20);
  assert.deepStrictEqual(anon.services.map((s) => s.id), ['s1']);
  assert.deepStrictEqual(anon.jobs, []);
  assert.deepStrictEqual(anon.events, []);
  assert.strictEqual((await extras('x', 'events', 20, 'u1')).events.length, 1);
});

test('empresas: a listagem pública só pede as visíveis e nunca o NUIT', async () => {
  chamadas.length = 0;
  await call(rotas['get /public'], { user: undefined });
  const [, a] = chamadas.find((c) => c[0] === 'biz');
  assert.strictEqual(a.where.publico, true);
  assert.ok(!a.select.nuit && !a.select.nomeLegal);
});

test('empresas: nome repetido é recusado; a visibilidade só muda quando é pedida', async () => {
  nomeOcupado = true;
  assert.strictEqual((await call(rotas['put /me'], { body: { nome: 'Loja' } })).code, 400);
  nomeOcupado = false;
  chamadas.length = 0;
  await call(rotas['put /me'], { body: { nome: 'Loja' } });
  assert.ok(!('publico' in chamadas.find((c) => c[0] === 'biz.upsert')[1].update));
});

test('comunidades: só gestores bloqueiam, o dono não é bloqueável e o bloqueado não entra', async () => {
  const p = (userId) => ({ idOrSlug: 'c1', userId });
  assert.strictEqual((await call(ctrl.banMember, { user: { id: 'Z' }, params: p('B') })).code, 403);
  assert.strictEqual((await call(ctrl.banMember, { params: p('O') })).code, 400);
  chamadas.length = 0;
  assert.strictEqual((await call(ctrl.banMember, { params: p('B') })).code, 200);
  assert.deepStrictEqual(['ban.upsert', 'm.del', 'req.del'].filter((n) => !chamadas.some((c) => c[0] === n)), []);
  banido = true;
  assert.strictEqual((await call(ctrl.join, { user: { id: 'B' }, params: { idOrSlug: 'c1' } })).code, 403);
});
