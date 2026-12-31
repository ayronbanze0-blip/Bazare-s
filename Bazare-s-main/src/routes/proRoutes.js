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
    const r = await prisma.$transaction((tx) => pro.subscribe(tx, wallet, { userId: req.user.id, adminId: admin.id, pedidoId: req.body?.pedidoId }));
    ok(res, { proUntil: r.proUntil });
  } catch (e) { fail(res, e); }
});

module.exports = router;
