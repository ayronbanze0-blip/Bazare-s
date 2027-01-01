'use strict';
// Soko Verification: selo pago por mês. É diferente da verificação de conta (identidade), que é requisito.
const router = require('express').Router();
const prisma = require('../config/database');
const wallet = require('../services/walletService');
const { authenticate } = require('../middleware/auth');
const { walletMoneyLimiter } = require('../middleware/rateLimiter');
const { ok, badRequest, conflict, serverError } = require('../utils/response');
const logger = require('../utils/logger');
const precos = require('../services/precoService');
const audit = require('../services/auditService');

const MINIMO = 100000; // seguidores: acima disto o selo é permanente e grátis
const PERMANENTE = new Date('2099-12-31T00:00:00Z');
const run = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e instanceof wallet.InsufficientFundsError) return badRequest(res, 'Saldo insuficiente na carteira.');
  logger.error(`[SokoVerification] ${e.message}`);
  return serverError(res);
});

router.get('/ativos', run(async (req, res) => {
  const l = await prisma.user.findMany({ where: { active: true, OR: [
    { sokoVerifiedUntil: { gt: new Date() }, verifiedSeller: true },
    { isPremium: true, premiumExpiresAt: { gt: new Date() }, verificationSuspendedAt: null } // o Premium inclui o selo enquanto durar
  ] }, select: { id: true }, take: 5000 });
  ok(res, { ids: l.map((u) => u.id) });
}));

router.get('/me', authenticate, run(async (req, res) => {
  const seguidores = await prisma.follow.count({ where: { bazar: { sellerId: req.user.id } } });
  // Uma vez atribuído fica gravado: não se perde se os seguidores descerem.
  if (seguidores > MINIMO) await prisma.user.updateMany({ where: { id: req.user.id, verifiedSeller: true }, data: { sokoVerifiedUntil: PERMANENTE } });
  const u = await prisma.user.findUnique({ where: { id: req.user.id }, select: { verifiedSeller: true, sokoVerifiedUntil: true, verificationSuspendedAt: true } });
  const fim = u.sokoVerifiedUntil;
  const estado = u.verificationSuspendedAt && !u.verifiedSeller ? 'SUSPENSO' : !fim ? 'SEM_SELO' : fim >= PERMANENTE ? 'PERMANENTE' : fim <= new Date() ? 'EXPIRADO' : fim - Date.now() <= 5 * 864e5 ? 'A_EXPIRAR' : 'ACTIVO';
  ok(res, { estado, price: await precos.valor('selo'), contaVerificada: u.verifiedSeller, until: u.sokoVerifiedUntil, active: u.verifiedSeller && u.sokoVerifiedUntil > new Date(), permanente: u.sokoVerifiedUntil >= PERMANENTE, seguidores, minimo: MINIMO });
}));

router.post('/', authenticate, walletMoneyLimiter, run(async (req, res) => {
  const key = String(req.body.pedidoId || '').slice(0, 60);
  if (!key) return badRequest(res, 'Pedido inválido.');
  const u = await prisma.user.findUnique({ where: { id: req.user.id }, select: { verifiedSeller: true, sokoVerifiedUntil: true, sokoVerifiedPedido: true } });
  if (!u.verifiedSeller) return badRequest(res, 'Primeiro faça a verificação de conta.');
  if (u.sokoVerifiedUntil >= PERMANENTE) return badRequest(res, 'O seu selo já é permanente.');
  if (u.sokoVerifiedPedido === key) return ok(res, { until: u.sokoVerifiedUntil });
  const PRICE = await precos.valor('selo');
  if (precos.mudou(req.body.preco, PRICE)) return conflict(res, 'O preço mudou. Actualize a página e confirme o novo valor.');
  const admin = await wallet.getPlatformAdmin(prisma);
  const until = new Date(Math.max(Date.now(), u.sokoVerifiedUntil?.getTime() || 0) + 30 * 864e5);
  const done = await prisma.$transaction(async (tx) => {
    // Só actualiza se ninguém mexeu entretanto: um duplo pedido não cobra duas vezes.
    const c = await tx.user.updateMany({ where: { id: req.user.id, sokoVerifiedUntil: u.sokoVerifiedUntil }, data: { sokoVerifiedUntil: until, sokoVerifiedPedido: key } });
    if (!c.count) return false;
    const ref = { amount: PRICE, referenceType: 'SOKO_VERIFICATION', referenceId: req.user.id };
    await wallet.debit(tx, { ...ref, userId: req.user.id, type: 'DEBITO_VERIFICACAO', description: 'Soko Verification (30 dias)' });
    await wallet.credit(tx, { ...ref, userId: admin.id, type: 'CREDITO_VERIFICACAO', description: 'Soko Verification recebida' });
    return true;
  });
  if (done) audit.record(req, 'SOKO_VERIFICATION_PAID', { entity: 'User', entityId: req.user.id });
  done ? ok(res, { until }) : badRequest(res, 'Pedido já em curso. Actualize a página.');
}));

module.exports = router;
