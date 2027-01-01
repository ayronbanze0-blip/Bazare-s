'use strict';
const router = require('express').Router();
const prisma = require('../config/database');
const wallet = require('../services/walletService');
const notif = require('../services/notificationService');
const audit = require('../services/auditService');
const { abrir, resolver } = require('../services/disputaModuloService');
const { authenticate, isAdmin } = require('../middleware/auth');
const { walletMoneyLimiter } = require('../middleware/rateLimiter');
const { ok, created, badRequest, conflict, serverError } = require('../utils/response');
const { sanitize } = require('../utils/helpers');
const logger = require('../utils/logger');

const run = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
  if (e instanceof wallet.InsufficientFundsError) return badRequest(res, 'O vendedor não tem saldo para devolver. A disputa fica aberta.');
  if (e.code === 'P2002') return conflict(res, 'Já abriu uma disputa sobre este pagamento.');
  if (e.user) return badRequest(res, e.message);
  logger.error(`[Disputas] ${e.message}`);
  return serverError(res);
});

router.get('/', authenticate, run(async (req, res) => {
  const where = req.user.role === 'ADMIN' && req.query.todas === '1' ? { status: 'ABERTA' } : { userId: req.user.id };
  ok(res, { disputas: await prisma.moduleDispute.findMany({ where, orderBy: { createdAt: 'desc' }, take: 100 }) });
}));

router.post('/', authenticate, walletMoneyLimiter, run(async (req, res) => {
  const b = req.body;
  await abrir(prisma, { type: b.type, refId: String(b.refId || ''), userId: req.user.id, reason: sanitize(String(b.reason || '')) });
  created(res, {});
}));

router.post('/:id/resolve', authenticate, isAdmin, run(async (req, res) => {
  const b = req.body;
  if (typeof b.aceitar !== 'boolean') return badRequest(res, 'Escolha aceitar ou recusar.');
  const d = await resolver(prisma, req.params.id, { aceitar: b.aceitar, amount: b.amount, resolution: sanitize(String(b.resolution || '')) });
  audit.record(req, 'MODULE_DISPUTE_RESOLVE', { entity: 'ModuleDispute', entityId: d.id });
  Promise.resolve(notif.push(d.userId, { type: 'ORDER', title: b.aceitar ? 'Disputa aceite' : 'Disputa recusada', message: `${d.titulo}${d.refunded ? `: ${d.refunded} MT voltaram à sua carteira.` : ''}`, link: '/carteira', email: true })).catch(() => {});
  ok(res);
}));

module.exports = router;
