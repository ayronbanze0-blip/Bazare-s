'use strict';
const test = require('node:test');
const assert = require('node:assert');
const prisma = require('../../src/config/database');
const { removerComRegisto, recorrer, decidir } = require('../../src/services/moderacaoService');

const sufixo = `${Date.now()}-rec`;
const pessoa = (n) => prisma.user.create({ data: { name: n, email: `${n}-${sufixo}@teste.invalid` } });
const registo = (userId) => prisma.contentRemoval.findFirst({ where: { userId }, orderBy: { createdAt: 'desc' } });

test.after(() => prisma.$disconnect());

test('publicação apagada volta com as imagens quando o recurso é aceite', async () => {
  const u = await pessoa('autor'), outro = await pessoa('outro');
  const a = await prisma.announcement.create({ data: { sellerId: u.id, text: 'Promoção', images: { create: [{ url: 'https://x.invalid/a.jpg' }] } } });
  await removerComRegisto(prisma, { type: 'ANNOUNCEMENT', targetId: a.id });
  assert.strictEqual(await prisma.announcement.findUnique({ where: { id: a.id } }), null);
  const r = await registo(u.id);
  await assert.rejects(recorrer(prisma, { id: r.id, userId: outro.id, texto: 'Não é meu conteúdo' }));
  await recorrer(prisma, { id: r.id, userId: u.id, texto: 'Não viola as regras.' });
  await decidir(prisma, { id: r.id, repor: true });
  const volta = await prisma.announcement.findUnique({ where: { id: a.id }, include: { images: true } });
  assert.strictEqual(volta.text, 'Promoção');
  assert.strictEqual(volta.images.length, 1);
  await assert.rejects(decidir(prisma, { id: r.id, repor: true }));
});

test('produto: repor volta a activar; manter não mexe; prazo de 30 dias', async () => {
  const u = await pessoa('loja');
  const b = await prisma.bazar.create({ data: { sellerId: u.id, name: 'L', slug: `l-${sufixo}`, description: 'x', category: 'x' } });
  const p = await prisma.product.create({ data: { sellerId: u.id, bazarId: b.id, name: 'Mesa', description: 'x', price: 10, category: 'x' } });
  const activo = async () => (await prisma.product.findUnique({ where: { id: p.id } })).active;
  for (const repor of [false, true]) {
    await prisma.product.update({ where: { id: p.id }, data: { active: true } });
    await removerComRegisto(prisma, { type: 'PRODUCT', targetId: p.id });
    const r = await registo(u.id);
    await assert.rejects(recorrer(prisma, { id: r.id, userId: u.id, texto: 'Fora de prazo já.', agora: new Date(Date.now() + 31 * 864e5) }));
    await recorrer(prisma, { id: r.id, userId: u.id, texto: 'O produto é permitido.' });
    await decidir(prisma, { id: r.id, repor });
    assert.strictEqual(await activo(), repor);
  }
});
