const router = require('express').Router();
const prisma = require('../config/database');
const logger = require('../utils/logger');
const { authenticate } = require('../middleware/auth');
const { ok, badRequest, notFound, serverError } = require('../utils/response');
const { sanitize } = require('../utils/helpers');

const seguro = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (e) { logger.error(`[CustomerNotes] ${e.message}`); serverError(res); }
};

router.get('/', authenticate, seguro(async (req, res) => {
  ok(res, { items: await prisma.customerNote.findMany({ where: { sellerId: req.user.id }, take: 500 }) });
}));

router.put('/:buyerId', authenticate, seguro(async (req, res) => {
  const { buyerId } = req.params, sellerId = req.user.id;
  if (typeof req.body?.note !== 'string') return badRequest(res, 'Nota inválida.');
  // Só sobre quem já lhe comprou.
  if (!(await prisma.order.findFirst({ where: { sellerId, buyerId }, select: { id: true } }))) return notFound(res, 'Cliente não encontrado.');
  const note = sanitize(req.body.note.trim().slice(0, 300));
  if (!note) await prisma.customerNote.deleteMany({ where: { sellerId, buyerId } });
  else await prisma.customerNote.upsert({ where: { sellerId_buyerId: { sellerId, buyerId } }, create: { sellerId, buyerId, note }, update: { note } });
  ok(res, { note });
}));

module.exports = router;
