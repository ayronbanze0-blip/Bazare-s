'use strict';

const router = require('express').Router();
const prisma = require('../config/database');
const { authenticate } = require('../middleware/auth');
const { ok, created, badRequest, forbidden, notFound, conflict, serverError } = require('../utils/response');
const { sanitize } = require('../utils/helpers');
const logger = require('../utils/logger');

const pro = require('../services/proService');
const MAX_ACTIVAS = 5; // trava spam, já que publicar é grátis
const ESTADOS = ['VISTA', 'PRE_SELECIONADA', 'ACEITE', 'RECUSADA'];
const txt = (v, max) => sanitize(String(v || '')).trim().slice(0, max);
const run = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e.code === 'P2002') return conflict(res, 'Este pedido já foi enviado.');
  logger.error(`[Jobs] ${e.message}`);
  return serverError(res);
});

router.get('/', run(async (req, res) => {
  const zone = txt(req.query.zone, 60);
  const jobs = await prisma.job.findMany({
    where: { status: 'ACTIVA', expiresAt: { gt: new Date() }, ...(zone && { zone: { contains: zone, mode: 'insensitive' } }) },
    orderBy: { createdAt: 'desc' }, take: 50,
    select: { id: true, company: true, title: true, description: true, zone: true, contract: true }
  });
  ok(res, { jobs });
}));

router.post('/', authenticate, run(async (req, res) => {
  const b = req.body;
  const data = { pedidoId: `${req.user.id}:${txt(b.pedidoId, 60)}`, employerId: req.user.id, company: txt(b.company, 80), title: txt(b.title, 100), description: txt(b.description, 2000), zone: txt(b.zone, 60), contract: txt(b.contract, 40) };
  if (!b.pedidoId || !data.company || !data.title || !data.description || !data.zone || !data.contract) return badRequest(res, 'Preenche todos os campos.');
  const activas = await prisma.job.count({ where: { employerId: req.user.id, status: 'ACTIVA', expiresAt: { gt: new Date() } } });
  const max = (await pro.isPro(prisma, req.user.id)) ? 20 : MAX_ACTIVAS;
  if (activas >= max) return badRequest(res, `Só podes ter ${max} vagas activas.`);
  const job = await prisma.job.create({ data: { ...data, expiresAt: new Date(Date.now() + 30 * 864e5) } });
  created(res, { id: job.id });
}));

router.post('/:id/apply', authenticate, run(async (req, res) => {
  const job = await prisma.job.findFirst({ where: { id: req.params.id, status: 'ACTIVA', expiresAt: { gt: new Date() } } });
  if (!job) return notFound(res, 'Vaga indisponível.');
  if (job.employerId === req.user.id) return badRequest(res, 'Não podes candidatar-te à tua vaga.');
  const name = txt(req.body.name, 80), phone = txt(req.body.phone, 20), message = txt(req.body.message, 1000), cvUrl = String(req.body.cvUrl || '').trim().slice(0, 300);
  if (!name || !phone || !message) return badRequest(res, 'Preenche nome, telefone e mensagem.');
  if (cvUrl && !/^https:\/\//i.test(cvUrl)) return badRequest(res, 'O link do CV deve começar por https://');
  await prisma.jobApplication.create({ data: { jobId: job.id, candidateId: req.user.id, name, phone, message, cvUrl: cvUrl || null } });
  created(res, {});
}));

// Candidaturas e contactos: só o dono da vaga os vê.
router.get('/mine', authenticate, run(async (req, res) => {
  const [jobs, sent] = await Promise.all([
    prisma.job.findMany({ where: { employerId: req.user.id }, include: { applications: true }, orderBy: { createdAt: 'desc' } }),
    prisma.jobApplication.findMany({ where: { candidateId: req.user.id }, select: { id: true, status: true, job: { select: { title: true, company: true } } } })
  ]);
  ok(res, { jobs, sent });
}));

router.patch('/applications/:id', authenticate, run(async (req, res) => {
  if (!ESTADOS.includes(req.body.status)) return badRequest(res, 'Estado inválido.');
  const r = await prisma.jobApplication.updateMany({ where: { id: req.params.id, job: { employerId: req.user.id } }, data: { status: req.body.status } });
  r.count ? ok(res) : notFound(res);
}));

// Retirar vaga (dono, ou admin em caso de vaga falsa).
router.delete('/:id', authenticate, run(async (req, res) => {
  const job = await prisma.job.findUnique({ where: { id: req.params.id } });
  if (!job) return notFound(res);
  if (job.employerId !== req.user.id && req.user.role !== 'ADMIN') return forbidden(res);
  await prisma.job.update({ where: { id: job.id }, data: { status: 'REMOVIDA' } });
  ok(res);
}));

module.exports = router;
