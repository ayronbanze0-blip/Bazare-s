'use strict';
const test = require('node:test');
const assert = require('node:assert');
const prisma = require('../../src/config/database');
const wallet = require('../../src/services/walletService');
const { comprar, libertar } = require('../../src/services/learnService');
const { abrir, resolver } = require('../../src/services/disputaModuloService');

const sufixo = `${Date.now()}-disp`;
const pessoa = (n) => prisma.user.create({ data: { name: n, email: `${n}-${sufixo}@teste.invalid` } });
const saldo = async (u) => (await prisma.wallet.findUnique({ where: { userId: u.id } }))?.balance || 0;
const dar = (u, amount) => prisma.$transaction((tx) => wallet.credit(tx, { userId: u.id, amount, type: 'AJUSTE_ADMIN', description: 'teste' }));
const motivo = 'A aula não aconteceu.';

test.after(() => prisma.$disconnect());

test('curso: a disputa segura o dinheiro e, aceite, devolve tudo', async () => {
  const v = await pessoa('prof'), a = await pessoa('aluno'); await dar(a, 100);
  const data = new Date(Date.now() + 864e5);
  const item = await prisma.learnItem.create({ data: { sellerId: v.id, type: 'AULA', title: 'Aula', description: 'x', content: 'x', price: 100, startsAt: data } });
  const p = await comprar(prisma, item, a.id, 6);
  const d = await abrir(prisma, { type: 'LEARN', refId: p.id, userId: a.id, reason: motivo });
  await assert.rejects(abrir(prisma, { type: 'LEARN', refId: p.id, userId: a.id, reason: motivo }));
  await libertar(prisma, new Date(data.getTime() + 3 * 864e5));
  assert.strictEqual(await saldo(v), 0);
  await resolver(prisma, d.id, { aceitar: true });
  assert.strictEqual(await saldo(a), 100);
  await assert.rejects(resolver(prisma, d.id, { aceitar: true }));
});

test('bilhete: só o dono abre; aceite devolve uma vez', async () => {
  const plataforma = await wallet.getPlatformAdmin(prisma);
  const o = await pessoa('org'), c = await pessoa('publico'), outro = await pessoa('outro');
  const e = await prisma.event.create({ data: { organizerId: o.id, title: 'Show', description: 'x', place: 'x', price: 50, capacity: 10, sold: 1, status: 'APROVADO', startsAt: new Date(Date.now() - 1000) } });
  const t = await prisma.ticket.create({ data: { eventId: e.id, buyerId: c.id, name: 'C', pedidoId: `p-${sufixo}`, price: 50, fee: 2.5, code: `c-${sufixo}` } });
  await dar(plataforma, 50);
  await assert.rejects(abrir(prisma, { type: 'TICKET', refId: t.id, userId: outro.id, reason: motivo }));
  const d = await abrir(prisma, { type: 'TICKET', refId: t.id, userId: c.id, reason: motivo });
  await resolver(prisma, d.id, { aceitar: true });
  assert.strictEqual(await saldo(c), 50);
  assert.strictEqual((await prisma.ticket.findUnique({ where: { id: t.id } })).refunded, true);
});

test('anúncio: devolução parcial, nunca acima do gasto', async () => {
  const plataforma = await wallet.getPlatformAdmin(prisma);
  const u = await pessoa('anunciante');
  const c = await prisma.adCampaign.create({ data: { ownerId: u.id, pedidoId: `a-${sufixo}`, title: 'Promo', text: 'x', link: 'https://x.invalid', days: 5, paid: 100, spent: 40, billing: 'CPC', status: 'APROVADA' } });
  await dar(plataforma, 100);
  const d = await abrir(prisma, { type: 'AD', refId: c.id, userId: u.id, reason: 'Cliques falsos na campanha.' });
  await assert.rejects(resolver(prisma, d.id, { aceitar: true, amount: 41 }));
  await resolver(prisma, d.id, { aceitar: true, amount: 15 });
  assert.strictEqual(await saldo(u), 15);
});
