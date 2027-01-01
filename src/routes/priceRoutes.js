'use strict';
const router = require('express').Router();
const prisma = require('../config/database');
const precos = require('../services/precoService');
const audit = require('../services/auditService');
const { authenticate, isAdmin } = require('../middleware/auth');
const { ok, badRequest, serverError } = require('../utils/response');
const logger = require('../utils/logger');

const seguro = (fn) => async (req, res) => { try { await fn(req, res); } catch (e) { logger.error(`[Precos] ${e.message}`); serverError(res); } };
const PAGAMENTOS = ['DEBITO_PRO', 'DEBITO_VERIFICACAO', 'DEBITO_PROMOCAO', 'ESTORNO'];

// O que quem tem sessão pagou à plataforma (planos, selo, promoções e anúncios) e as devoluções.
router.get('/history', authenticate, seguro(async (req, res) => {
  const carteira = await prisma.wallet.findUnique({ where: { userId: req.user.id }, select: { id: true } });
  const pagamentos = carteira ? await prisma.walletTransaction.findMany({
    where: { walletId: carteira.id, type: { in: PAGAMENTOS } }, orderBy: { createdAt: 'desc' }, take: 100,
    select: { id: true, type: true, amount: true, description: true, createdAt: true },
  }) : [];
  // O Premium é pago por M-Pesa/e-Mola, fora da carteira: vem da própria subscrição.
  const premium = await prisma.premiumSubscription.findMany({ where: { userId: req.user.id, status: 'PAGA' }, orderBy: { createdAt: 'desc' }, take: 100 });
  const todos = [...pagamentos, ...premium.map((p) => ({ id: p.id, type: 'PREMIUM', amount: p.amount, description: 'Conta Premium (M-Pesa/e-Mola)', createdAt: p.paidAt || p.createdAt }))];
  ok(res, { pagamentos: todos.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 100) });
}));

router.get('/admin', authenticate, isAdmin, seguro(async (req, res) => {
  const itens = await Promise.all(Object.entries(precos.DEFINICOES).map(async ([chave, d]) => ({ chave, rotulo: d.rotulo, min: d.min, max: d.max, omissao: d.omissao, valor: await precos.valor(chave) })));
  ok(res, { itens });
}));

router.put('/admin', authenticate, isAdmin, seguro(async (req, res) => {
  const chave = String(req.body.chave || '');
  const antes = Object.prototype.hasOwnProperty.call(precos.DEFINICOES, chave) ? await precos.valor(chave) : null;
  const erro = await precos.definir(chave, req.body.valor);
  if (erro) return badRequest(res, erro);
  audit.record(req, 'PRICE_UPDATE', { entity: 'PlatformSetting', entityId: chave, oldValue: { valor: antes }, newValue: { valor: Number(req.body.valor) } });
  ok(res);
}));

module.exports = router;
