'use strict';

const precos = require('./precoService');
const PRICE = Number(process.env.PRO_PRICE_MT) || 500; // MT por 30 dias
const FREE_DAYS = 7; // dias de Sokofy Promote incluídos em cada 30 dias
const PREMIUM_DAYS = 30; // Premium: Promote incluído em cada 30 dias
const FREE_ADS = 5, FREE_AD_DAYS = 3; // Premium: anúncios Soko Ads incluídos em cada 30 dias
const isPremium = async (db, userId) => {
  const u = await db.user.findUnique({ where: { id: userId }, select: { isPremium: true, premiumExpiresAt: true } });
  return !!(u?.isPremium && u.premiumExpiresAt && u.premiumExpiresAt > new Date());
};
// Anúncios rejeitados ou cancelados não gastam a oferta.
const freeAdsLeft = async (db, userId) => {
  if (!(await isPremium(db, userId))) return 0;
  const used = await db.adCampaign.count({ where: { ownerId: userId, paid: 0, status: { notIn: ['REJEITADA', 'CANCELADA'] }, createdAt: { gt: new Date(Date.now() - 30 * 864e5) } } });
  return Math.max(0, FREE_ADS - used);
};
const isPro = async (db, userId) => {
  const u = await db.user.findUnique({ where: { id: userId }, select: { proUntil: true } });
  return !!(u?.proUntil && u.proUntil > new Date());
};
const freeLeft = async (db, userId) => {
  const total = (await isPremium(db, userId)) ? PREMIUM_DAYS : (await isPro(db, userId)) ? await precos.valor('proDiasPromote', db) : 0;
  if (!total) return 0;
  const used = await db.boost.aggregate({ _sum: { days: true }, where: { userId, paid: 0, createdAt: { gt: new Date(Date.now() - 30 * 864e5) } } });
  return Math.max(0, total - (used._sum.days || 0));
};
// 30 dias de Pro, dentro de uma transacção. Repetir o mesmo pedidoId não volta a cobrar.
// Sem pedidoId (apps antigas) recusa-se uma segunda cobrança no mesmo minuto.
const subscribe = async (tx, wallet, { userId, adminId, pedidoId, price = PRICE }) => {
  const key = String(pedidoId || '').slice(0, 60);
  // Serializa os pedidos da mesma conta: dois em simultâneo não passam ambos pela verificação.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'pro:' + userId}))`;
  const own = await wallet.getOrCreateWallet(tx, userId);
  const before = await tx.walletTransaction.findFirst({
    where: {
      walletId: own.id, type: 'DEBITO_PRO',
      ...(key ? { referenceId: key } : { createdAt: { gt: new Date(Date.now() - 60000) } })
    }
  });
  const u = await tx.user.findUnique({ where: { id: userId }, select: { proUntil: true } });
  if (before) return { proUntil: u.proUntil, duplicate: true };
  const proUntil = new Date(Math.max(Date.now(), u.proUntil?.getTime() || 0) + 30 * 864e5);
  const ref = { amount: price, referenceType: 'PRO', referenceId: key || userId };
  await wallet.debit(tx, { ...ref, userId, type: 'DEBITO_PRO', description: 'Sokofy Pro (30 dias)' });
  await wallet.credit(tx, { ...ref, userId: adminId, type: 'CREDITO_PRO', description: 'Subscrição Sokofy Pro' });
  await tx.user.update({ where: { id: userId }, data: { proUntil } });
  return { proUntil, duplicate: false };
};
module.exports = { PRICE, FREE_DAYS, isPro, freeLeft, freeAdsLeft, FREE_AD_DAYS, subscribe };
