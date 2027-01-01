'use strict';
const test = require('node:test');
const assert = require('node:assert');
const prisma = require('../../src/config/database');
const wallet = require('../../src/services/walletService');
const { comprar, reembolsar, libertar } = require('../../src/services/learnService');
const { impedimentos } = require('../../src/services/accountBlockers');

const sufixo = `${Date.now()}-learn`;
const pessoa = (n, extra) => prisma.user.create({ data: { name: n, email: `${n}-${sufixo}@teste.invalid`, ...extra } });
const saldo = async (u) => (await prisma.wallet.findUnique({ where: { userId: u.id } }))?.balance || 0;
const curso = (v, startsAt) => prisma.learnItem.create({ data: { sellerId: v.id, type: 'AULA', title: 'Aula', description: 'x', content: 'x', price: 100, startsAt } });
const aluno = async (n) => { const u = await pessoa(n); await prisma.$transaction((tx) => wallet.credit(tx, { userId: u.id, amount: 500, type: 'AJUSTE_ADMIN', description: 'teste' })); return u; };

test.after(() => prisma.$disconnect());

test('aula com data: retém, repassa uma só vez e reembolsa', async () => {
  const admin = await pessoa('admin', { role: 'ADMIN' });
  const plataforma = await wallet.getPlatformAdmin(prisma);
  assert.ok(admin);
  const v = await pessoa('prof'), a = await aluno('a1'), b = await aluno('a2');
  const data = new Date(Date.now() + 864e5);
  const item = await curso(v, data);
  const antes = await saldo(plataforma);

  await comprar(prisma, item, a.id, 6);
  const compraB = await comprar(prisma, item, b.id, 6);
  assert.strictEqual(await saldo(v), 0);
  assert.strictEqual(await saldo(plataforma) - antes, 200);
  assert.ok((await impedimentos(prisma, v.id)).some((x) => x.code === 'LEARN'));

  await reembolsar(prisma, { ...compraB, item });
  assert.strictEqual(await saldo(b), 500);

  assert.strictEqual(await libertar(prisma), 0);
  const depois = new Date(data.getTime() + 25 * 3600 * 1000);
  await Promise.all([libertar(prisma, depois), libertar(prisma, depois)]);
  assert.strictEqual(await saldo(v), 94);
  assert.strictEqual(await saldo(plataforma) - antes, 6);
});

test('item sem data: o criador recebe logo', async () => {
  const v = await pessoa('autor'), a = await aluno('leitor');
  await comprar(prisma, await curso(v, null), a.id, 6);
  assert.strictEqual(await saldo(v), 94);
});
