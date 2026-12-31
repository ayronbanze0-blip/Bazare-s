'use strict';

const router = require('express').Router();
const prisma = require('../config/database');
const wallet = require('../services/walletService');
const { authenticate } = require('../middleware/auth');
const { ok, created, badRequest, notFound, conflict, serverError } = require('../utils/response');
const pro = require('../services/proService');
const logger = require('../utils/logger');

const PACOTES = { 1: 50, 3: 120, 7: 250 }; // dias: MT

// Histórico das promoções de quem tem sessão.
router.get('/', authenticate, async (req, res) => {
  try {
    const boosts = await prisma.boost.findMany({ where: { userId: req.user.id }, orderBy: { createdAt: 'desc' }, take: 30, select: { id: true, productId: true, days: true, paid: true, endsAt: true, createdAt: true } });
    return ok(res, { boosts });
  } catch (e) {
    logger.error(`[Boost] ${e.message}`);
    return serverError(res);
  }
});

router.post('/', authenticate, async (req, res) => {
  try {
    const days = Number(req.body.days), amount = PACOTES[days];
    if (!amount || !req.body.pedidoId) return badRequest(res, 'Pacote inválido.');
    // «productId» identifica o que se promove: um produto ou um serviço.
    const id = String(req.body.productId), dono = { id, sellerId: req.user.id, active: true };
    const produto = await prisma.product.findFirst({ where: { ...dono, moderationStatus: 'APPROVED' } });
    const p = produto || await prisma.service.findFirst({ where: dono });
    if (!p) return notFound(res, 'Não encontrado ou não aprovado.');
    const admin = await wallet.getPlatformAdmin(prisma);
    let endsAt;
    await prisma.$transaction(async (tx) => {
      // Um de cada vez por conta: duas promoções em simultâneo não gastam a mesma grátis nem se sobrepõem.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'boost:' + req.user.id}))`;
      const actual = await (produto ? tx.product : tx.service).findUnique({ where: { id: p.id }, select: { featuredUntil: true } });
      endsAt = new Date(Math.max(Date.now(), actual?.featuredUntil?.getTime() || 0) + days * 864e5);
      const free = days === 1 && (await pro.freeLeft(tx, req.user.id)) > 0;
      const b = await tx.boost.create({ data: { pedidoId: `${req.user.id}:${String(req.body.pedidoId).slice(0, 60)}`, userId: req.user.id, productId: p.id, days, paid: free ? 0 : amount, endsAt } });
      if (!free) {
        const ref = { amount, referenceType: 'BOOST', referenceId: b.id };
        await wallet.debit(tx, { ...ref, userId: req.user.id, type: 'DEBITO_PROMOCAO', description: `Promoção (${days} dias): ${p.name}` });
        await wallet.credit(tx, { ...ref, userId: admin.id, type: 'CREDITO_PROMOCAO', description: `Sokofy Promote: ${p.name}` });
      }
      if (produto) await tx.product.update({ where: { id: p.id }, data: { featured: true, featuredUntil: endsAt } });
      else await tx.service.update({ where: { id: p.id }, data: { featuredUntil: endsAt } });
    });
    return created(res, { endsAt });
  } catch (e) {
    if (e instanceof wallet.InsufficientFundsError) return badRequest(res, 'Saldo insuficiente na carteira.');
    if (e.code === 'P2002') return conflict(res, 'Este pedido já foi enviado.');
    logger.error(`[Boost] ${e.message}`);
    return serverError(res);
  }
});

module.exports = router;
