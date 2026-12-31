'use strict';

const router = require('express').Router();
const { semSuspensos, estaSuspenso } = require('../utils/suspensos');
const prisma = require('../config/database');
const { authenticate } = require('../middleware/auth');
const { ok, created, badRequest, forbidden, notFound, conflict, serverError } = require('../utils/response');
const { sanitize } = require('../utils/helpers');
const logger = require('../utils/logger');
const audit = require('../services/auditService');
const notif = require('../services/notificationService');
const { assinatura } = require('../services/identidadeService');

const pro = require('../services/proService');
const wallet = require('../services/walletService');
const { walletMoneyLimiter } = require('../middleware/rateLimiter');
const DESTAQUE = { 3: 100, 7: 200, 15: 350 }; // dias: MT
const MAX_ACTIVAS = 5; // trava spam, já que publicar é grátis
const ESTADOS = ['VISTA', 'PRE_SELECIONADA', 'ACEITE', 'RECUSADA'];
const txt = (v, max) => sanitize(String(v || '')).trim().slice(0, max);
// Inteiro opcional dentro dos limites; fora deles é recusado.
const inteiro = (v, min, max) => {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw Object.assign(new Error('Verifica o salário e o número de vagas.'), { user: true });
  return n;
};
// A notificação nunca faz falhar o pedido.
const avisar = (userId, title, message) => Promise.resolve(notif.push(userId, { type: 'INFO', category: 'system', title, message, link: '/vagas?aba=minhas' })).catch((e) => logger.warn(`[Jobs.notif] ${e.message}`));
const AVISO_ESTADO = { PRE_SELECIONADA: 'Foi pré-selecionado', ACEITE: 'A sua candidatura foi aceite', RECUSADA: 'A sua candidatura não avançou' };
const marca = (status) => ({ status, at: new Date().toISOString() });
const run = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e.code === 'P2002') return conflict(res, 'Este pedido já foi enviado.');
  if (e.user) return badRequest(res, e.message);
  logger.error(`[Jobs] ${e.message}`);
  return serverError(res);
});

router.get('/', run(async (req, res) => {
  const zone = txt(req.query.zone, 60);
  const now = new Date();
  const where = { status: 'ACTIVA', expiresAt: { gt: now }, ...(zone && { zone: { contains: zone, mode: 'insensitive' } }) };
  const select = { id: true, employerId: true, company: true, title: true, description: true, zone: true, contract: true, salaryMin: true, salaryMax: true, openings: true, applyBy: true, expiresAt: true };
  const top = await prisma.job.findMany({ where: { ...where, featuredUntil: { gt: now } }, orderBy: { featuredUntil: 'desc' }, take: 10, select });
  const rest = await prisma.job.findMany({ where: { ...where, id: { notIn: top.map((x) => x.id) } }, orderBy: { createdAt: 'desc' }, take: 50 - top.length, select });
  const visiveis = await semSuspensos(prisma, [...top.map((x) => ({ ...x, featured: true })), ...rest], 'employerId');
  // O id do empregador só serve para o filtro; não sai na resposta.
  ok(res, { jobs: visiveis.map(({ employerId, ...j }) => j), featurePrices: DESTAQUE });
}));

// Base de talentos. Estas rotas ficam antes das de «/:id».
router.get('/talent/me', authenticate, run(async (req, res) => {
  ok(res, { profile: await prisma.talentProfile.findUnique({ where: { userId: req.user.id } }) });
}));

// Os contactos só aparecem a quem tem uma vaga activa.
router.get('/talent', authenticate, run(async (req, res) => {
  const activas = await prisma.job.count({ where: { employerId: req.user.id, status: 'ACTIVA', expiresAt: { gt: new Date() } } });
  if (!activas) return forbidden(res, 'Publica uma vaga para veres a base de talentos.');
  const zone = txt(req.query.zone, 60);
  ok(res, { talents: await prisma.talentProfile.findMany({ where: zone ? { zone: { contains: zone, mode: 'insensitive' } } : {}, orderBy: { consentAt: 'desc' }, take: 50 }) });
}));

router.put('/talent', authenticate, run(async (req, res) => {
  const b = req.body;
  const data = { name: txt(b.name, 80), title: txt(b.title, 100), zone: txt(b.zone, 60), skills: txt(b.skills, 300), phone: txt(b.phone, 20) };
  if (Object.values(data).some((v) => !v)) return badRequest(res, 'Preenche todos os campos.');
  if (b.consent !== true) return badRequest(res, 'Precisas de autorizar a partilha do contacto.');
  await prisma.talentProfile.upsert({ where: { userId: req.user.id }, create: { ...data, userId: req.user.id }, update: { ...data, consentAt: new Date() } });
  ok(res);
}));

router.delete('/talent', authenticate, run(async (req, res) => {
  await prisma.talentProfile.deleteMany({ where: { userId: req.user.id } });
  ok(res);
}));

// Pausar esconde a vaga; o prazo de 30 dias continua a contar.
router.post('/:id/pause', authenticate, run(async (req, res) => {
  const pausar = req.body.paused === true;
  if (!pausar) {
    const activas = await prisma.job.count({ where: { employerId: req.user.id, status: 'ACTIVA', expiresAt: { gt: new Date() } } });
    const max = (await pro.isPro(prisma, req.user.id)) ? 20 : MAX_ACTIVAS;
    if (activas >= max) return badRequest(res, `Só podes ter ${max} vagas activas.`);
  }
  const r = await prisma.job.updateMany({ where: { id: req.params.id, employerId: req.user.id, status: pausar ? 'ACTIVA' : 'PAUSADA' }, data: { status: pausar ? 'PAUSADA' : 'ACTIVA' } });
  r.count ? ok(res) : notFound(res);
}));

// Destaque pago pela carteira. Candidatar-se continua grátis.
router.post('/:id/feature', authenticate, walletMoneyLimiter, run(async (req, res) => {
  const days = Number(req.body.days), amount = DESTAQUE[days], key = txt(req.body.pedidoId, 60);
  if (!amount || !key) return badRequest(res, 'Pacote inválido.');
  const job = await prisma.job.findFirst({ where: { id: req.params.id, employerId: req.user.id, status: 'ACTIVA', expiresAt: { gt: new Date() } } });
  if (!job) return notFound(res, 'Vaga indisponível.');
  const pid = `${req.user.id}:${key}`;
  if (job.featuredPedidoId === pid) return ok(res, { featuredUntil: job.featuredUntil });
  const admin = await wallet.getPlatformAdmin(prisma);
  const until = new Date(Math.max(Date.now(), job.featuredUntil?.getTime() || 0) + days * 864e5);
  try {
    await prisma.$transaction(async (tx) => {
      // Só actualiza se ninguém mexeu entretanto: evita cobrar duas vezes em pedidos simultâneos.
      const r = await tx.job.updateMany({
        where: { id: job.id, status: 'ACTIVA', featuredUntil: job.featuredUntil },
        data: { featuredUntil: until, featuredPedidoId: pid, expiresAt: until > job.expiresAt ? until : job.expiresAt }
      });
      if (!r.count) throw Object.assign(new Error('Pedido simultâneo'), { code: 'P2002' });
      const ref = { amount, referenceType: 'JOB_FEATURE', referenceId: job.id };
      await wallet.debit(tx, { ...ref, userId: req.user.id, type: 'DEBITO_PROMOCAO', description: `Vaga em destaque (${days} dias): ${job.title}` });
      await wallet.credit(tx, { ...ref, userId: admin.id, type: 'CREDITO_PROMOCAO', description: `Sokofy Jobs: ${job.title}` });
    });
  } catch (e) {
    if (e instanceof wallet.InsufficientFundsError) return badRequest(res, 'Saldo insuficiente na carteira.');
    throw e;
  }
  ok(res, { featuredUntil: until });
}));

router.post('/', authenticate, run(async (req, res) => {
  const b = req.body;
  // Com uma identidade escolhida, o nome da empresa vem do servidor.
  const escolhido = await assinatura(req.user.id, b.publishAs, 'recrutar');
  const data = { pedidoId: `${req.user.id}:${txt(b.pedidoId, 60)}`, employerId: req.user.id, company: escolhido || txt(b.company, 80), title: txt(b.title, 100), description: txt(b.description, 2000), zone: txt(b.zone, 60), contract: txt(b.contract, 40) };
  if (!b.pedidoId || !data.company || !data.title || !data.description || !data.zone || !data.contract) return badRequest(res, 'Preenche todos os campos.');
  Object.assign(data, { salaryMin: inteiro(b.salaryMin, 0, 10000000), salaryMax: inteiro(b.salaryMax, 0, 10000000), openings: inteiro(b.openings, 1, 999) });
  if (data.salaryMin !== null && data.salaryMax !== null && data.salaryMax < data.salaryMin) return badRequest(res, 'O salário máximo é menor que o mínimo.');
  if (b.applyBy) {
    data.applyBy = new Date(`${String(b.applyBy).slice(0, 10)}T23:59:59+02:00`); // fim do dia em Maputo
    if (!(data.applyBy > new Date())) return badRequest(res, 'O prazo das candidaturas já passou.');
  }
  const activas = await prisma.job.count({ where: { employerId: req.user.id, status: 'ACTIVA', expiresAt: { gt: new Date() } } });
  const max = (await pro.isPro(prisma, req.user.id)) ? 20 : MAX_ACTIVAS;
  if (activas >= max) return badRequest(res, `Só podes ter ${max} vagas activas.`);
  const job = await prisma.job.create({ data: { ...data, expiresAt: new Date(Date.now() + 30 * 864e5) } });
  require('../services/manoSoko').avisarVaga(job).catch((e) => logger.error(`[ManoSoko] ${e.message}`));
  created(res, { id: job.id });
}));

router.post('/:id/apply', authenticate, run(async (req, res) => {
  const job = await prisma.job.findFirst({ where: { id: req.params.id, status: 'ACTIVA', expiresAt: { gt: new Date() } } });
  if (!job || await estaSuspenso(prisma, job.employerId)) return notFound(res, 'Vaga indisponível.');
  if (job.applyBy && job.applyBy <= new Date()) return badRequest(res, 'O prazo das candidaturas terminou.');
  if (job.employerId === req.user.id) return badRequest(res, 'Não podes candidatar-te à tua vaga.');
  const name = txt(req.body.name, 80), phone = txt(req.body.phone, 20), message = txt(req.body.message, 1000), cvUrl = String(req.body.cvUrl || '').trim().slice(0, 300);
  if (!name || !phone || !message) return badRequest(res, 'Preenche nome, telefone e mensagem.');
  if (cvUrl && !/^https:\/\//i.test(cvUrl)) return badRequest(res, 'O link do CV deve começar por https://');
  const dados = { name, phone, message, cvUrl: cvUrl || null };
  // Quem retirou a candidatura pode voltar a enviá-la.
  const antes = await prisma.jobApplication.findFirst({ where: { jobId: job.id, candidateId: req.user.id, status: 'RETIRADA' } });
  if (antes) {
    const r = await prisma.jobApplication.updateMany({ where: { id: antes.id, status: 'RETIRADA' }, data: { ...dados, status: 'ENVIADA', history: [...(antes.history || []), marca('ENVIADA')] } });
    if (!r.count) return conflict(res, 'Este pedido já foi enviado.');
  } else {
    await prisma.jobApplication.create({ data: { ...dados, jobId: job.id, candidateId: req.user.id, history: [marca('ENVIADA')] } });
  }
  avisar(job.employerId, 'Nova candidatura', `${name} candidatou-se a «${job.title}».`);
  created(res, {});
}));

// Candidaturas e contactos: só o dono da vaga os vê.
router.get('/mine', authenticate, run(async (req, res) => {
  const [jobs, sent] = await Promise.all([
    prisma.job.findMany({ where: { employerId: req.user.id }, include: { applications: { where: { status: { not: 'RETIRADA' } } } }, orderBy: { createdAt: 'desc' } }),
    prisma.jobApplication.findMany({ where: { candidateId: req.user.id }, select: { id: true, status: true, interviewAt: true, interviewNote: true, history: true, createdAt: true, job: { select: { title: true, company: true } } } })
  ]);
  ok(res, { jobs, sent });
}));

router.patch('/applications/:id', authenticate, run(async (req, res) => {
  if (!ESTADOS.includes(req.body.status)) return badRequest(res, 'Estado inválido.');
  const c = await prisma.jobApplication.findFirst({ where: { id: req.params.id, job: { employerId: req.user.id }, status: { not: 'RETIRADA' } } });
  if (!c) return notFound(res);
  if (c.status === req.body.status) return ok(res);
  const r = await prisma.jobApplication.updateMany({ where: { id: c.id, status: c.status }, data: { status: req.body.status, history: [...(c.history || []), marca(req.body.status)] } });
  if (!r.count) return conflict(res, 'A candidatura mudou entretanto. Actualiza a página.');
  if (AVISO_ESTADO[req.body.status]) avisar(c.candidateId, AVISO_ESTADO[req.body.status], 'Veja o estado em «As minhas».');
  ok(res);
}));

// Marcar, mudar ou desmarcar (at vazio) a entrevista de uma candidatura.
router.put('/applications/:id/interview', authenticate, run(async (req, res) => {
  const at = req.body.at ? new Date(req.body.at) : null;
  if (at && !(at > new Date())) return badRequest(res, 'A entrevista tem de ser numa data futura.');
  const r = await prisma.jobApplication.updateMany({
    where: { id: req.params.id, job: { employerId: req.user.id }, status: { notIn: ['RETIRADA', 'RECUSADA'] } },
    data: { interviewAt: at, interviewNote: at ? txt(req.body.note, 200) || null : null }
  });
  if (!r.count) return notFound(res);
  const c = await prisma.jobApplication.findFirst({ where: { id: req.params.id }, select: { candidateId: true } });
  if (c) avisar(c.candidateId, at ? 'Entrevista marcada' : 'Entrevista desmarcada', 'Veja os detalhes em «As minhas».');
  ok(res);
}));

// O candidato retira a própria candidatura; o contacto deixa de ser visível ao empregador.
router.delete('/applications/:id', authenticate, run(async (req, res) => {
  const c = await prisma.jobApplication.findFirst({ where: { id: req.params.id, candidateId: req.user.id, status: { not: 'RETIRADA' } } });
  if (!c) return notFound(res);
  const r = await prisma.jobApplication.updateMany({ where: { id: c.id, status: c.status }, data: { status: 'RETIRADA', interviewAt: null, interviewNote: null, history: [...(c.history || []), marca('RETIRADA')] } });
  r.count ? ok(res) : conflict(res, 'A candidatura mudou entretanto. Actualiza a página.');
}));

// Renovar por mais 30 dias (grátis, como publicar): só perto do fim ou depois de expirar.
router.post('/:id/renew', authenticate, run(async (req, res) => {
  const job = await prisma.job.findFirst({ where: { id: req.params.id, employerId: req.user.id, status: { in: ['ACTIVA', 'PAUSADA'] } } });
  if (!job) return notFound(res, 'Vaga indisponível.');
  if (job.expiresAt.getTime() - Date.now() > 7 * 864e5) return badRequest(res, 'Só pode renovar nos últimos 7 dias.');
  const activas = await prisma.job.count({ where: { employerId: req.user.id, id: { not: job.id }, status: 'ACTIVA', expiresAt: { gt: new Date() } } });
  const max = (await pro.isPro(prisma, req.user.id)) ? 20 : MAX_ACTIVAS;
  if (activas >= max) return badRequest(res, `Só podes ter ${max} vagas activas.`);
  const expiresAt = new Date(Date.now() + 30 * 864e5);
  await prisma.job.update({ where: { id: job.id }, data: { status: 'ACTIVA', expiresAt, ...(job.applyBy && job.applyBy <= new Date() && { applyBy: null }) } });
  ok(res, { expiresAt });
}));

// Vaga preenchida: fecha e avisa quem ainda esperava resposta.
router.post('/:id/filled', authenticate, run(async (req, res) => {
  const r = await prisma.job.updateMany({ where: { id: req.params.id, employerId: req.user.id, status: { in: ['ACTIVA', 'PAUSADA'] } }, data: { status: 'PREENCHIDA' } });
  if (!r.count) return notFound(res, 'Vaga indisponível.');
  const espera = await prisma.jobApplication.findMany({ where: { jobId: req.params.id, status: { in: ['ENVIADA', 'VISTA', 'PRE_SELECIONADA'] } }, select: { candidateId: true } });
  for (const c of espera) avisar(c.candidateId, 'Vaga preenchida', 'Uma vaga a que se candidatou já foi preenchida.');
  ok(res);
}));

// Retirar vaga (dono, ou admin em caso de vaga falsa).
router.put('/:id', authenticate, run(async (req, res) => {
  const job = await prisma.job.findUnique({ where: { id: req.params.id } });
  if (!job) return notFound(res);
  if (job.employerId !== req.user.id) return forbidden(res);
  if (!['ACTIVA', 'PAUSADA'].includes(job.status)) return badRequest(res, 'Esta vaga já não pode ser editada.');
  const data = { title: txt(req.body.title, 100), description: txt(req.body.description, 2000), zone: txt(req.body.zone, 60) };
  if (!data.title || !data.description || !data.zone) return badRequest(res, 'Preenche todos os campos.');
  await prisma.job.update({ where: { id: job.id }, data });
  ok(res);
}));

router.delete('/:id', authenticate, run(async (req, res) => {
  const job = await prisma.job.findUnique({ where: { id: req.params.id } });
  if (!job) return notFound(res);
  if (job.employerId !== req.user.id && req.user.role !== 'ADMIN') return forbidden(res);
  await prisma.job.update({ where: { id: job.id }, data: { status: 'REMOVIDA' } });
  audit.record(req, 'JOB_REMOVE', { entity: 'Job', entityId: job.id });
  ok(res);
}));

module.exports = router;
