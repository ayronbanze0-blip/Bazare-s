'use strict';

const router = require('express').Router();
const prisma = require('../config/database');
const wallet = require('../services/walletService');
const notif = require('../services/notificationService');
const { authenticate, isAdmin } = require('../middleware/auth');
const { walletMoneyLimiter } = require('../middleware/rateLimiter');
const { ok, badRequest, serverError } = require('../utils/response');
const logger = require('../utils/logger');
const audit = require('../services/auditService');
const { atribuirSelos, MINUTOS } = require('../services/verificacaoService');

const PRICE = Number(process.env.VERIFICATION_PRICE_MT) || 1500; // taxa de verificação
const fail = (res, e) => {
  if (e instanceof wallet.InsufficientFundsError) return badRequest(res, 'Saldo insuficiente na carteira.');
  logger.error(`[Verificacao] ${e.message}`);
  return serverError(res);
};

router.get('/me', authenticate, async (req, res) => {
  try {
    // Se o servidor esteve a dormir, o selo é atribuído ao abrir o ecrã.
    await atribuirSelos(prisma, notif, { userId: req.user.id });
    const u = await prisma.user.findUnique({ where: { id: req.user.id }, select: { verifiedSeller: true, verificationRequestedAt: true } });
    ok(res, { price: PRICE, minutes: MINUTOS, verified: u.verifiedSeller, pending: !!u.verificationRequestedAt });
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
      await wallet.debit(tx, { ...ref, userId: req.user.id, type: 'DEBITO_VERIFICACAO', description: 'Taxa de verificação' });
      await wallet.credit(tx, { ...ref, userId: admin.id, type: 'CREDITO_VERIFICACAO', description: 'Taxa de verificação recebida' });
      return true;
    });
    done ? ok(res) : badRequest(res, 'Já está verificado ou a verificação está a ser atribuída.');
  } catch (e) { fail(res, e); }
});

router.get('/pending', authenticate, isAdmin, async (req, res) => {
  try {
    ok(res, { users: await prisma.user.findMany({ where: { verifiedSeller: false, verificationRequestedAt: { not: null } }, orderBy: { verificationRequestedAt: 'asc' }, take: 50, select: { id: true, name: true, email: true } }) });
  } catch (e) { fail(res, e); }
});

// O admin só pode antecipar a atribuição; não há recusa.
router.post('/:userId', authenticate, isAdmin, async (req, res) => {
  try {
    if (req.body.approve !== true) return badRequest(res, 'A verificação paga não é recusada.');
    const userId = req.params.userId;
    const r = await prisma.user.updateMany({ where: { id: userId, verificationRequestedAt: { not: null } }, data: { verificationRequestedAt: null, verifiedSeller: true } });
    if (!r.count) return badRequest(res, 'Pedido já tratado.');
    audit.record(req, 'VERIFICATION_APPROVE', { entity: 'User', entityId: userId });
    notif.push(userId, { type: 'SUCCESS', category: 'system', title: 'Verificação', message: 'A sua conta foi verificada.', link: '/verificacao' });
    ok(res);
  } catch (e) { fail(res, e); }
});

module.exports = router;
