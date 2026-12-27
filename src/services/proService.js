'use strict';

const PRICE = Number(process.env.PRO_PRICE_MT) || 200; // MT por 30 dias
const FREE_BOOSTS = 4; // promoções de 1 dia incluídas em cada 30 dias
const isPro = async (db, userId) => {
  const u = await db.user.findUnique({ where: { id: userId }, select: { proUntil: true } });
  return !!(u?.proUntil && u.proUntil > new Date());
};
const freeLeft = async (db, userId) => {
  if (!(await isPro(db, userId))) return 0;
  const used = await db.boost.count({ where: { userId, paid: 0, createdAt: { gt: new Date(Date.now() - 30 * 864e5) } } });
  return Math.max(0, FREE_BOOSTS - used);
};
module.exports = { PRICE, FREE_BOOSTS, isPro, freeLeft };
