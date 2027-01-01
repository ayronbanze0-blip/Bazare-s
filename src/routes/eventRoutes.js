'use strict';

const router = require('express').Router();
const notif = require('../services/notificationService');
const { semSuspensos, estaSuspenso } = require('../utils/suspensos');
const crypto = require('crypto');
const prisma = require('../config/database');
const wallet = require('../services/walletService');
const { authenticate, isAdmin } = require('../middleware/auth');
const { walletMoneyLimiter } = require('../middleware/rateLimiter');
const { ok, created, badRequest, forbidden, notFound, conflict, serverError } = require('../utils/response');
const { sanitize } = require('../utils/helpers');
const logger = require('../utils/logger');
const audit = require('../services/auditService');
const fs = require('fs');
const uploadSvc = require('../services/uploadService');
const { uploadLimiter } = require('../middleware/rateLimiter');
const { assinatura, empresaDe } = require('../services/identidadeService');

// Comissão da plataforma por bilhete (%), descontada no repasse ao organizador.
const FEE_PCT = Number(process.env.EVENT_FEE_PCT) || 5;
// Taxa (%) que não volta quando é o comprador a pedir o reembolso por mudança de data.
const REFUND_FEE_PCT = Number(process.env.EVENT_REFUND_FEE_PCT) || 6;
const txt = (v, max) => sanitize(String(v || '')).trim().slice(0, max);
// Até 5 tipos de bilhete; devolve null quando o evento tem um só preço.
function tipos(lista) {
  if (!Array.isArray(lista) || !lista.length) return null;
  const out = lista.map((t) => ({ name: txt(t?.name, 30), price: Math.round(Number(t?.price) * 100) / 100, capacity: Math.floor(Number(t?.capacity)) }));
  const mau = out.length > 5 || new Set(out.map((t) => t.name.toLowerCase())).size !== out.length
    || out.some((t) => !t.name || !(t.price >= 0 && t.price <= 100000) || !(t.capacity > 0));
  if (mau) throw Object.assign(new Error('Verifica os tipos de bilhete (até 5, com nomes diferentes).'), { user: true });
  return out;
}
const run = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e instanceof wallet.InsufficientFundsError) return badRequest(res, 'Saldo insuficiente.');
  if (e.code === 'P2002') return conflict(res, 'Este pedido já foi enviado.');
  if (e.user) return badRequest(res, e.message);
  logger.error(`[Events] ${e.message}`);
  return serverError(res);
});
const erro = (m) => Object.assign(new Error(m), { user: true });
// A notificação nunca faz falhar a operação.
const avisar = (userId, title, message) => Promise.resolve(notif.push(userId, { type: 'ORDER', title, message, link: '/eventos', email: true })).catch((e) => logger.warn(`[Events.notif] ${e.message}`));

router.get('/', authenticate, run(async (req, res) => {
  const admin = req.user.role === 'ADMIN';
  const [events, mine, tickets] = await Promise.all([
    prisma.event.findMany({ where: admin ? { status: 'APROVADO' } : { status: 'APROVADO', startsAt: { gt: new Date() } }, orderBy: { startsAt: 'asc' }, take: 50 }),
    prisma.event.findMany({ where: { organizerId: req.user.id }, orderBy: { createdAt: 'desc' } }),
    prisma.ticket.findMany({ where: { buyerId: req.user.id, refunded: false }, include: { event: { select: { id: true, title: true, startsAt: true, dateChangedAt: true, place: true, imageUrl: true } } }, orderBy: { createdAt: 'desc' } })
  ]);
  ok(res, { events: admin ? events : await semSuspensos(prisma, events, 'organizerId'), mine, tickets, feePct: FEE_PCT, refundFeePct: REFUND_FEE_PCT });
}));

// Em multipart os tipos de bilhete chegam como texto JSON.
const lerJson = (v) => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { throw erro('Verifica os tipos de bilhete.'); } };

router.post('/', authenticate, uploadLimiter, uploadSvc.upload.single('image'), run(async (req, res) => {
  // O ficheiro temporário sai sempre, mesmo quando o pedido é recusado.
  if (req.file) res.on('finish', () => fs.unlink(req.file.path, () => {}));
  const b = req.body, startsAt = new Date(b.startsAt), ticketTypes = tipos(lerJson(b.ticketTypes));
  // Com tipos, o preço mostrado é o mais baixo e a lotação é a soma.
  const price = ticketTypes ? Math.min(...ticketTypes.map((t) => t.price)) : Math.round(Number(b.price) * 100) / 100;
  const capacity = ticketTypes ? ticketTypes.reduce((s, t) => s + t.capacity, 0) : Math.floor(Number(b.capacity));
  const data = { organizerId: req.user.id, title: txt(b.title, 100), description: txt(b.description, 2000), place: txt(b.place, 120), startsAt, price, capacity, status: 'APROVADO', maxPerBuyer: Math.min(Math.max(Math.floor(Number(b.maxPerBuyer)) || 0, 0), 100) || null };
  if (!data.title || !data.description || !data.place || !(startsAt > new Date()) || !(price >= 0 && price <= 100000) || !(capacity > 0 && capacity <= 5000)) return badRequest(res, 'Verifica os campos (data futura, até 5000 lugares).');
  if (ticketTypes) data.ticketTypes = ticketTypes;
  data.category = txt(b.category, 40) || null;
  if (b.salesEndAt) {
    data.salesEndAt = new Date(b.salesEndAt);
    if (!(data.salesEndAt > new Date() && data.salesEndAt <= startsAt)) return badRequest(res, 'O fecho das vendas tem de ser antes do início do evento.');
  }
  data.publisherName = await assinatura(req.user.id, b.publishAs);
  data.companyId = empresaDe(b.publishAs);
  if (!req.file) return badRequest(res, 'Adiciona a imagem do evento.');
  const enviadas = await uploadSvc.uploadMany([req.file], 'bazares/events');
  if (!enviadas[0]?.ok) return badRequest(res, enviadas[0]?.error || 'Não foi possível guardar a imagem.');
  data.imageUrl = enviadas[0].url;
  await uploadSvc.withUploadCleanup(enviadas, () => prisma.event.create({ data }));
  created(res, {});
}));

router.post('/:id/buy', authenticate, walletMoneyLimiter, run(async (req, res) => {
  const name = txt(req.body.name, 80);
  if (!name || !req.body.pedidoId) return badRequest(res, 'Indica o nome no bilhete.');
  const e = await prisma.event.findUnique({ where: { id: req.params.id } });
  if (!e) return notFound(res);
  if (await estaSuspenso(prisma, e.organizerId)) return badRequest(res, 'Evento indisponível.');
  const tipo = e.ticketTypes ? e.ticketTypes.find((t) => t.name === req.body.type) : null;
  if (e.ticketTypes && !tipo) return badRequest(res, 'Escolhe o tipo de bilhete.');
  const price = tipo ? tipo.price : e.price;
  const titulo = tipo ? `${e.title} (${tipo.name})` : e.title;
  const admin = await wallet.getPlatformAdmin(prisma);
  await prisma.$transaction(async (tx) => {
    const c = await tx.event.updateMany({ where: { id: e.id, status: 'APROVADO', startsAt: { gt: new Date() }, sold: { lt: e.capacity }, OR: [{ salesEndAt: null }, { salesEndAt: { gt: new Date() } }] }, data: { sold: { increment: 1 } } });
    if (!c.count) throw erro('Bilhetes esgotados, vendas fechadas ou evento indisponível.');
    if (e.maxPerBuyer && (await tx.ticket.count({ where: { eventId: e.id, buyerId: req.user.id, refunded: false } })) >= e.maxPerBuyer) throw erro(`Limite de ${e.maxPerBuyer} bilhete(s) por comprador.`);
    if (tipo && (await tx.ticket.count({ where: { eventId: e.id, type: tipo.name, refunded: false } })) >= tipo.capacity) throw erro(`Os bilhetes ${tipo.name} esgotaram.`);
    const t = await tx.ticket.create({ data: { pedidoId: `${req.user.id}:${txt(req.body.pedidoId, 60)}`, eventId: e.id, buyerId: req.user.id, name, type: tipo?.name || null, code: crypto.randomBytes(8).toString('hex'), price, fee: Math.round(price * FEE_PCT) / 100 } });
    if (price > 0) {
      const ref = { amount: price, referenceType: 'TICKET', referenceId: t.id };
      await wallet.debit(tx, { ...ref, userId: req.user.id, type: 'PAGAMENTO_COMPRA', description: `Bilhete: ${titulo}` });
      await wallet.credit(tx, { ...ref, userId: admin.id, type: 'EVENTO_RETIDO', description: `Retido até ao evento: ${e.title}` });
    }
  });
  avisar(e.organizerId, 'Bilhete vendido', `${name}: ${titulo}`);
  created(res, {});
}));

router.post('/:id/checkin', authenticate, run(async (req, res) => {
  const where = { code: String(req.body.code || ''), eventId: req.params.id, refunded: false, event: { organizerId: req.user.id, status: 'APROVADO' } };
  const r = await prisma.ticket.updateMany({ where: { ...where, usedAt: null }, data: { usedAt: new Date() } });
  if (!r.count) return badRequest(res, 'Bilhete inválido ou já usado.');
  ok(res, { name: (await prisma.ticket.findFirst({ where }))?.name });
}));

// Repasse ao organizador, depois do evento (admin).
// Repasse ao organizador (manual pelo admin ou automático). Só passa uma vez: o estado muda para LIQUIDADO.
async function liquidar(eventId) {
  const admin = await wallet.getPlatformAdmin(prisma);
  await prisma.$transaction(async (tx) => {
    const c = await tx.event.updateMany({ where: { id: eventId, status: 'APROVADO', startsAt: { lt: new Date() } }, data: { status: 'LIQUIDADO' } });
    if (!c.count) throw erro('O evento ainda não aconteceu ou já foi tratado.');
    const e = await tx.event.findUnique({ where: { id: eventId } });
    const meus = (await tx.ticket.findMany({ where: { eventId, refunded: false }, select: { id: true } })).map((t) => t.id);
    if (await tx.moduleDispute.count({ where: { type: 'TICKET', status: 'ABERTA', refId: { in: meus } } })) throw erro('Há disputas por resolver neste evento.');
    const sum = await tx.ticket.aggregate({ where: { eventId: e.id, refunded: false }, _sum: { price: true, fee: true } });
    const amount = Math.round(((sum._sum.price || 0) - (sum._sum.fee || 0)) * 100) / 100; // a comissão fica na conta da plataforma
    if (amount > 0) {
      const ref = { amount, referenceType: 'EVENT', referenceId: e.id };
      await wallet.debit(tx, { ...ref, userId: admin.id, type: 'EVENTO_REPASSE', description: `Repasse: ${e.title}` });
      await wallet.credit(tx, { ...ref, userId: e.organizerId, type: 'RECEBIMENTO_VENDA', description: `Bilhetes: ${e.title}` });
    }
  });
}

router.post('/:id/settle', authenticate, isAdmin, run(async (req, res) => {
  await liquidar(req.params.id);
  audit.record(req, 'EVENT_SETTLE', { entity: 'Event', entityId: req.params.id });
  ok(res);
}));

// Participantes e valores reais: só o organizador e o admin. O código do bilhete nunca sai.
router.get('/:id/participants', authenticate, run(async (req, res) => {
  const e = await prisma.event.findUnique({ where: { id: req.params.id } });
  if (!e) return notFound(res);
  if (e.organizerId !== req.user.id && req.user.role !== 'ADMIN') return forbidden(res);
  const tickets = await prisma.ticket.findMany({ where: { eventId: e.id }, select: { id: true, name: true, type: true, price: true, fee: true, usedAt: true, refunded: true, createdAt: true }, orderBy: { createdAt: 'asc' } });
  const soma = (l, k) => Math.round(l.reduce((s, t) => s + t[k], 0) * 100) / 100;
  const validos = tickets.filter((t) => !t.refunded);
  const gross = soma(validos, 'price'), fee = soma(validos, 'fee');
  ok(res, {
    totals: { gross, fee, net: Math.round((gross - fee) * 100) / 100, refunded: soma(tickets.filter((t) => t.refunded), 'price'), settled: e.status === 'LIQUIDADO' },
    participants: tickets.map((t) => ({ id: t.id, name: t.name, type: t.type, price: t.price, usedAt: t.usedAt, createdAt: t.createdAt, payment: t.refunded ? 'REEMBOLSADO' : t.price > 0 ? 'PAGO' : 'GRATIS' }))
  });
}));

// Reembolso de um bilhete, antes do repasse e se ainda não foi usado.
router.post('/:id/tickets/:ticketId/refund', authenticate, run(async (req, res) => {
  const e = await prisma.event.findUnique({ where: { id: req.params.id } });
  if (!e) return notFound(res);
  if (e.organizerId !== req.user.id && req.user.role !== 'ADMIN') return forbidden(res);
  const admin = await wallet.getPlatformAdmin(prisma);
  let comprador = null;
  await prisma.$transaction(async (tx) => {
    // Primeiro o evento: bloqueia a linha e impede repasse ou cancelamento ao mesmo tempo.
    const c = await tx.event.updateMany({ where: { id: e.id, status: 'APROVADO' }, data: { sold: { decrement: 1 } } });
    if (!c.count) throw erro('Este evento já foi pago ou cancelado.');
    const where = { id: req.params.ticketId, eventId: e.id };
    const r = await tx.ticket.updateMany({ where: { ...where, refunded: false, usedAt: null }, data: { refunded: true } });
    if (!r.count) throw erro('Bilhete já usado, já reembolsado ou inexistente.');
    const t = await tx.ticket.findFirst({ where });
    comprador = t.buyerId;
    if (t.price > 0) {
      const ref = { amount: t.price, referenceType: 'TICKET', referenceId: t.id };
      await wallet.debit(tx, { ...ref, userId: admin.id, type: 'EVENTO_REPASSE', description: `Reembolso: ${e.title}` });
      await wallet.credit(tx, { ...ref, userId: t.buyerId, type: 'REEMBOLSO_COMPRA', description: `Bilhete reembolsado: ${e.title}` });
    }
  });
  audit.record(req, 'EVENT_TICKET_REFUND', { entity: 'Ticket', entityId: req.params.ticketId });
  if (comprador) avisar(comprador, 'Bilhete reembolsado', e.title);
  ok(res);
}));

// Cancelar: reembolsa todos os bilhetes.
// Editar ou adiar. Preço e lotação não mudam: há bilhetes vendidos com essas condições.
router.post('/:id/edit', authenticate, run(async (req, res) => {
  const e = await prisma.event.findUnique({ where: { id: req.params.id } });
  if (!e) return notFound(res);
  if (e.organizerId !== req.user.id && req.user.role !== 'ADMIN') return forbidden(res);
  if (await estaSuspenso(prisma, e.organizerId)) return forbidden(res);
  if (!['PENDENTE', 'APROVADO'].includes(e.status) || !(e.startsAt > new Date())) return badRequest(res, 'Este evento já não pode ser editado.');
  const b = req.body;
  const data = { title: txt(b.title ?? e.title, 100), description: txt(b.description ?? e.description, 2000), place: txt(b.place ?? e.place, 120), startsAt: b.startsAt ? new Date(b.startsAt) : e.startsAt };
  if (!data.title || !data.description || !data.place || !(data.startsAt > new Date())) return badRequest(res, 'Preencha tudo e escolha uma data futura.');
  if (e.salesEndAt && e.salesEndAt > data.startsAt) data.salesEndAt = data.startsAt;
  const mudouData = data.startsAt.getTime() !== e.startsAt.getTime();
  if (mudouData) data.dateChangedAt = new Date();
  await prisma.event.update({ where: { id: e.id }, data });
  audit.record(req, 'EVENT_EDIT', { entity: 'Event', entityId: e.id });
  if (mudouData || data.place !== e.place) {
    const bilhetes = await prisma.ticket.findMany({ where: { eventId: e.id, refunded: false }, select: { buyerId: true } });
    const quando = data.startsAt.toLocaleString('pt-MZ', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Maputo' });
    for (const id of new Set(bilhetes.map((t) => t.buyerId))) avisar(id, mudouData ? 'Evento adiado ou antecipado' : 'O local do evento mudou', `${data.title}: ${quando}, ${data.place}. ${mudouData ? `Se não puder ir, peça o reembolso em Meus bilhetes (a taxa de ${REFUND_FEE_PCT}% não volta).` : 'Se não puder ir, fale com o organizador.'}`);
  }
  ok(res);
}));

// O comprador desiste porque a data mudou depois de ter comprado. A taxa fica na plataforma.
router.post('/:id/tickets/:ticketId/withdraw', authenticate, walletMoneyLimiter, run(async (req, res) => {
  const where = { id: req.params.ticketId, eventId: req.params.id, buyerId: req.user.id };
  const admin = await wallet.getPlatformAdmin(prisma);
  let devolvido = 0;
  await prisma.$transaction(async (tx) => {
    // Primeiro o evento: bloqueia a linha e impede repasse ou cancelamento ao mesmo tempo.
    const c = await tx.event.updateMany({ where: { id: req.params.id, status: 'APROVADO', startsAt: { gt: new Date() } }, data: { sold: { decrement: 1 } } });
    if (!c.count) throw erro('Já não é possível pedir o reembolso deste evento.');
    const e = await tx.event.findUnique({ where: { id: req.params.id } });
    const t = await tx.ticket.findFirst({ where });
    if (!t || !e.dateChangedAt || !(e.dateChangedAt > t.createdAt)) throw erro('Este bilhete não tem direito a reembolso por mudança de data.');
    const r = await tx.ticket.updateMany({ where: { ...where, refunded: false, usedAt: null }, data: { refunded: true } });
    if (!r.count) throw erro('Bilhete já usado ou já reembolsado.');
    devolvido = Math.round(t.price * (100 - REFUND_FEE_PCT)) / 100;
    if (devolvido > 0) {
      const ref = { amount: devolvido, referenceType: 'TICKET', referenceId: t.id };
      await wallet.debit(tx, { ...ref, userId: admin.id, type: 'EVENTO_REPASSE', description: `Reembolso: ${e.title}` });
      await wallet.credit(tx, { ...ref, userId: t.buyerId, type: 'REEMBOLSO_COMPRA', description: `Data alterada (menos ${REFUND_FEE_PCT}% de taxa): ${e.title}` });
    }
  });
  audit.record(req, 'EVENT_TICKET_WITHDRAW', { entity: 'Ticket', entityId: req.params.ticketId });
  ok(res, { amount: devolvido });
}));

router.post('/:id/cancel', authenticate, run(async (req, res) => {
  const e = await prisma.event.findUnique({ where: { id: req.params.id } });
  if (!e) return notFound(res);
  if (e.organizerId !== req.user.id && req.user.role !== 'ADMIN') return forbidden(res);
  const admin = await wallet.getPlatformAdmin(prisma);
  const avisados = new Set();
  await prisma.$transaction(async (tx) => {
    const c = await tx.event.updateMany({ where: { id: e.id, status: { in: ['PENDENTE', 'APROVADO'] } }, data: { status: 'CANCELADO' } });
    if (!c.count) throw erro('Este evento já não pode ser cancelado.');
    for (const t of await tx.ticket.findMany({ where: { eventId: e.id, refunded: false } })) {
      await tx.ticket.update({ where: { id: t.id }, data: { refunded: true } });
      avisados.add(t.buyerId);
      if (t.price > 0) {
        const ref = { amount: t.price, referenceType: 'TICKET', referenceId: t.id };
        await wallet.debit(tx, { ...ref, userId: admin.id, type: 'EVENTO_REPASSE', description: `Reembolso: ${e.title}` });
        await wallet.credit(tx, { ...ref, userId: t.buyerId, type: 'REEMBOLSO_COMPRA', description: `Evento cancelado: ${e.title}` });
      }
    }
  }, { timeout: 60000 });
  audit.record(req, 'EVENT_CANCEL', { entity: 'Event', entityId: e.id });
  for (const id of avisados) avisar(id, 'Evento cancelado', `${e.title}. O valor do bilhete voltou à sua carteira.`);
  ok(res);
}));

// Desligado por omissão: só corre com EVENT_AUTO_SETTLE_DAYS definido (dias depois do início do evento).
router.repassarVencidos = async () => {
  const dias = Number(process.env.EVENT_AUTO_SETTLE_DAYS);
  if (!(dias >= 1)) return 0;
  const lista = await prisma.event.findMany({ where: { status: 'APROVADO', startsAt: { lt: new Date(Date.now() - dias * 864e5) } }, select: { id: true, organizerId: true }, take: 50 });
  let feitos = 0;
  for (const e of lista) {
    if (await estaSuspenso(prisma, e.organizerId)) continue;
    try { await liquidar(e.id); feitos++; } catch (x) { logger.warn(`[Events.repasse] ${e.id}: ${x.message}`); }
  }
  return feitos;
};

module.exports = router;
