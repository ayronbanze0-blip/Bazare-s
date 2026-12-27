'use strict';

const router = require('express').Router();
const prisma = require('../config/database');
const wallet = require('../services/walletService');
const pro = require('../services/proService');
const { authenticate } = require('../middleware/auth');
const { walletMoneyLimiter } = require('../middleware/rateLimiter');
const { ok, badRequest, serverError } = require('../utils/response');
const logger = require('../utils/logger');

const fail = (res, e) => {
  if (e instanceof wallet.InsufficientFundsError) return badRequest(res, 'Saldo insuficiente na carteira.');
  logger.error(`[Pro] ${e.message}`);
  return serverError(res);
};

router.get('/me', authenticate, async (req, res) => {
  try {
    const u = await prisma.user.findUnique({ where: { id: req.user.id }, select: { proUntil: true } });
    ok(res, { price: pro.PRICE, proUntil: u.proUntil, active: !!(u.proUntil && u.proUntil > new Date()), freeLeft: await pro.freeLeft(prisma, req.user.id) });
  } catch (e) { fail(res, e); }
});

router.post('/subscribe', authenticate, walletMoneyLimiter, async (req, res) => {
  try {
    const admin = await wallet.getPlatformAdmin(prisma);
    const proUntil = await prisma.$transaction(async (tx) => {
      const u = await tx.user.findUnique({ where: { id: req.user.id }, select: { proUntil: true } });
      const end = new Date(Math.max(Date.now(), u.proUntil?.getTime() || 0) + 30 * 864e5);
      const ref = { amount: pro.PRICE, referenceType: 'PRO', referenceId: req.user.id };
      await wallet.debit(tx, { ...ref, userId: req.user.id, type: 'DEBITO_PRO', description: 'Sokofy Pro (30 dias)' });
      await wallet.credit(tx, { ...ref, userId: admin.id, type: 'CREDITO_PRO', description: 'Subscrição Sokofy Pro' });
      await tx.user.update({ where: { id: req.user.id }, data: { proUntil: end } });
      return end;
    });
    ok(res, { proUntil });
  } catch (e) { fail(res, e); }
});

module.exports = router;
