'use strict';
// Dinheiro dos cursos. Item com data marcada: o pagamento fica retido na conta da
// plataforma e só é repassado ao criador na data da aula (LE-02). Sem data
// (livro, curso gravado): o criador recebe logo.
const wallet = require('./walletService');
const { estaSuspenso } = require('../utils/suspensos');
const logger = require('../utils/logger');

// Margem depois da aula para o aluno abrir disputa antes de o dinheiro sair.
const MARGEM = (Number(process.env.LEARN_HOLD_HOURS) || 24) * 3600 * 1000;

const cent = (v) => Math.round(v * 100) / 100;
const erro = (m) => Object.assign(new Error(m), { user: true });

async function comprar(prisma, item, buyerId, feePct) {
  const admin = await wallet.getPlatformAdmin(prisma);
  const fee = Math.round(item.price * feePct) / 100;
  const net = cent(item.price - fee);
  return prisma.$transaction(async (tx) => {
    // A data entra na condição: se o criador a mudar entretanto, a compra falha.
    const c = await tx.learnItem.updateMany({ where: { id: item.id, active: true, price: item.price, startsAt: item.startsAt, ...(item.seats ? { sold: { lt: item.seats } } : {}) }, data: { sold: { increment: 1 } } });
    if (!c.count || (item.startsAt && item.startsAt <= new Date())) throw erro('Esgotado ou indisponível.');
    const releaseAt = item.price > 0 && item.startsAt ? new Date(item.startsAt.getTime() + MARGEM) : null;
    const p = await tx.learnPurchase.create({ data: { itemId: item.id, buyerId, price: item.price, fee, releaseAt } });
    if (item.price <= 0) return p;
    const ref = { referenceType: 'LEARN', referenceId: p.id };
    await wallet.debit(tx, { ...ref, amount: item.price, userId: buyerId, type: 'PAGAMENTO_COMPRA', description: `Soko Learn: ${item.title}` });
    if (releaseAt) {
      await wallet.credit(tx, { ...ref, amount: item.price, userId: admin.id, type: 'SERVICO_RETIDO', description: `Retido até à aula: ${item.title}` });
    } else {
      if (net > 0) await wallet.credit(tx, { ...ref, amount: net, userId: item.sellerId, type: 'RECEBIMENTO_VENDA', description: `Venda Soko Learn: ${item.title}` });
      if (fee > 0) await wallet.credit(tx, { ...ref, amount: fee, userId: admin.id, type: 'CREDITO_COMISSAO', description: `Comissão Soko Learn: ${item.title}` });
    }
    return p;
  });
}

// `p` inclui o item. O comprador recebe tudo e a compra é apagada.
async function reembolsar(prisma, p) {
  const admin = await wallet.getPlatformAdmin(prisma);
  const net = cent(p.price - p.fee);
  const retido = !!p.releaseAt && !p.releasedAt;
  await prisma.$transaction(async (tx) => {
    // Apagar primeiro, no mesmo estado em que foi lida: dois toques não reembolsam
    // duas vezes e um repasse feito entretanto não é ignorado.
    const r = await tx.learnPurchase.deleteMany({ where: { id: p.id, releasedAt: p.releasedAt } });
    if (!r.count) throw erro('Esta compra já foi reembolsada ou mudou. Actualize e tente de novo.');
    await tx.learnItem.update({ where: { id: p.itemId }, data: { sold: { decrement: 1 } } });
    if (p.price <= 0) return;
    const ref = { referenceType: 'LEARN', referenceId: p.id };
    const t = p.item.title;
    if (retido) {
      await wallet.debit(tx, { ...ref, amount: p.price, userId: admin.id, type: 'SERVICO_REPASSE', description: `Reembolso: ${t}` });
    } else {
      if (net > 0) await wallet.debit(tx, { ...ref, amount: net, userId: p.item.sellerId, type: 'PAGAMENTO_COMPRA', description: `Reembolso Soko Learn: ${t}` });
      if (p.fee > 0) await wallet.debit(tx, { ...ref, amount: p.fee, userId: admin.id, type: 'DEBITO_COMISSAO', description: `Comissão devolvida: ${t}` });
    }
    await wallet.credit(tx, { ...ref, amount: p.price, userId: p.buyerId, type: 'REEMBOLSO_COMPRA', description: `Reembolso Soko Learn: ${t}` });
  });
}

// Repassa o que já chegou à data. Cada compra é independente; contas suspensas esperam.
async function libertar(prisma, agora = new Date()) {
  const admin = await wallet.getPlatformAdmin(prisma);
  const prontas = await prisma.learnPurchase.findMany({ where: { releasedAt: null, releaseAt: { lte: agora } }, include: { item: true }, orderBy: { releaseAt: 'asc' }, take: 200 });
  let feitas = 0;
  for (const p of prontas) {
    try {
      if (await estaSuspenso(prisma, p.item.sellerId)) continue;
      const net = cent(p.price - p.fee);
      await prisma.$transaction(async (tx) => {
        const r = await tx.learnPurchase.updateMany({ where: { id: p.id, releasedAt: null }, data: { releasedAt: agora } });
        if (!r.count) return;
        // Com disputa aberta desfaz-se tudo: o dinheiro continua retido.
        if (await tx.moduleDispute.count({ where: { type: 'LEARN', refId: p.id, status: 'ABERTA' } })) throw erro('disputa aberta');
        if (net <= 0) return;
        const ref = { referenceType: 'LEARN', referenceId: p.id, amount: net };
        await wallet.debit(tx, { ...ref, userId: admin.id, type: 'SERVICO_REPASSE', description: `Repasse: ${p.item.title}` });
        await wallet.credit(tx, { ...ref, userId: p.item.sellerId, type: 'RECEBIMENTO_VENDA', description: `Venda Soko Learn: ${p.item.title}` });
        feitas++;
      });
    } catch (e) { if (!e.user) logger.error(`[Learn.libertar] ${p.id}: ${e.message}`); }
  }
  return feitas;
}

function scheduleLearnRelease(prisma) {
  const t = setInterval(() => libertar(prisma).catch((e) => logger.error(`[Learn.libertar] ${e.message}`)), 10 * 60 * 1000);
  t.unref?.();
  return t;
}

module.exports = { comprar, reembolsar, libertar, scheduleLearnRelease };
