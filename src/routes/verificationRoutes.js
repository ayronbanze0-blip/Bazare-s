'use strict';

const router = require('express').Router();
const prisma = require('../config/database');
const wallet = require('../services/walletService');
const notif = require('../services/notificationService');
const { authenticate, isAdmin } = require('../middleware/auth');
const { walletMoneyLimiter } = require('../middleware/rateLimiter');
const { ok, badRequest, conflict, serverError } = require('../utils/response');
const logger = require('../utils/logger');
const audit = require('../services/auditService');
const { atribuirSelos, MINUTOS } = require('../services/verificacaoService');

const precos = require('../services/precoService');
const { sanitize } = require('../utils/helpers');
const estadoDe = (u) => (u.verifiedSeller ? 'VERIFICADA' : u.verificationSuspendedAt ? 'SUSPENSA' : u.verificationRequestedAt ? 'EM_ANALISE' : 'NAO_VERIFICADA');
const CAMPOS = { verifiedSeller: true, verificationRequestedAt: true, verificationSuspendedAt: true, verificationSuspendedReason: true };
const fail = (res, e) => {
  if (e instanceof wallet.InsufficientFundsError) return badRequest(res, 'Saldo insuficiente na carteira.');
  logger.error(`[Verificacao] ${e.message}`);
  return serverError(res);
};

router.get('/me', authenticate, async (req, res) => {
  try {
    // Se o servidor esteve a dormir, o selo é atribuído ao abrir o ecrã.
    await atribuirSelos(prisma, notif, { userId: req.user.id });
    const u = await prisma.user.findUnique({ where: { id: req.user.id }, select: CAMPOS });
    ok(res, { estado: estadoDe(u), motivo: u.verificationSuspendedAt && !u.verifiedSeller ? u.verificationSuspendedReason : null, price: await precos.valor('verificacao'), minutes: MINUTOS, verified: u.verifiedSeller, pending: !!u.verificationRequestedAt });
  } catch (e) { fail(res, e); }
});

router.post('/', authenticate, walletMoneyLimiter, async (req, res) => {
  try {
    const PRICE = await precos.valor('verificacao');
    if (precos.mudou(req.body.preco, PRICE)) return conflict(res, 'O preço mudou. Actualize a página e confirme o novo valor.');
    const admin = await wallet.getPlatformAdmin(prisma);
    const done = await prisma.$transaction(async (tx) => {
      // claim atómico: um duplo clique não cobra duas vezes
      const c = await tx.user.updateMany({ where: { id: req.user.id, verifiedSeller: false, verificationRequestedAt: null, verificationSuspendedAt: null }, data: { verificationRequestedAt: new Date() } });
      if (!c.count) return false;
      const ref = { amount: PRICE, referenceType: 'VERIFICATION', referenceId: req.user.id };
      await wallet.debit(tx, { ...ref, userId: req.user.id, type: 'DEBITO_VERIFICACAO', description: 'Taxa de verificação' });
      await wallet.credit(tx, { ...ref, userId: admin.id, type: 'CREDITO_VERIFICACAO', description: 'Taxa de verificação recebida' });
      return true;
    });
    if (done) audit.record(req, 'VERIFICATION_PAID', { entity: 'User', entityId: req.user.id });
    done ? ok(res) : badRequest(res, 'Já está verificado ou a verificação está a ser atribuída.');
  } catch (e) { fail(res, e); }
});

router.get('/pending', authenticate, isAdmin, async (req, res) => {
  try {
    ok(res, { users: await prisma.user.findMany({ where: { verifiedSeller: false, verificationRequestedAt: { not: null } }, orderBy: { verificationRequestedAt: 'asc' }, take: 50, select: { id: true, name: true, email: true } }) });
  } catch (e) { fail(res, e); }
});

// Administração: procurar contas, suspender e repor o selo, e ver o registo.
router.get('/admin/search', authenticate, isAdmin, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim().slice(0, 60);
    const where = q ? { OR: [{ name: { contains: q, mode: 'insensitive' } }, { email: { contains: q, mode: 'insensitive' } }] } : { verificationSuspendedAt: { not: null }, verifiedSeller: false };
    const users = await prisma.user.findMany({ where, take: 20, select: { id: true, name: true, email: true, ...CAMPOS } });
    ok(res, { users: users.map((u) => ({ id: u.id, name: u.name, email: u.email, estado: estadoDe(u), motivo: u.verificationSuspendedReason })) });
  } catch (e) { fail(res, e); }
});
router.get('/:userId/history', authenticate, isAdmin, async (req, res) => {
  try {
    const rows = await prisma.auditLog.findMany({ where: { entityId: req.params.userId, action: { in: ['VERIFICATION_APPROVE', 'VERIFICATION_SUSPEND', 'VERIFICATION_RESTORE', 'VERIFICATION_PAID', 'SOKO_VERIFICATION_PAID'] } }, orderBy: { createdAt: 'desc' }, take: 50, select: { id: true, action: true, newValue: true, createdAt: true } });
    ok(res, { historico: rows.map((r) => ({ id: r.id, action: r.action, motivo: r.newValue?.motivo || null, createdAt: r.createdAt })) });
  } catch (e) { fail(res, e); }
});
router.post('/:userId/suspend', authenticate, isAdmin, async (req, res) => {
  try {
    const motivo = sanitize(String(req.body.reason || '')).trim().slice(0, 200), userId = req.params.userId;
    if (motivo.length < 3) return badRequest(res, 'Indique o motivo.');
    const r = await prisma.user.updateMany({ where: { id: userId, OR: [{ verifiedSeller: true }, { verificationRequestedAt: { not: null } }] }, data: { verifiedSeller: false, verificationRequestedAt: null, verificationSuspendedAt: new Date(), verificationSuspendedReason: motivo } });
    if (!r.count) return badRequest(res, 'Esta conta não tem selo para suspender.');
    audit.record(req, 'VERIFICATION_SUSPEND', { entity: 'User', entityId: userId, newValue: { motivo } });
    notif.push(userId, { type: 'WARNING', category: 'system', title: 'Selo suspenso', message: motivo, link: '/verificacao', email: true });
    ok(res);
  } catch (e) { fail(res, e); }
});
router.post('/:userId/restore', authenticate, isAdmin, async (req, res) => {
  try {
    const userId = req.params.userId;
    const r = await prisma.user.updateMany({ where: { id: userId, verificationSuspendedAt: { not: null } }, data: { verifiedSeller: true, verificationSuspendedAt: null, verificationSuspendedReason: null } });
    if (!r.count) return badRequest(res, 'Esta conta não está suspensa.');
    audit.record(req, 'VERIFICATION_RESTORE', { entity: 'User', entityId: userId });
    notif.push(userId, { type: 'SUCCESS', category: 'system', title: 'Selo reposto', message: 'A sua conta voltou a estar verificada.', link: '/verificacao', email: true });
    ok(res);
  } catch (e) { fail(res, e); }
});

// O admin só pode antecipar a atribuição; não há recusa.
router.post('/:userId', authenticate, isAdmin, async (req, res) => {
  try {
    if (req.body.approve !== true) return badRequest(res, 'A verificação paga não é recusada.');
    const userId = req.params.userId;
    const r = await prisma.user.updateMany({ where: { id: userId, verificationRequestedAt: { not: null } }, data: { verificationRequestedAt: null, verifiedSeller: true } });
    if (!r.count) return badRequest(res, 'Pedido já tratado.');
    audit.record(req, 'VERIFICATION_APPROVE', { entity: 'User', entityId: userId });
    notif.push(userId, { type: 'SUCCESS', category: 'system', title: 'Verificação', message: 'A sua conta foi verificada.', link: '/verificacao' });
    ok(res);
  } catch (e) { fail(res, e); }
});

module.exports = router;
