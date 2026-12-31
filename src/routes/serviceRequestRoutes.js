const router = require('express').Router();
const prisma = require('../config/database');
const logger = require('../utils/logger');
const { authenticate } = require('../middleware/auth');
const { ok, created, badRequest, notFound, serverError, conflict } = require('../utils/response');
const { sanitize } = require('../utils/helpers');
const { transicao } = require('../utils/serviceRequest');
const notif = require('../services/notificationService');
const { estaSuspenso } = require('../utils/suspensos');

const AVISOS = { confirmar: 'Reserva confirmada', propor: 'Recebeu um orçamento', aceitar: 'Orçamento aceite', recusar: 'Pedido recusado', cancelar: 'Pedido cancelado', concluir: 'Serviço concluído', desistir: 'O prestador cancelou o serviço' };
// A notificação nunca faz falhar o pedido.
const avisar = (userId, title, message) => Promise.resolve(notif.push(userId, { type: 'ORDER', title, message, link: '/business?folha=pedidos' })).catch((e) => logger.warn(`[ServiceRequests.notif] ${e.message}`));

const seguro = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (e) { logger.error(`[ServiceRequests] ${e.message}`); serverError(res); }
};

router.get('/mine', authenticate, seguro(async (req, res) => {
  const me = req.user.id;
  const l = await prisma.serviceRequest.findMany({ where: { OR: [{ clientId: me }, { providerId: me }] }, orderBy: { createdAt: 'desc' }, take: 100 });
  const [servicos, pessoas] = await Promise.all([
    prisma.service.findMany({ where: { id: { in: l.map((x) => x.serviceId) } }, select: { id: true, name: true } }),
    prisma.user.findMany({ where: { id: { in: l.flatMap((x) => [x.clientId, x.providerId]) } }, select: { id: true, name: true } }),
  ]);
  const nome = (lista, id) => lista.find((x) => x.id === id)?.name || '';
  ok(res, { items: l.map((x) => ({ ...x, mine: x.providerId === me ? 'provider' : 'client', service: nome(servicos, x.serviceId), other: nome(pessoas, x.providerId === me ? x.clientId : x.providerId) })) });
}));

router.post('/', authenticate, seguro(async (req, res) => {
  const { serviceId, kind, note, date } = req.body || {};
  const texto = typeof note === 'string' ? sanitize(note.trim().slice(0, 500)) : '';
  const quando = date ? new Date(date) : null;
  if (typeof serviceId !== 'string' || !['RESERVA', 'ORCAMENTO'].includes(kind) || texto.length < 3) return badRequest(res, 'Descreva o que precisa.');
  if (quando && !(quando.getTime() > Date.now())) return badRequest(res, 'Escolha uma data futura.');
  if (kind === 'RESERVA' && !quando) return badRequest(res, 'Indique a data e a hora.');
  const s = await prisma.service.findUnique({ where: { id: serviceId }, select: { sellerId: true, active: true } });
  if (!s || !s.active) return notFound(res, 'Serviço não encontrado.');
  if (s.sellerId === req.user.id) return badRequest(res, 'Não pode pedir o seu próprio serviço.');
  if (await estaSuspenso(prisma, s.sellerId)) return notFound(res, 'Serviço não encontrado.');
  const abertos = await prisma.serviceRequest.count({ where: { serviceId, clientId: req.user.id, status: { in: ['PENDENTE', 'PROPOSTA'] } } });
  if (abertos >= 3) return conflict(res, 'Já tem pedidos por responder neste serviço.');
  const hoje = await prisma.serviceRequest.count({ where: { clientId: req.user.id, createdAt: { gte: new Date(Date.now() - 864e5) } } });
  if (hoje >= 20) return conflict(res, 'Atingiu o limite de pedidos por dia. Tente amanhã.');
  const item = await prisma.serviceRequest.create({ data: { serviceId, kind, note: texto, date: quando, clientId: req.user.id, providerId: s.sellerId } });
  await avisar(s.sellerId, kind === 'RESERVA' ? 'Novo pedido de reserva' : 'Novo pedido de orçamento', texto.slice(0, 120));
  created(res, { item }, 'Pedido enviado.');
}));

// Avaliações de um serviço, sem o nome de quem avaliou.
router.get('/service/:serviceId/reviews', authenticate, seguro(async (req, res) => {
  const where = { serviceId: req.params.serviceId, rating: { not: null } };
  const [soma, items] = await Promise.all([
    prisma.serviceRequest.aggregate({ where, _avg: { rating: true }, _count: { rating: true } }),
    prisma.serviceRequest.findMany({ where, select: { id: true, rating: true, review: true }, orderBy: { createdAt: 'desc' }, take: 10 }),
  ]);
  ok(res, { average: soma._avg.rating, count: soma._count.rating, items });
}));

// Uma avaliação por contratação, só do cliente e depois de concluída.
router.post('/:id/review', authenticate, seguro(async (req, res) => {
  const rating = Number(req.body.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) return badRequest(res, 'Escolha de 1 a 5.');
  const review = sanitize(String(req.body.review || '').trim().slice(0, 500)) || null;
  const r = await prisma.serviceRequest.updateMany({ where: { id: req.params.id, clientId: req.user.id, status: 'CONCLUIDO', rating: null }, data: { rating, review } });
  r.count ? ok(res) : conflict(res, 'Este pedido não pode ser avaliado.');
}));

router.patch('/:id', authenticate, seguro(async (req, res) => {
  const p = await prisma.serviceRequest.findUnique({ where: { id: req.params.id } });
  if (!p || ![p.clientId, p.providerId].includes(req.user.id)) return notFound(res);
  const { action, price } = req.body || {};
  const status = transicao(p, req.user.id, action);
  if (!status) return conflict(res, 'Este pedido já não permite essa acção.');
  const valor = Number(price);
  if (action === 'propor' && !(valor > 0 && valor <= 10000000)) return badRequest(res, 'Indique um preço válido.');
  // Só muda se o estado ainda for o que lemos (dois toques não se atropelam).
  const r = await prisma.serviceRequest.updateMany({ where: { id: p.id, status: p.status }, data: { status, ...(action === 'propor' ? { price: valor } : {}) } });
  if (!r.count) return conflict(res, 'O pedido mudou entretanto. Actualize.');
  await avisar(req.user.id === p.clientId ? p.providerId : p.clientId, AVISOS[action], 'Abra Reservas e orçamentos para ver o pedido.');
  ok(res, { status });
}));

module.exports = router;
