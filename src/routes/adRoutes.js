'use strict';

const router = require('express').Router();
const prisma = require('../config/database');
const wallet = require('../services/walletService');
const { authenticate, isAdmin } = require('../middleware/auth');
const { walletMoneyLimiter } = require('../middleware/rateLimiter');
const { ok, created, badRequest, conflict, serverError } = require('../utils/response');
const { sanitize } = require('../utils/helpers');
const logger = require('../utils/logger');

const DIA = Number(process.env.ADS_PRICE_DAY_MT) || 200;
const txt = (v, max) => sanitize(String(v || '')).trim().slice(0, max);
const url = (v) => { try { const u = new URL(String(v)); return u.protocol === 'https:' ? u.href.slice(0, 500) : null; } catch { return null; } };
const run = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e instanceof wallet.InsufficientFundsError) return badRequest(res, 'Saldo insuficiente.');
  if (e.code === 'P2002') return conflict(res, 'Este pedido já foi enviado.');
  logger.error(`[Ads] ${e.message}`);
  return serverError(res);
});

// Público: um anúncio activo ao acaso; conta a impressão.
router.get('/serve', run(async (req, res) => {
  const where = { status: 'APROVADA', endsAt: { gt: new Date() } };
  const n = await prisma.adCampaign.count({ where });
  if (!n) return ok(res, { ad: null });
  const ad = await prisma.adCampaign.findFirst({ where, skip: Math.floor(Math.random() * n), select: { id: true, title: true, text: true, link: true, imageUrl: true } });
  if (ad) await prisma.adCampaign.updateMany({ where: { id: ad.id }, data: { views: { increment: 1 } } });
  ok(res, { ad });
}));

router.post('/:id/click', run(async (req, res) => {
  await prisma.adCampaign.updateMany({ where: { id: req.params.id, status: 'APROVADA' }, data: { clicks: { increment: 1 } } });
  ok(res);
}));

router.get('/', authenticate, run(async (req, res) => {
  const [mine, pending] = await Promise.all([
    prisma.adCampaign.findMany({ where: { ownerId: req.user.id }, orderBy: { createdAt: 'desc' } }),
    req.user.role === 'ADMIN' ? prisma.adCampaign.findMany({ where: { status: 'PENDENTE' }, orderBy: { createdAt: 'asc' } }) : []
  ]);
  ok(res, { mine, pending, pricePerDay: DIA });
}));

router.post('/', authenticate, walletMoneyLimiter, run(async (req, res) => {
  const b = req.body, days = Math.floor(Number(b.days));
  const data = { ownerId: req.user.id, title: txt(b.title, 80), text: txt(b.text, 200), link: url(b.link), imageUrl: b.imageUrl ? url(b.imageUrl) : null, days };
  if (!b.pedidoId || !data.title || !data.text || !data.link || !(days >= 1 && days <= 30)) return badRequest(res, 'Verifica os campos (link https, 1 a 30 dias).');
  const admin = await wallet.getPlatformAdmin(prisma);
  const amount = days * DIA;
  await prisma.$transaction(async (tx) => {
    const c = await tx.adCampaign.create({ data: { ...data, paid: amount, pedidoId: `${req.user.id}:${txt(b.pedidoId, 60)}` } });
    const ref = { amount, referenceType: 'AD', referenceId: c.id };
    await wallet.debit(tx, { ...ref, userId: req.user.id, type: 'DEBITO_PROMOCAO', description: `Sokofy Ads: ${c.title}` });
    await wallet.credit(tx, { ...ref, userId: admin.id, type: 'CREDITO_PROMOCAO', description: `Campanha: ${c.title}` });
  });
  created(res, {});
}));

// Aprovar, ou rejeitar com reembolso total (admin).
router.post('/:id/review', authenticate, isAdmin, run(async (req, res) => {
  const c = await prisma.adCampaign.findUnique({ where: { id: req.params.id } });
  if (!c) return badRequest(res, 'Campanha inexistente.');
  const approve = req.body.approve === true;
  const admin = await wallet.getPlatformAdmin(prisma);
  const done = await prisma.$transaction(async (tx) => {
    const r = await tx.adCampaign.updateMany({ where: { id: c.id, status: 'PENDENTE' }, data: approve ? { status: 'APROVADA', endsAt: new Date(Date.now() + c.days * 864e5) } : { status: 'REJEITADA' } });
    if (!r.count) return false;
    if (!approve) {
      const ref = { amount: c.paid, referenceType: 'AD', referenceId: c.id };
      await wallet.debit(tx, { ...ref, userId: admin.id, type: 'DEBITO_PROMOCAO', description: `Reembolso de campanha: ${c.title}` });
      await wallet.credit(tx, { ...ref, userId: c.ownerId, type: 'ESTORNO', description: `Campanha rejeitada: ${c.title}` });
    }
    return true;
  });
  done ? ok(res) : badRequest(res, 'Campanha já tratada.');
}));

module.exports = router;
