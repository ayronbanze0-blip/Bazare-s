'use strict';

const router = require('express').Router();
const crypto = require('crypto');
const prisma = require('../config/database');
const wallet = require('../services/walletService');
const { authenticate, isAdmin } = require('../middleware/auth');
const { walletMoneyLimiter } = require('../middleware/rateLimiter');
const { ok, created, badRequest, forbidden, notFound, conflict, serverError } = require('../utils/response');
const { sanitize } = require('../utils/helpers');
const logger = require('../utils/logger');

// Comissão da plataforma por bilhete (%), descontada no repasse ao organizador.
const FEE_PCT = Number(process.env.EVENT_FEE_PCT) || 5;
const txt = (v, max) => sanitize(String(v || '')).trim().slice(0, max);
const run = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e instanceof wallet.InsufficientFundsError) return badRequest(res, 'Saldo insuficiente.');
  if (e.code === 'P2002') return conflict(res, 'Este pedido já foi enviado.');
  if (e.user) return badRequest(res, e.message);
  logger.error(`[Events] ${e.message}`);
  return serverError(res);
});
const erro = (m) => Object.assign(new Error(m), { user: true });

router.get('/', authenticate, run(async (req, res) => {
  const admin = req.user.role === 'ADMIN';
  const [events, mine, tickets] = await Promise.all([
    prisma.event.findMany({ where: admin ? { status: 'APROVADO' } : { status: 'APROVADO', startsAt: { gt: new Date() } }, orderBy: { startsAt: 'asc' }, take: 50 }),
    prisma.event.findMany({ where: { organizerId: req.user.id }, orderBy: { createdAt: 'desc' } }),
    prisma.ticket.findMany({ where: { buyerId: req.user.id, refunded: false }, include: { event: { select: { title: true, startsAt: true, place: true } } }, orderBy: { createdAt: 'desc' } })
  ]);
  ok(res, { events, mine, tickets, feePct: FEE_PCT });
}));

router.post('/', authenticate, run(async (req, res) => {
  const b = req.body, startsAt = new Date(b.startsAt), price = Math.round(Number(b.price) * 100) / 100, capacity = Math.floor(Number(b.capacity));
  const data = { organizerId: req.user.id, title: txt(b.title, 100), description: txt(b.description, 2000), place: txt(b.place, 120), startsAt, price, capacity, status: 'APROVADO' };
  if (!data.title || !data.description || !data.place || !(startsAt > new Date()) || !(price >= 0 && price <= 100000) || !(capacity > 0 && capacity <= 5000)) return badRequest(res, 'Verifica os campos (data futura, até 5000 lugares).');
  await prisma.event.create({ data });
  created(res, {});
}));

router.post('/:id/buy', authenticate, walletMoneyLimiter, run(async (req, res) => {
  const name = txt(req.body.name, 80);
  if (!name || !req.body.pedidoId) return badRequest(res, 'Indica o nome no bilhete.');
  const e = await prisma.event.findUnique({ where: { id: req.params.id } });
  if (!e) return notFound(res);
  const admin = await wallet.getPlatformAdmin(prisma);
  await prisma.$transaction(async (tx) => {
    const c = await tx.event.updateMany({ where: { id: e.id, status: 'APROVADO', startsAt: { gt: new Date() }, sold: { lt: e.capacity } }, data: { sold: { increment: 1 } } });
    if (!c.count) throw erro('Bilhetes esgotados ou evento indisponível.');
    const t = await tx.ticket.create({ data: { pedidoId: `${req.user.id}:${txt(req.body.pedidoId, 60)}`, eventId: e.id, buyerId: req.user.id, name, code: crypto.randomBytes(8).toString('hex'), price: e.price, fee: Math.round(e.price * FEE_PCT) / 100 } });
    if (e.price > 0) {
      const ref = { amount: e.price, referenceType: 'TICKET', referenceId: t.id };
      await wallet.debit(tx, { ...ref, userId: req.user.id, type: 'PAGAMENTO_COMPRA', description: `Bilhete: ${e.title}` });
      await wallet.credit(tx, { ...ref, userId: admin.id, type: 'EVENTO_RETIDO', description: `Retido até ao evento: ${e.title}` });
    }
  });
  created(res, {});
}));

router.post('/:id/checkin', authenticate, run(async (req, res) => {
  const where = { code: String(req.body.code || ''), eventId: req.params.id, refunded: false, event: { organizerId: req.user.id, status: 'APROVADO' } };
  const r = await prisma.ticket.updateMany({ where: { ...where, usedAt: null }, data: { usedAt: new Date() } });
  if (!r.count) return badRequest(res, 'Bilhete inválido ou já usado.');
  ok(res, { name: (await prisma.ticket.findFirst({ where }))?.name });
}));

// Repasse ao organizador, depois do evento (admin).
router.post('/:id/settle', authenticate, isAdmin, run(async (req, res) => {
  const admin = await wallet.getPlatformAdmin(prisma);
  await prisma.$transaction(async (tx) => {
    const c = await tx.event.updateMany({ where: { id: req.params.id, status: 'APROVADO', startsAt: { lt: new Date() } }, data: { status: 'LIQUIDADO' } });
    if (!c.count) throw erro('O evento ainda não aconteceu ou já foi tratado.');
    const e = await tx.event.findUnique({ where: { id: req.params.id } });
    const sum = await tx.ticket.aggregate({ where: { eventId: e.id, refunded: false }, _sum: { price: true, fee: true } });
    const amount = Math.round(((sum._sum.price || 0) - (sum._sum.fee || 0)) * 100) / 100; // a comissão fica na conta da plataforma
    if (amount > 0) {
      const ref = { amount, referenceType: 'EVENT', referenceId: e.id };
      await wallet.debit(tx, { ...ref, userId: admin.id, type: 'EVENTO_REPASSE', description: `Repasse: ${e.title}` });
      await wallet.credit(tx, { ...ref, userId: e.organizerId, type: 'RECEBIMENTO_VENDA', description: `Bilhetes: ${e.title}` });
    }
  });
  ok(res);
}));

// Cancelar: reembolsa todos os bilhetes.
router.post('/:id/cancel', authenticate, run(async (req, res) => {
  const e = await prisma.event.findUnique({ where: { id: req.params.id } });
  if (!e) return notFound(res);
  if (e.organizerId !== req.user.id && req.user.role !== 'ADMIN') return forbidden(res);
  const admin = await wallet.getPlatformAdmin(prisma);
  await prisma.$transaction(async (tx) => {
    const c = await tx.event.updateMany({ where: { id: e.id, status: { in: ['PENDENTE', 'APROVADO'] } }, data: { status: 'CANCELADO' } });
    if (!c.count) throw erro('Este evento já não pode ser cancelado.');
    for (const t of await tx.ticket.findMany({ where: { eventId: e.id, refunded: false } })) {
      await tx.ticket.update({ where: { id: t.id }, data: { refunded: true } });
      if (t.price > 0) {
        const ref = { amount: t.price, referenceType: 'TICKET', referenceId: t.id };
        await wallet.debit(tx, { ...ref, userId: admin.id, type: 'EVENTO_REPASSE', description: `Reembolso: ${e.title}` });
        await wallet.credit(tx, { ...ref, userId: t.buyerId, type: 'REEMBOLSO_COMPRA', description: `Evento cancelado: ${e.title}` });
      }
    }
  }, { timeout: 60000 });
  ok(res);
}));

module.exports = router;
