'use strict';
// Disputas de bilhetes, cursos e anúncios. Enquanto há uma disputa ABERTA o
// dinheiro retido não é repassado. Quem decide é o administrador.
const wallet = require('./walletService');
const learn = require('./learnService');

const DIA = 864e5;
const cent = (v) => Math.round(v * 100) / 100;
const erro = (m) => Object.assign(new Error(m), { user: true });

// Confirma o direito, tranca a linha (para não cruzar com um repasse) e cria.
async function abrir(prisma, { type, refId, userId, reason }) {
  if (String(reason || '').trim().length < 10) throw erro('Explique o que aconteceu (pelo menos 10 letras).');
  return prisma.$transaction(async (tx) => {
    let titulo, valor;
    if (type === 'TICKET') {
      const t = await tx.ticket.findFirst({ where: { id: refId, buyerId: userId, refunded: false }, include: { event: true } });
      if (!t || !(t.price > 0)) throw erro('Este bilhete não permite abrir disputa.');
      const c = await tx.event.updateMany({ where: { id: t.eventId, status: 'APROVADO' }, data: { sold: { increment: 0 } } });
      if (!c.count) throw erro('O dinheiro deste evento já foi tratado. Fale com o suporte.');
      titulo = t.event.title; valor = t.price;
    } else if (type === 'LEARN') {
      await tx.learnPurchase.updateMany({ where: { id: refId, buyerId: userId }, data: { progress: { increment: 0 } } });
      const p = await tx.learnPurchase.findFirst({ where: { id: refId, buyerId: userId }, include: { item: true } });
      const retido = p && p.releaseAt && !p.releasedAt;
      if (!p || !(p.price > 0) || (!retido && Date.now() - (p.releasedAt || p.createdAt) > 7 * DIA)) throw erro('O prazo para abrir disputa desta compra já passou.');
      titulo = p.item.title; valor = p.price;
    } else if (type === 'AD') {
      const c = await tx.adCampaign.findFirst({ where: { id: refId, ownerId: userId } });
      valor = c ? cent(c.billing === 'DIA' ? c.paid : c.spent) : 0;
      if (!(valor > 0) || ['REJEITADA', 'PENDENTE'].includes(c.status) || (c.endsAt && Date.now() - c.endsAt > 30 * DIA)) throw erro('Esta campanha não permite abrir disputa.');
      titulo = c.title;
    } else throw erro('Tipo de disputa inválido.');
    return tx.moduleDispute.create({ data: { type, refId, userId, titulo, valor, reason: String(reason).trim().slice(0, 1000) } });
  });
}

// aceitar=false fecha sem mexer no dinheiro. Nos anúncios pode devolver só uma parte.
async function resolver(prisma, id, { aceitar, resolution, amount }) {
  const d = await prisma.moduleDispute.findUnique({ where: { id } });
  if (!d || d.status !== 'ABERTA') throw erro('Esta disputa já foi resolvida.');
  const fecho = { status: aceitar ? 'ACEITE' : 'RECUSADA', resolution: String(resolution || '').trim().slice(0, 500), resolvedAt: new Date() };
  const fechar = async (tx, extra) => {
    const r = await tx.moduleDispute.updateMany({ where: { id, status: 'ABERTA' }, data: { ...fecho, ...extra } });
    if (!r.count) throw erro('Esta disputa já foi resolvida.');
  };
  if (!aceitar) { await fechar(prisma, { refunded: 0 }); return { ...d, ...fecho, refunded: 0 }; }
  const admin = await wallet.getPlatformAdmin(prisma);
  let devolvido = 0;
  if (d.type === 'LEARN') {
    const p = await prisma.learnPurchase.findUnique({ where: { id: d.refId }, include: { item: true } });
    // Se já não existe, o criador reembolsou entretanto: só se fecha.
    if (p) { await learn.reembolsar(prisma, p); devolvido = p.price; }
    await fechar(prisma, { refunded: devolvido });
  } else {
    await prisma.$transaction(async (tx) => {
      await fechar(tx, {});
      if (d.type === 'TICKET') {
        const t = await tx.ticket.findUnique({ where: { id: d.refId }, include: { event: true } });
        if (!t || t.refunded) return;
        const c = await tx.event.updateMany({ where: { id: t.eventId, status: 'APROVADO' }, data: { sold: { decrement: 1 } } });
        if (!c.count) throw erro('O dinheiro deste evento já foi tratado.');
        const r = await tx.ticket.updateMany({ where: { id: t.id, refunded: false }, data: { refunded: true } });
        if (!r.count) throw erro('O bilhete já foi reembolsado.');
        devolvido = t.price;
        const ref = { amount: devolvido, referenceType: 'TICKET', referenceId: t.id };
        await wallet.debit(tx, { ...ref, userId: admin.id, type: 'EVENTO_REPASSE', description: `Disputa: ${t.event.title}` });
        await wallet.credit(tx, { ...ref, userId: d.userId, type: 'REEMBOLSO_COMPRA', description: `Disputa aceite: ${t.event.title}` });
      } else {
        const pedido = amount === undefined || amount === null || amount === '' ? d.valor : cent(Number(amount));
        if (!(pedido > 0 && pedido <= d.valor)) throw erro(`O valor a devolver vai até ${d.valor} MT.`);
        devolvido = pedido;
        const ref = { amount: devolvido, referenceType: 'AD', referenceId: d.refId };
        await wallet.debit(tx, { ...ref, userId: admin.id, type: 'DEBITO_PROMOCAO', description: `Disputa: ${d.titulo}` });
        await wallet.credit(tx, { ...ref, userId: d.userId, type: 'ESTORNO', description: `Disputa aceite: ${d.titulo}` });
      }
      await tx.moduleDispute.update({ where: { id }, data: { refunded: devolvido } });
    });
  }
  return { ...d, ...fecho, refunded: devolvido };
}

module.exports = { abrir, resolver };
