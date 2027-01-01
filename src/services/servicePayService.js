'use strict';
// Pagamento de serviços dentro da app: o cliente paga depois de confirmado, o dinheiro fica retido
// na conta da plataforma e passa ao prestador quando o cliente confirma (ou ao fim do prazo).
const prisma = require('../config/database');
const wallet = require('./walletService');
const precos = require('./precoService');
const notif = require('./notificationService');
const logger = require('../utils/logger');

const r2 = (v) => Math.round(v * 100) / 100;
const DIAS_AUTO = Number(process.env.SERVICE_AUTO_RELEASE_DAYS) || 7;
const avisar = (userId, title, message) => Promise.resolve(notif.push(userId, { type: 'ORDER', title, message, link: '/business?folha=pedidos', email: true })).catch((e) => logger.warn(`[ServicePay.notif] ${e.message}`));
const recusa = (message) => Object.assign(new Error(message), { user: true });

async function opcoes() {
  const p = await precos.varios(['servicosPagamento', 'servicosTaxa']);
  return { ligado: p.servicosPagamento === 1, taxa: p.servicosTaxa, diasAuto: DIAS_AUTO };
}

async function pagar(id, clientId, visto) {
  const { ligado, taxa } = await opcoes();
  if (!ligado) throw recusa('O pagamento na aplicação ainda não está disponível.');
  const p = await prisma.serviceRequest.findFirst({ where: { id, clientId } });
  if (!p || p.status !== 'CONFIRMADO' || !(p.price > 0) || p.payStatus) throw recusa('Este pedido não pode ser pago.');
  if (precos.mudou(visto, p.price)) throw recusa('O preço mudou. Actualize a página.');
  const admin = await wallet.getPlatformAdmin(prisma);
  const fee = r2((p.price * taxa) / 100);
  await prisma.$transaction(async (tx) => {
    const r = await tx.serviceRequest.updateMany({ where: { id, status: 'CONFIRMADO', payStatus: null, price: p.price }, data: { payStatus: 'RETIDO', paidAmount: p.price, feeAmount: fee, paidAt: new Date() } });
    if (!r.count) throw recusa('Este pedido já foi pago.');
    const ref = { amount: p.price, referenceType: 'SERVICE', referenceId: id };
    await wallet.debit(tx, { ...ref, userId: clientId, type: 'PAGAMENTO_COMPRA', description: 'Pagamento de serviço (retido até à conclusão)' });
    await wallet.credit(tx, { ...ref, userId: admin.id, type: 'SERVICO_RETIDO', description: 'Serviço retido' });
  });
  avisar(p.providerId, 'Serviço pago', 'O dinheiro fica retido até o cliente confirmar a conclusão.');
}

// Dentro de uma transacção já aberta. `de` é o estado de pagamento exigido; só um pedido ganha.
async function mover(tx, adminId, p, de, paraPrestador) {
  const r = await tx.serviceRequest.updateMany({ where: { id: p.id, payStatus: de }, data: { payStatus: paraPrestador ? 'LIBERTADO' : 'REEMBOLSADO', releasedAt: new Date() } });
  if (!r.count) throw recusa('O pagamento mudou entretanto. Actualize.');
  const ref = { referenceType: 'SERVICE', referenceId: p.id };
  const valor = paraPrestador ? r2(p.paidAmount - p.feeAmount) : p.paidAmount;
  await wallet.debit(tx, { ...ref, amount: valor, userId: adminId, type: 'SERVICO_REPASSE', description: paraPrestador ? 'Repasse de serviço' : 'Reembolso de serviço' });
  await wallet.credit(tx, paraPrestador
    ? { ...ref, amount: valor, userId: p.providerId, type: 'RECEBIMENTO_VENDA', description: 'Recebimento de serviço' }
    : { ...ref, amount: valor, userId: p.clientId, type: 'REEMBOLSO_COMPRA', description: 'Reembolso de serviço' });
}

async function libertar(p, de, paraPrestador) {
  const admin = await wallet.getPlatformAdmin(prisma);
  await prisma.$transaction((tx) => mover(tx, admin.id, p, de, paraPrestador));
  avisar(p.providerId, paraPrestador ? 'Pagamento recebido' : 'Pagamento devolvido ao cliente', paraPrestador ? 'O valor do serviço está na sua carteira.' : 'O serviço não foi pago.');
  avisar(p.clientId, paraPrestador ? 'Pagamento entregue ao prestador' : 'Reembolso de serviço', paraPrestador ? 'Obrigado por confirmar.' : 'O valor voltou à sua carteira.');
}

// O cliente não respondeu: passado o prazo depois de concluído, o prestador recebe.
async function libertarVencidos() {
  const lista = await prisma.serviceRequest.findMany({ where: { status: 'CONCLUIDO', payStatus: 'RETIDO', concludedAt: { lte: new Date(Date.now() - DIAS_AUTO * 864e5) } }, take: 100 });
  for (const p of lista) await libertar(p, 'RETIDO', true).catch((e) => logger.warn(`[ServicePay] ${p.id}: ${e.message}`));
}

module.exports = { opcoes, pagar, mover, libertar, libertarVencidos, avisar, DIAS_AUTO };
