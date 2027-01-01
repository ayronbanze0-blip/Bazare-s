'use strict';
const router = require('express').Router();
const prisma = require('../config/database');
const notif = require('../services/notificationService');
const audit = require('../services/auditService');
const { recorrer, decidir } = require('../services/moderacaoService');
const { authenticate, isAdmin } = require('../middleware/auth');
const { ok, badRequest, serverError } = require('../utils/response');
const { sanitize } = require('../utils/helpers');
const logger = require('../utils/logger');

const run = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
  if (e.user) return badRequest(res, e.message);
  logger.error(`[Recursos] ${e.message}`);
  return serverError(res);
});
// A cópia do conteúdo não sai na API.
const select = { id: true, type: true, excerto: true, status: true, appeal: true, createdAt: true, resolvedAt: true };

router.get('/', authenticate, run(async (req, res) => {
  const where = req.user.role === 'ADMIN' && req.query.recursos === '1' ? { status: 'RECURSO' } : { userId: req.user.id };
  ok(res, { remocoes: await prisma.contentRemoval.findMany({ where, select, orderBy: { createdAt: 'desc' }, take: 100 }) });
}));

router.post('/:id/appeal', authenticate, run(async (req, res) => {
  await recorrer(prisma, { id: req.params.id, userId: req.user.id, texto: sanitize(String(req.body.texto || '')) });
  ok(res);
}));

router.post('/:id/decide', authenticate, isAdmin, run(async (req, res) => {
  if (typeof req.body.repor !== 'boolean') return badRequest(res, 'Escolha repor ou manter.');
  const r = await decidir(prisma, { id: req.params.id, repor: req.body.repor });
  audit.record(req, 'CONTENT_APPEAL_DECIDE', { entity: r.type, entityId: r.targetId, newValue: { repor: req.body.repor } });
  Promise.resolve(notif.push(r.userId, { type: 'INFO', title: req.body.repor ? 'Conteúdo reposto' : 'Recurso analisado', message: req.body.repor ? 'Aceitámos o seu recurso.' : 'A remoção mantém-se.', link: '/recursos' })).catch(() => {});
  ok(res);
}));

module.exports = router;
