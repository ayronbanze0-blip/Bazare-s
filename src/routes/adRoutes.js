'use strict';

const router = require('express').Router();
const notif = require('../services/notificationService');
const { semSuspensos } = require('../utils/suspensos');
const audit = require('../services/auditService');
const prisma = require('../config/database');
const wallet = require('../services/walletService');
const { authenticate, isAdmin } = require('../middleware/auth');
const { walletMoneyLimiter } = require('../middleware/rateLimiter');
const { ok, created, badRequest, conflict, serverError } = require('../utils/response');
const { sanitize } = require('../utils/helpers');
const logger = require('../utils/logger');
const uploadSvc = require('../services/uploadService');
const { uploadLimiter } = require('../middleware/rateLimiter');

const DIA = Number(process.env.ADS_PRICE_DAY_MT) || 200;
const txt = (v, max) => sanitize(String(v || '')).trim().slice(0, max);
const url = (v) => { try { const u = new URL(String(v)); return u.protocol === 'https:' ? u.href.slice(0, 500) : null; } catch { return null; } };
const run = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e instanceof wallet.InsufficientFundsError) return badRequest(res, 'Saldo insuficiente.');
  if (e.code === 'P2002') return conflict(res, 'Este pedido já foi enviado.');
  if (e.user) return badRequest(res, e.message);
  logger.error(`[Ads] ${e.message}`);
  return serverError(res);
});

// Dia em Maputo (UTC+2), no formato AAAA-MM-DD.
const dia = (atras = 0) => new Date(Date.now() + 2 * 36e5 - atras * 864e5).toISOString().slice(0, 10);
// A estatística nunca pode impedir o anúncio de ser mostrado ou aberto.
const contarDia = (adId, campo) => prisma.adDaily.upsert({ where: { adId_day: { adId, day: dia() } }, create: { adId, day: dia(), [campo]: 1 }, update: { [campo]: { increment: 1 } } })
  .catch((e) => logger.warn(`[Ads] contagem diária: ${e.message}`));

// Público: um anúncio activo ao acaso; conta a impressão.
const { identidades } = require('../services/identidadeService');
router.get('/serve', run(async (req, res) => {
  const where = { status: 'APROVADA', endsAt: { gt: new Date() } };
  // Sem zona = o país inteiro. Com zona, só vê quem tem essa cidade na localização.
  const norm = (v) => String(v || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const aqui = norm(req.query.zone);
  const activos = await semSuspensos(prisma, await prisma.adCampaign.findMany({ where, take: 500, select: { id: true, zone: true, ownerId: true } }), 'ownerId');
  const podem = activos.filter((a) => !a.zone || aqui.includes(norm(a.zone)));
  if (!podem.length) return ok(res, { ad: null });
  const ad = await prisma.adCampaign.findUnique({ where: { id: podem[Math.floor(Math.random() * podem.length)].id }, select: { id: true, title: true, text: true, link: true, imageUrl: true, advertiserName: true } });
  if (ad) await prisma.adCampaign.updateMany({ where: { id: ad.id }, data: { views: { increment: 1 } } });
  if (ad) await contarDia(ad.id, 'views');
  ok(res, { ad });
}));

router.post('/:id/click', run(async (req, res) => {
  const c = await prisma.adCampaign.updateMany({ where: { id: req.params.id, status: 'APROVADA' }, data: { clicks: { increment: 1 } } });
  if (c.count) await contarDia(req.params.id, 'clicks');
  ok(res);
}));

router.get('/', authenticate, run(async (req, res) => {
  const [mine, pending] = await Promise.all([
    prisma.adCampaign.findMany({ where: { ownerId: req.user.id }, orderBy: { createdAt: 'desc' } }),
    req.user.role === 'ADMIN' ? prisma.adCampaign.findMany({ where: { status: 'PENDENTE' }, orderBy: { createdAt: 'asc' } }) : []
  ]);
  const daily = await prisma.adDaily.groupBy({ by: ['day'], where: { adId: { in: mine.map((a) => a.id) }, day: { gte: dia(29) } }, _sum: { views: true, clicks: true }, orderBy: { day: 'asc' } })
    .catch((e) => { logger.warn(`[Ads] resumo diário: ${e.message}`); return []; });
  ok(res, { mine, pending, pricePerDay: DIA, daily: daily.map((x) => ({ day: x.day, views: x._sum.views || 0, clicks: x._sum.clicks || 0 })) });
}));

// Aceita JSON, ou multipart com uma foto (campo "image"). Um vídeo vem como videoJobId de /media/video/process.
router.post('/', authenticate, walletMoneyLimiter, uploadLimiter, uploadSvc.upload.single('image'), run(async (req, res) => {
  const b = req.body, days = Math.floor(Number(b.days));
  const data = { ownerId: req.user.id, title: txt(b.title, 80), text: txt(b.text, 200), link: url(b.link), zone: txt(b.zone, 40) || null, imageUrl: b.imageUrl ? url(b.imageUrl) : null, days };
  if (!b.pedidoId || !data.title || !data.text || !data.link || !(days >= 1 && days <= 30)) return badRequest(res, 'Verifica os campos (link https, 1 a 30 dias).');
  const quem = (await identidades(req.user.id, 'publicidade')).find((i) => i.key === String(b.publishAs || 'pessoa'));
  if (b.publishAs && !quem) return badRequest(res, 'Não pode publicar com esse perfil.');
  data.advertiserName = quem?.nome || null;
  const admin = await wallet.getPlatformAdmin(prisma);
  const amount = days * DIA;
  // O media fica em imageUrl (sem migração); o frontend reconhece o vídeo pelo endereço.
  let foto = null;
  if (req.file) {
    foto = (await uploadSvc.uploadMany([req.file], 'bazares/ads'))[0];
    if (!foto.ok) return badRequest(res, foto.error || 'Não foi possível guardar a imagem.');
    data.imageUrl = foto.url;
  }
  try {
    await prisma.$transaction(async (tx) => {
      if (b.videoJobId) {
        // Só um vídeo seu, já processado e ainda por usar.
        const where = { id: String(b.videoJobId), userId: req.user.id, status: 'DONE', consumedAt: null };
        const job = await tx.videoJob.findFirst({ where });
        const usado = job?.resultUrl && (await tx.videoJob.updateMany({ where, data: { consumedAt: new Date() } })).count;
        if (!usado) throw Object.assign(new Error('Vídeo indisponível. Envie-o outra vez.'), { user: true });
        data.imageUrl = job.resultUrl;
      }
      const c = await tx.adCampaign.create({ data: { ...data, paid: amount, pedidoId: `${req.user.id}:${txt(b.pedidoId, 60)}` } });
      const ref = { amount, referenceType: 'AD', referenceId: c.id };
      await wallet.debit(tx, { ...ref, userId: req.user.id, type: 'DEBITO_PROMOCAO', description: `Sokofy Ads: ${c.title}` });
      await wallet.credit(tx, { ...ref, userId: admin.id, type: 'CREDITO_PROMOCAO', description: `Campanha: ${c.title}` });
    });
  } catch (e) {
    if (foto) await uploadSvc.deleteFromCloud(foto.publicId).catch(() => {});
    throw e;
  }
  created(res, {});
}));

// Pausar e retomar: o tempo em pausa é devolvido no fim da campanha.
router.post('/:id/pause', authenticate, run(async (req, res) => {
  const pausar = req.body.paused === true, agora = new Date();
  const c = await prisma.adCampaign.findFirst({ where: { id: req.params.id, ownerId: req.user.id } });
  if (!c || (pausar ? c.status !== 'APROVADA' || !(c.endsAt > agora) : c.status !== 'PAUSADA')) return badRequest(res, 'Esta campanha não permite essa acção.');
  const data = pausar ? { status: 'PAUSADA', pausedAt: agora } : { status: 'APROVADA', pausedAt: null, endsAt: new Date(c.endsAt.getTime() + (agora - c.pausedAt)) };
  const r = await prisma.adCampaign.updateMany({ where: { id: c.id, status: c.status, pausedAt: c.pausedAt }, data });
  r.count ? ok(res) : badRequest(res, 'A campanha mudou entretanto.');
}));

// O dono desiste antes da análise e recebe o valor por inteiro.
router.post('/:id/cancel', authenticate, run(async (req, res) => {
  const c = await prisma.adCampaign.findFirst({ where: { id: req.params.id, ownerId: req.user.id } });
  if (!c) return badRequest(res, 'Campanha inexistente.');
  const admin = await wallet.getPlatformAdmin(prisma);
  const done = await prisma.$transaction(async (tx) => {
    const r = await tx.adCampaign.updateMany({ where: { id: c.id, status: 'PENDENTE' }, data: { status: 'CANCELADA' } });
    if (!r.count) return false;
    const ref = { amount: c.paid, referenceType: 'AD', referenceId: c.id };
    await wallet.debit(tx, { ...ref, userId: admin.id, type: 'DEBITO_PROMOCAO', description: `Reembolso de campanha: ${c.title}` });
    await wallet.credit(tx, { ...ref, userId: c.ownerId, type: 'ESTORNO', description: `Campanha cancelada: ${c.title}` });
    return true;
  });
  done ? ok(res) : badRequest(res, 'Só pode cancelar antes da análise.');
}));

// Aprovar, ou rejeitar com reembolso total (admin).
router.post('/:id/review', authenticate, isAdmin, run(async (req, res) => {
  const c = await prisma.adCampaign.findUnique({ where: { id: req.params.id } });
  if (!c) return badRequest(res, 'Campanha inexistente.');
  const approve = req.body.approve === true;
  const admin = await wallet.getPlatformAdmin(prisma);
  const done = await prisma.$transaction(async (tx) => {
    const r = await tx.adCampaign.updateMany({ where: { id: c.id, status: 'PENDENTE' }, data: approve ? { status: 'APROVADA', endsAt: new Date(Date.now() + c.days * 864e5) } : { status: 'REJEITADA' } });
    if (!r.count) return false;
    if (!approve) {
      const ref = { amount: c.paid, referenceType: 'AD', referenceId: c.id };
      await wallet.debit(tx, { ...ref, userId: admin.id, type: 'DEBITO_PROMOCAO', description: `Reembolso de campanha: ${c.title}` });
      await wallet.credit(tx, { ...ref, userId: c.ownerId, type: 'ESTORNO', description: `Campanha rejeitada: ${c.title}` });
    }
    return true;
  });
  if (done) Promise.resolve(notif.push(c.ownerId, { type: approve ? 'SUCCESS' : 'WARNING', title: approve ? 'Anúncio aprovado' : 'Anúncio rejeitado', message: approve ? c.title : `${c.title}. O valor voltou à sua carteira.`, link: '/ads' })).catch((e) => logger.warn(`[Ads.notif] ${e.message}`));
  if (done) audit.record(req, approve ? 'AD_APPROVE' : 'AD_REJECT', { entity: 'AdCampaign', entityId: c.id });
  done ? ok(res) : badRequest(res, 'Campanha já tratada.');
}));

module.exports = router;
