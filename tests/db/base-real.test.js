'use strict';
// Correm contra um PostgreSQL verdadeiro, já com as migrações: npm run test:db
// ATENÇÃO: usar só uma base de testes.
const test = require('node:test');
const assert = require('node:assert');
const prisma = require('../../src/config/database');
const { deleteUserData } = require('../../src/services/accountDeletionService');
const { correrAlertas } = require('../../src/services/extrasService');

const sufixo = Date.now();
const pessoa = (n) => prisma.user.create({ data: { name: n, email: `${n}-${sufixo}@teste.invalid`, phone: '840000000' } });
const loja = (u) => prisma.bazar.create({ data: { sellerId: u.id, name: 'Loja', slug: `loja-${u.id}`, description: 'x', category: 'x' } });
const produto = (u, b, name) => prisma.product.create({ data: { sellerId: u.id, bazarId: b.id, name, description: 'x', price: 100, category: 'x' } });

test.after(() => prisma.$disconnect());

test('eliminar conta anonimiza e guarda o histórico da outra parte', async () => {
  const [v, c] = [await pessoa('vendedor'), await pessoa('comprador')];
  const b = await loja(v);
  const vendido = await produto(v, b, 'vendido');
  const parado = await produto(v, b, 'parado');
  const encomenda = await prisma.order.create({ data: { buyerId: c.id, sellerId: v.id, status: 'ENTREGUE', total: 100, bazarId: b.id, subtotal: 100, buyerName: 'C', buyerPhone: '840000000', address: 'x', payment: 'MPESA',
    items: { create: { productId: vendido.id, name: 'vendido', qty: 1, price: 100 } } } });
  const chat = await prisma.chat.create({ data: { userAId: c.id, userBId: v.id } });
  await prisma.message.create({ data: { chatId: chat.id, senderId: v.id, text: 'Olá' } });
  await prisma.userFollow.create({ data: { followerId: c.id, followingId: v.id } });
  await prisma.alerta.create({ data: { userId: v.id, tipo: 'PESQUISA', chave: 'mesa', termo: 'mesa' } });

  await prisma.$transaction((tx) => deleteUserData(tx, v.id));

  const u = await prisma.user.findUnique({ where: { id: v.id } });
  assert.strictEqual(u.name, 'Conta eliminada');
  assert.strictEqual(u.active, false);
  assert.strictEqual(u.phone, null);
  assert.ok(!u.email.startsWith('vendedor'));
  assert.ok(await prisma.order.findUnique({ where: { id: encomenda.id } }));
  assert.strictEqual(await prisma.orderItem.count({ where: { orderId: encomenda.id } }), 1);
  assert.strictEqual(await prisma.message.count({ where: { chatId: chat.id } }), 1);
  assert.strictEqual((await prisma.product.findUnique({ where: { id: vendido.id } })).active, false);
  assert.strictEqual(await prisma.product.findUnique({ where: { id: parado.id } }), null);
  assert.strictEqual(await prisma.userFollow.count({ where: { followingId: v.id } }), 0);
  assert.strictEqual(await prisma.alerta.count({ where: { userId: v.id } }), 0);
});

test('alertas: avisa a descida de preço uma vez e a pesquisa nova', async () => {
  const [v, c] = [await pessoa('loja2'), await pessoa('atento')];
  const b = await loja(v);
  const p = await produto(v, b, 'Cadeira');
  await prisma.alerta.create({ data: { userId: c.id, tipo: 'PRECO', chave: p.id, productId: p.id, preco: 100 } });
  await prisma.alerta.create({ data: { userId: c.id, tipo: 'PESQUISA', chave: `sofa${sufixo}`, termo: `sofa${sufixo}`, verificadoEm: new Date(Date.now() - 60000) } });
  await prisma.product.update({ where: { id: p.id }, data: { price: 80 } });
  await produto(v, b, `Sofa${sufixo} azul`);
  const avisos = [];
  const avisar = async (userId, n) => { if (userId === c.id) avisos.push(n.title); };
  await correrAlertas(prisma, avisar, new Date(Date.now() + 1000));
  await correrAlertas(prisma, avisar, new Date(Date.now() + 2000));
  assert.deepStrictEqual(avisos.sort(), ['Há novidades na sua pesquisa', 'O preço desceu']);
});
