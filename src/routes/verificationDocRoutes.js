'use strict';
// Documentos de verificação: guardados na base de dados, sem URL pública. Só o dono envia; só o admin abre.
const router = require('express').Router();
const multer = require('multer');
const prisma = require('../config/database');
const { authenticate, isAdmin } = require('../middleware/auth');
const { ok, badRequest, notFound, serverError } = require('../utils/response');
const logger = require('../utils/logger');
const TIPOS = ['IDENTIFICACAO', 'FOTOGRAFIA', 'EMPRESA'];
const receber = multer({ storage: multer.memoryStorage(), limits: { fileSize: 3 * 1024 * 1024, files: 1 } }).single('ficheiro');
const mimeDe = (b) => (b.subarray(0, 4).toString() === '%PDF' ? 'application/pdf' : b[0] === 0xff && b[1] === 0xd8 ? 'image/jpeg' : b.subarray(1, 4).toString() === 'PNG' ? 'image/png' : null);
const seguro = (fn) => async (req, res) => { try { await fn(req, res); } catch (e) { logger.error(`[verificationDocs] ${e.message}`); serverError(res); } };
const campos = { id: true, userId: true, tipo: true, createdAt: true };

router.get('/', authenticate, seguro(async (req, res) => {
  const where = req.user.role === 'ADMIN' ? {} : { userId: req.user.id };
  ok(res, { documentos: await prisma.verificationDocument.findMany({ where, select: campos, orderBy: { createdAt: 'desc' }, take: 100 }) });
}));
router.post('/', authenticate, (req, res, next) => receber(req, res, (e) => (e ? badRequest(res, 'Ficheiro inválido ou maior que 3 MB.') : next())), seguro(async (req, res) => {
  const tipo = String(req.body.tipo || ''), mime = req.file && mimeDe(req.file.buffer);
  if (!TIPOS.includes(tipo) || !mime) return badRequest(res, 'Envia um PDF, JPG ou PNG.');
  await prisma.verificationDocument.upsert({ where: { userId_tipo: { userId: req.user.id, tipo } }, create: { userId: req.user.id, tipo, mime, data: req.file.buffer }, update: { mime, data: req.file.buffer, createdAt: new Date() } });
  ok(res, {});
}));
router.get('/:id', authenticate, isAdmin, seguro(async (req, res) => {
  const doc = await prisma.verificationDocument.findUnique({ where: { id: req.params.id } });
  if (!doc) return notFound(res);
  logger.info(`[verificationDocs] admin ${req.user.id} abriu ${doc.id}`);
  res.set('Cache-Control', 'no-store');
  ok(res, { mime: doc.mime, data: Buffer.from(doc.data).toString('base64') });
}));
router.delete('/:id', authenticate, seguro(async (req, res) => {
  await prisma.verificationDocument.deleteMany({ where: { id: req.params.id, ...(req.user.role !== 'ADMIN' && { userId: req.user.id }) } });
  ok(res, {});
}));
module.exports = router;
