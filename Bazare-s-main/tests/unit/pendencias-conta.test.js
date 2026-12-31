'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { impedimentos } = require('../../src/services/accountBlockers');
const { suspensos, semSuspensos } = require('../../src/utils/suspensos');
const { transicao } = require('../../src/utils/serviceRequest');

const db = (saldo, contagens = {}) => new Proxy({}, { get: (_, m) => ({
  findUnique: async () => ({ balance: saldo }),
  count: async () => contagens[m] || 0,
}) });

test('conta limpa pode ser eliminada', async () => {
  assert.deepStrictEqual(await impedimentos(db(0), 'u'), []);
});
test('saldo, encomendas e bilhetes impedem a eliminação', async () => {
  const l = await impedimentos(db(50, { order: 2, ticket: 1 }), 'u');
  assert.deepStrictEqual(l.map((x) => x.code), ['SALDO', 'ENCOMENDAS', 'BILHETES']);
  assert.ok(l.every((x) => x.link.startsWith('/') && x.message));
});
test('itens de contas suspensas saem das listas', async () => {
  const fake = { user: { findMany: async () => [{ id: 'b' }] } };
  assert.deepStrictEqual(await semSuspensos(fake, [{ s: 'a' }, { s: 'b' }], 's'), [{ s: 'a' }]);
  assert.strictEqual((await suspensos(fake, [])).size, 0);
});
test('prestador pode desistir; reserva passada não se confirma', () => {
  const p = { providerId: 'p', clientId: 'c', kind: 'RESERVA' };
  assert.strictEqual(transicao({ ...p, status: 'CONFIRMADO' }, 'p', 'desistir'), 'CANCELADO');
  assert.strictEqual(transicao({ ...p, status: 'CONFIRMADO' }, 'c', 'desistir'), null);
  assert.strictEqual(transicao({ ...p, status: 'PENDENTE', date: new Date(Date.now() - 1000) }, 'p', 'confirmar'), null);
});

const { remover, comExcertos } = require('../../src/services/moderacaoService');

test('remover: apaga publicações, só retira produtos e não toca em eventos', async () => {
  const feito = [];
  const modelo = (n) => ({ findUnique: async () => ({ id: '1', sellerId: 'd', text: 'olá', name: 'x' }), delete: async () => feito.push(`apagou ${n}`), update: async (a) => feito.push(`${n} ${JSON.stringify(a.data)}`) });
  const fake = { reel: modelo('reel'), product: modelo('product') };
  assert.strictEqual((await remover(fake, { type: 'REEL', targetId: '1' })).donoId, 'd');
  await remover(fake, { type: 'PRODUCT', targetId: '1' });
  assert.strictEqual(await remover(fake, { type: 'EVENT', targetId: '1' }), null);
  assert.deepStrictEqual(feito, ['apagou reel', 'product {"active":false}']);
  assert.strictEqual((await comExcertos(fake, [{ type: 'REEL', targetId: '1' }]))[0].preview, 'olá');
});

test('responder a um comentário valida a publicação sem passar o id ao select', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../../src/controllers/feedController.js'), 'utf8');
  assert.doesNotMatch(src, /select: \{[^}]*\.\.\.targetWhere/);
  assert.match(src, /parent\[chave\] !== targetId/);
});

const { lembrarFins } = require('../../src/services/lembretesService');

test('lembretes de fim não se repetem', async () => {
  const enviados = [];
  const vazio = { findMany: async () => [] };
  const fake = {
    user: vazio, adCampaign: vazio,
    job: { findMany: async () => [{ employerId: 'u', title: 'Caixa', expiresAt: new Date('2027-01-05T10:00:00Z') }] },
    notification: { findFirst: async ({ where }) => enviados.find((n) => n.message === where.message) || null },
  };
  const notif = { push: async (userId, n) => enviados.push(n) };
  assert.strictEqual(await lembrarFins(fake, notif), 1);
  assert.strictEqual(await lembrarFins(fake, notif), 0);
  assert.match(enviados[0].message, /Caixa/);
});

const { atribuirSelos } = require('../../src/services/verificacaoService');

test('selo atribuído só 10 minutos depois de pago, com um único aviso', async () => {
  const pago = new Date('2027-01-01T10:00:00Z');
  let u = { id: 'u', verified: false };
  const serve = (w) => !u.verified && pago <= w.verificationRequestedAt.lte;
  const fake = { user: {
    findMany: async ({ where }) => (serve(where) ? [{ id: 'u' }] : []),
    updateMany: async ({ where }) => (serve(where) ? (u.verified = true, { count: 1 }) : { count: 0 }),
  } };
  const avisos = [];
  const notif = { push: async (id) => avisos.push(id) };
  assert.strictEqual(await atribuirSelos(fake, notif, { agora: pago.getTime() + 9 * 60000 }), 0);
  assert.strictEqual(await atribuirSelos(fake, notif, { agora: pago.getTime() + 10 * 60000 }), 1);
  assert.strictEqual(await atribuirSelos(fake, notif, { agora: pago.getTime() + 11 * 60000 }), 0);
  assert.deepStrictEqual(avisos, ['u']);
});
