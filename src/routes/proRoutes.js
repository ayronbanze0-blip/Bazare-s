'use strict';

const router = require('express').Router();
const prisma = require('../config/database');
const wallet = require('../services/walletService');
const pro = require('../services/proService');
const { authenticate } = require('../middleware/auth');
const { walletMoneyLimiter } = require('../middleware/rateLimiter');
const { ok, badRequest, conflict, serverError } = require('../utils/response');
const logger = require('../utils/logger');
const notif = require('../services/notificationService');
const precos = require('../services/precoService');

const fail = (res, e) => {
  if (e instanceof wallet.InsufficientFundsError) return badRequest(res, 'Saldo insuficiente na carteira.');
  logger.error(`[Pro] ${e.message}`);
  return serverError(res);
};

router.get('/me', authenticate, async (req, res) => {
  try {
    const u = await prisma.user.findUnique({ where: { id: req.user.id }, select: { proUntil: true } });
    const limites = await precos.varios(['vagasGratis', 'vagasPro', 'proDiasPromote']);
    ok(res, { ...limites, price: await precos.valor('pro'), proUntil: u.proUntil, active: !!(u.proUntil && u.proUntil > new Date()), freeLeft: await pro.freeLeft(prisma, req.user.id) });
  } catch (e) { fail(res, e); }
});

router.post('/subscribe', authenticate, walletMoneyLimiter, async (req, res) => {
  try {
    const price = await precos.valor('pro');
    if (precos.mudou(req.body.preco, price)) return conflict(res, 'O preço mudou. Actualize a página e confirme o novo valor.');
    const admin = await wallet.getPlatformAdmin(prisma);
    const r = await prisma.$transaction((tx) => pro.subscribe(tx, wallet, { userId: req.user.id, adminId: admin.id, pedidoId: req.body?.pedidoId, price }));
    notif.push(req.user.id, { type: 'ORDER', title: 'Sokofy Pro activo', message: `Válido até ${new Date(r.proUntil).toLocaleDateString('pt-MZ')}.`, link: '/pro', email: true }).catch((e) => logger.warn(`[notif] ${e.message}`));
    ok(res, { proUntil: r.proUntil });
  } catch (e) { fail(res, e); }
});

module.exports = router;
