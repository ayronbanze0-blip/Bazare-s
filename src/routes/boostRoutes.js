'use strict';

const router = require('express').Router();
const prisma = require('../config/database');
const wallet = require('../services/walletService');
const { authenticate } = require('../middleware/auth');
const { ok, created, badRequest, notFound, conflict, serverError } = require('../utils/response');
const pro = require('../services/proService');
const logger = require('../utils/logger');
const notif = require('../services/notificationService');

const precos = require('../services/precoService');
const OBJECTIVOS = ['VISITAS', 'ENCOMENDAS'];
async function pacotes() {
  const p = await precos.varios(['promote1', 'promote3', 'promote7', 'promoteServico7', 'promoteServico14', 'promoteServico28']);
  return { produto: { 1: p.promote1, 3: p.promote3, 7: p.promote7 }, servico: { 7: p.promoteServico7, 14: p.promoteServico14, 28: p.promoteServico28 } };
}

// Visitas e encomendas de cada promoção. As visitas de uma promoção terminada ficam fixas na primeira leitura depois do fim.
async function medir(boosts) {
  const ids = [...new Set(boosts.map((b) => b.productId))];
  if (!ids.length) return [];
  const [produtos, servicos] = await Promise.all([
    prisma.product.findMany({ where: { id: { in: ids } }, select: { id: true, views: true } }),
    prisma.service.findMany({ where: { id: { in: ids } }, select: { id: true, views: true } }),
  ]);
  return Promise.all(boosts.map(async ({ viewsStart, viewsEnd, ...b }) => {
    const produto = produtos.find((x) => x.id === b.productId);
    const actual = (produto || servicos.find((x) => x.id === b.productId))?.views;
    const acabou = new Date(b.endsAt) <= new Date();
    let fim = viewsEnd ?? actual;
    if (acabou && viewsEnd == null && actual != null) await prisma.boost.updateMany({ where: { id: b.id, viewsEnd: null }, data: { viewsEnd: actual } });
    const views = viewsStart == null || fim == null ? null : Math.max(0, fim - viewsStart);
    const orders = produto ? await prisma.orderItem.count({ where: { productId: b.productId, order: { status: { not: 'CANCELADA' }, createdAt: { gte: b.createdAt, lte: b.endsAt } } } }) : null;
    return { ...b, views, orders };
  }));
}

// Histórico das promoções de quem tem sessão.
router.get('/', authenticate, async (req, res) => {
  try {
    const boosts = await prisma.boost.findMany({ where: { userId: req.user.id }, orderBy: { createdAt: 'desc' }, take: 30, select: { id: true, productId: true, days: true, paid: true, endsAt: true, createdAt: true, objective: true, viewsStart: true, viewsEnd: true } });
    return ok(res, { boosts: await medir(boosts), precos: await pacotes() });
  } catch (e) {
    logger.error(`[Boost] ${e.message}`);
    return serverError(res);
  }
});

router.post('/', authenticate, async (req, res) => {
  try {
    const days = Number(req.body.days);
    const P = await pacotes();
    if (!(P.produto[days] || P.servico[days]) || !req.body.pedidoId) return badRequest(res, 'Pacote inválido.');
    // «productId» identifica o que se promove: um produto ou um serviço.
    const id = String(req.body.productId), dono = { id, sellerId: req.user.id, active: true };
    const produto = await prisma.product.findFirst({ where: { ...dono, moderationStatus: 'APPROVED' } });
    const p = produto || await prisma.service.findFirst({ where: dono });
    if (!p) return notFound(res, 'Não encontrado ou não aprovado.');
    const amount = (produto ? P.produto : P.servico)[days];
    if (!amount) return badRequest(res, 'Pacote inválido.');
    if (precos.mudou(req.body.preco, amount)) return conflict(res, 'O preço mudou. Actualize a página e confirme o novo valor.');
    const objective = OBJECTIVOS.includes(req.body.objective) ? req.body.objective : 'VISITAS';
    const admin = await wallet.getPlatformAdmin(prisma);
    let endsAt;
    await prisma.$transaction(async (tx) => {
      // Um de cada vez por conta: duas promoções em simultâneo não gastam a mesma grátis nem se sobrepõem.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'boost:' + req.user.id}))`;
      const actual = await (produto ? tx.product : tx.service).findUnique({ where: { id: p.id }, select: { featuredUntil: true } });
      endsAt = new Date(Math.max(Date.now(), actual?.featuredUntil?.getTime() || 0) + days * 864e5);
      const free = days <= (await pro.freeLeft(tx, req.user.id));
      const b = await tx.boost.create({ data: { pedidoId: `${req.user.id}:${String(req.body.pedidoId).slice(0, 60)}`, userId: req.user.id, productId: p.id, days, paid: free ? 0 : amount, endsAt, objective, viewsStart: p.views ?? 0 } });
      if (!free) {
        const ref = { amount, referenceType: 'BOOST', referenceId: b.id };
        await wallet.debit(tx, { ...ref, userId: req.user.id, type: 'DEBITO_PROMOCAO', description: `Promoção (${days} dias): ${p.name}` });
        await wallet.credit(tx, { ...ref, userId: admin.id, type: 'CREDITO_PROMOCAO', description: `Sokofy Promote: ${p.name}` });
      }
      if (produto) await tx.product.update({ where: { id: p.id }, data: { featured: true, featuredUntil: endsAt } });
      else await tx.service.update({ where: { id: p.id }, data: { featuredUntil: endsAt } });
    });
    notif.push(req.user.id, { type: 'ORDER', title: 'Promoção activa', message: `Em destaque até ${endsAt.toLocaleDateString('pt-MZ')}.`, link: '/promote', email: true }).catch((e) => logger.warn(`[notif] ${e.message}`));
    return created(res, { endsAt });
  } catch (e) {
    if (e instanceof wallet.InsufficientFundsError) return badRequest(res, 'Saldo insuficiente na carteira.');
    if (e.code === 'P2002') return conflict(res, 'Este pedido já foi enviado.');
    logger.error(`[Boost] ${e.message}`);
    return serverError(res);
  }
});

module.exports = router;
