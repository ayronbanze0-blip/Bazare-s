'use strict';

const router = require('express').Router();
const notif = require('../services/notificationService');
const { semSuspensos, estaSuspenso } = require('../utils/suspensos');
const audit = require('../services/auditService');
const prisma = require('../config/database');
const wallet = require('../services/walletService');
const { authenticate } = require('../middleware/auth');
const { walletMoneyLimiter } = require('../middleware/rateLimiter');
const { ok, created, badRequest, forbidden, notFound, conflict, serverError } = require('../utils/response');
const { sanitize } = require('../utils/helpers');
const logger = require('../utils/logger');
const { assinatura } = require('../services/identidadeService');

const FEE_PCT = Number(process.env.LEARN_FEE_PCT) || 6;
const TIPOS = ['AULA', 'CURSO', 'MENTORIA', 'LIVRO', 'OUTRO'];
const txt = (v, max) => sanitize(String(v || '')).trim().slice(0, max);
const run = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e instanceof wallet.InsufficientFundsError) return badRequest(res, 'Saldo insuficiente na carteira.');
  if (e.code === 'P2002') return conflict(res, 'Já compraste este item.');
  if (e.user) return badRequest(res, e.message);
  logger.error(`[Learn] ${e.message}`);
  return serverError(res);
});

router.get('/', authenticate, run(async (req, res) => {
  const publico = { id: true, sellerId: true, publisherName: true, type: true, title: true, description: true, price: true, seats: true, sold: true, startsAt: true };
  const [items, mine, bought] = await Promise.all([
    prisma.learnItem.findMany({ where: { active: true, OR: [{ startsAt: null }, { startsAt: { gt: new Date() } }] }, select: publico, orderBy: { createdAt: 'desc' }, take: 50 }),
    prisma.learnItem.findMany({ where: { sellerId: req.user.id }, include: { purchases: { select: { price: true, fee: true } } }, orderBy: { createdAt: 'desc' } }),
    prisma.learnPurchase.findMany({ where: { buyerId: req.user.id }, include: { item: { select: { title: true, content: true, startsAt: true } } }, orderBy: { createdAt: 'desc' } })
  ]);
  ok(res, { items: await semSuspensos(prisma, items, 'sellerId'), mine, bought, feePct: FEE_PCT });
}));

router.post('/', authenticate, run(async (req, res) => {
  const b = req.body, price = Math.round(Number(b.price) * 100) / 100;
  const seats = b.seats ? Math.floor(Number(b.seats)) : null;
  const startsAt = b.startsAt ? new Date(b.startsAt) : null;
  const data = { sellerId: req.user.id, type: b.type, title: txt(b.title, 100), description: txt(b.description, 2000), content: String(b.content || '').trim().slice(0, 2000), price, seats, startsAt };
  if (!TIPOS.includes(data.type) || !data.title || !data.description || !data.content || !(price >= 0 && price <= 100000) || (seats !== null && !(seats > 0)) || (startsAt && !(startsAt > new Date()))) return badRequest(res, 'Verifica os campos.');
  if (b.direitos !== true) return badRequest(res, 'Confirma que tens os direitos sobre o conteúdo.');
  data.publisherName = await assinatura(req.user.id, b.publishAs);
  await prisma.learnItem.create({ data });
  created(res, {});
}));

router.post('/:id/buy', authenticate, walletMoneyLimiter, run(async (req, res) => {
  const i = await prisma.learnItem.findUnique({ where: { id: req.params.id } });
  if (!i) return notFound(res);
  if (i.sellerId === req.user.id) return badRequest(res, 'Não podes comprar o teu próprio item.');
  if (await estaSuspenso(prisma, i.sellerId)) return badRequest(res, 'Esgotado ou indisponível.');
  const admin = await wallet.getPlatformAdmin(prisma);
  const fee = Math.round(i.price * FEE_PCT) / 100;
  const net = Math.round((i.price - fee) * 100) / 100;
  await prisma.$transaction(async (tx) => {
    const c = await tx.learnItem.updateMany({ where: { id: i.id, active: true, price: i.price, AND: [{ OR: [{ startsAt: null }, { startsAt: { gt: new Date() } }] }, ...(i.seats ? [{ sold: { lt: i.seats } }] : [])] }, data: { sold: { increment: 1 } } });
    if (!c.count) throw Object.assign(new Error('Esgotado ou indisponível.'), { user: true });
    const p = await tx.learnPurchase.create({ data: { itemId: i.id, buyerId: req.user.id, price: i.price, fee } });
    if (i.price <= 0) return;
    const ref = { referenceType: 'LEARN', referenceId: p.id };
    await wallet.debit(tx, { ...ref, amount: i.price, userId: req.user.id, type: 'PAGAMENTO_COMPRA', description: `Soko Learn: ${i.title}` });
    if (net > 0) await wallet.credit(tx, { ...ref, amount: net, userId: i.sellerId, type: 'RECEBIMENTO_VENDA', description: `Venda Soko Learn: ${i.title}` });
    if (fee > 0) await wallet.credit(tx, { ...ref, amount: fee, userId: admin.id, type: 'CREDITO_COMISSAO', description: `Comissão Soko Learn: ${i.title}` });
  });
  Promise.resolve(notif.push(i.sellerId, { type: 'ORDER', title: 'Nova inscrição no Soko Learn', message: i.title, link: '/aprender' })).catch((e) => logger.warn(`[Learn.notif] ${e.message}`));
  created(res, {});
}));

// Inscritos de um item: só o criador e o admin. O contacto não sai.
router.get('/:id/buyers', authenticate, run(async (req, res) => {
  const i = await prisma.learnItem.findUnique({ where: { id: req.params.id } });
  if (!i) return notFound(res);
  if (i.sellerId !== req.user.id && req.user.role !== 'ADMIN') return forbidden(res);
  const l = await prisma.learnPurchase.findMany({ where: { itemId: i.id }, orderBy: { createdAt: 'desc' } });
  const pessoas = await prisma.user.findMany({ where: { id: { in: l.map((p) => p.buyerId) } }, select: { id: true, name: true } });
  ok(res, { buyers: l.map((p) => ({ id: p.id, name: pessoas.find((u) => u.id === p.buyerId)?.name || '', price: p.price, createdAt: p.createdAt })) });
}));

// Reembolso pelo criador (ou admin): o comprador recebe tudo de volta e perde o acesso.
// A compra é apagada para poder voltar a inscrever-se; os movimentos ficam na carteira.
router.post('/purchases/:id/refund', authenticate, walletMoneyLimiter, run(async (req, res) => {
  const p = await prisma.learnPurchase.findUnique({ where: { id: req.params.id }, include: { item: true } });
  if (!p) return notFound(res);
  if (p.item.sellerId !== req.user.id && req.user.role !== 'ADMIN') return forbidden(res);
  const admin = await wallet.getPlatformAdmin(prisma);
  const net = Math.round((p.price - p.fee) * 100) / 100;
  await prisma.$transaction(async (tx) => {
    // Apagar primeiro: dois toques não reembolsam duas vezes.
    const r = await tx.learnPurchase.deleteMany({ where: { id: p.id } });
    if (!r.count) throw Object.assign(new Error('Esta compra já foi reembolsada.'), { user: true });
    await tx.learnItem.update({ where: { id: p.itemId }, data: { sold: { decrement: 1 } } });
    if (p.price <= 0) return;
    const ref = { referenceType: 'LEARN', referenceId: p.id };
    if (net > 0) await wallet.debit(tx, { ...ref, amount: net, userId: p.item.sellerId, type: 'PAGAMENTO_COMPRA', description: `Reembolso Soko Learn: ${p.item.title}` });
    if (p.fee > 0) await wallet.debit(tx, { ...ref, amount: p.fee, userId: admin.id, type: 'DEBITO_COMISSAO', description: `Comissão devolvida: ${p.item.title}` });
    await wallet.credit(tx, { ...ref, amount: p.price, userId: p.buyerId, type: 'REEMBOLSO_COMPRA', description: `Reembolso Soko Learn: ${p.item.title}` });
  });
  audit.record(req, 'LEARN_REFUND', { entity: 'LearnPurchase', entityId: p.id });
  Promise.resolve(notif.push(p.buyerId, { type: 'ORDER', title: 'Reembolso no Soko Learn', message: p.item.title, link: '/carteira' })).catch(() => {});
  ok(res);
}));

// Progresso de quem comprou (0 a 100). Aos 100 fica concluído.
router.patch('/purchases/:id', authenticate, run(async (req, res) => {
  const progress = Number(req.body.progress);
  if (!Number.isInteger(progress) || progress < 0 || progress > 100) return badRequest(res, 'Progresso inválido.');
  const r = await prisma.learnPurchase.updateMany({ where: { id: req.params.id, buyerId: req.user.id }, data: { progress, completedAt: progress === 100 ? new Date() : null } });
  r.count ? ok(res) : notFound(res);
}));

// Retirar da venda (criador ou admin). Quem comprou mantém o acesso.
router.delete('/:id', authenticate, run(async (req, res) => {
  const i = await prisma.learnItem.findUnique({ where: { id: req.params.id } });
  if (!i) return notFound(res);
  if (i.sellerId !== req.user.id && req.user.role !== 'ADMIN') return forbidden(res);
  await prisma.learnItem.update({ where: { id: i.id }, data: { active: false } });
  ok(res);
}));

module.exports = router;
