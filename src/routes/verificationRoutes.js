'use strict';

const router = require('express').Router();
const prisma = require('../config/database');
const wallet = require('../services/walletService');
const notif = require('../services/notificationService');
const { authenticate, isAdmin } = require('../middleware/auth');
const { walletMoneyLimiter } = require('../middleware/rateLimiter');
const { ok, badRequest, serverError } = require('../utils/response');
const logger = require('../utils/logger');

const PRICE = Number(process.env.VERIFICATION_PRICE_MT) || 1500; // taxa de análise
const fail = (res, e) => {
  if (e instanceof wallet.InsufficientFundsError) return badRequest(res, 'Saldo insuficiente na carteira.');
  logger.error(`[Verificacao] ${e.message}`);
  return serverError(res);
};

router.get('/me', authenticate, async (req, res) => {
  try {
    const u = await prisma.user.findUnique({ where: { id: req.user.id }, select: { verifiedSeller: true, verificationRequestedAt: true } });
    ok(res, { price: PRICE, verified: u.verifiedSeller, pending: !!u.verificationRequestedAt });
  } catch (e) { fail(res, e); }
});

router.post('/', authenticate, walletMoneyLimiter, async (req, res) => {
  try {
    const admin = await wallet.getPlatformAdmin(prisma);
    const done = await prisma.$transaction(async (tx) => {
      // claim atómico: um duplo clique não cobra duas vezes
      const c = await tx.user.updateMany({ where: { id: req.user.id, verifiedSeller: false, verificationRequestedAt: null }, data: { verificationRequestedAt: new Date() } });
      if (!c.count) return false;
      const ref = { amount: PRICE, referenceType: 'VERIFICATION', referenceId: req.user.id };
      await wallet.debit(tx, { ...ref, userId: req.user.id, type: 'DEBITO_VERIFICACAO', description: 'Taxa de análise de verificação' });
      await wallet.credit(tx, { ...ref, userId: admin.id, type: 'CREDITO_VERIFICACAO', description: 'Taxa de análise recebida' });
      return true;
    });
    done ? ok(res) : badRequest(res, 'Já estás verificado ou tens um pedido em análise.');
  } catch (e) { fail(res, e); }
});

router.get('/pending', authenticate, isAdmin, async (req, res) => {
  try {
    ok(res, { users: await prisma.user.findMany({ where: { verifiedSeller: false, verificationRequestedAt: { not: null } }, orderBy: { verificationRequestedAt: 'asc' }, take: 50, select: { id: true, name: true, email: true } }) });
  } catch (e) { fail(res, e); }
});

router.post('/:userId', authenticate, isAdmin, async (req, res) => {
  try {
    const approve = req.body.approve === true;
    const r = await prisma.user.updateMany({ where: { id: req.params.userId, verificationRequestedAt: { not: null } }, data: { verificationRequestedAt: null, ...(approve && { verifiedSeller: true }) } });
    if (!r.count) return badRequest(res, 'Pedido já tratado.');
    notif.push(req.params.userId, { type: 'INFO', category: 'system', title: 'Verificação', message: approve ? 'A tua conta foi verificada.' : 'O teu pedido de verificação foi recusado.', link: '/verificacao' });
    ok(res);
  } catch (e) { fail(res, e); }
});

module.exports = router;
