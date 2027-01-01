'use strict';

const pro = require('../services/proService');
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

const precos = require('../services/precoService');
const ads = require('../services/adService');
const { optionalAuth } = require('../middleware/auth');
const { shouldCount } = require('../utils/dedupWindow');
const txt = (v, max) => sanitize(String(v || '')).trim().slice(0, max);
const url = (v) => { try { const u = new URL(String(v)); return u.protocol === 'https:' ? u.href.slice(0, 500) : null; } catch { return null; } };
const run = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e instanceof wallet.InsufficientFundsError) return badRequest(res, 'Saldo insuficiente.');
  if (e.code === 'P2002') return conflict(res, 'Este pedido já foi enviado.');
  if (e.user) return badRequest(res, e.message);
  logger.error(`[Ads] ${e.message}`);
  return serverError(res);
});

const { dia, contarDia, custo } = ads;

// Público: um anúncio activo ao acaso; conta a impressão.
const { identidades } = require('../services/identidadeService');
router.get('/serve', optionalAuth, run(async (req, res) => {
  const where = { status: 'APROVADA', endsAt: { gt: new Date() } };
  // Sem zona = o país inteiro. Com zona, só vê quem tem essa cidade na localização.
  const norm = (v) => String(v || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const aqui = norm(req.query.zone);
  const activos = await semSuspensos(prisma, await prisma.adCampaign.findMany({ where, take: 500, select: { id: true, zone: true, ownerId: true, billing: true, unitPrice: true, paid: true, spent: true, dailyBudget: true } }), 'ownerId');
  const podem = await ads.comOrcamento(activos.filter((a) => !a.zone || aqui.includes(norm(a.zone))));
  if (!podem.length) return ok(res, { ad: null });
  const escolhido = podem[Math.floor(Math.random() * podem.length)];
  const ad = await prisma.adCampaign.findUnique({ where: { id: escolhido.id }, select: { id: true, title: true, text: true, link: true, imageUrl: true, advertiserName: true } });
  if (!ad) return ok(res, { ad: null });
  // Tráfego inválido não conta nem se cobra: robôs, o próprio dono e repetições do mesmo visitante em 10 minutos.
  if (!ads.invalido(req, escolhido.ownerId) && shouldCount('ad-view', req.ip, ad.id, 10 * 60 * 1000)) {
    const valor = escolhido.billing === 'CPM' ? custo(escolhido) : 0;
    if (!valor || await ads.cobrar(escolhido, valor)) {
      await prisma.adCampaign.updateMany({ where: { id: ad.id }, data: { views: { increment: 1 } } });
      await contarDia(ad.id, 'views', valor);
    }
  }
  ok(res, { ad: { ...ad, token: ads.assinar(ad.id, req.ip) } });
}));

router.post('/:id/click', optionalAuth, run(async (req, res) => {
  const c = await prisma.adCampaign.findFirst({ where: { id: req.params.id, status: 'APROVADA' } });
  if (!c) return ok(res);
  const token = req.body?.token;
  // Num anúncio pago por clique só conta o toque que traz a prova de que o anúncio foi mostrado a este visitante.
  const valido = !ads.invalido(req, c.ownerId) && (c.billing !== 'CPC' || ads.confirmar(token, c.id, req.ip)) && shouldCount('ad-click', req.ip, c.id, 24 * 3600 * 1000);
  const valor = c.billing === 'CPC' ? custo(c) : 0;
  if (valido && (!valor || await ads.cobrar(c, valor))) {
    await prisma.adCampaign.updateMany({ where: { id: c.id }, data: { clicks: { increment: 1 } } });
    await contarDia(c.id, 'clicks', valor);
  } else await prisma.adCampaign.updateMany({ where: { id: c.id }, data: { invalidClicks: { increment: 1 } } });
  ok(res);
}));

// Limite mensal que o anunciante impõe a si próprio (vazio = sem limite).
router.put('/account', authenticate, run(async (req, res) => {
  const bruto = req.body.monthlyLimit;
  const monthlyLimit = bruto === null || bruto === '' || bruto === undefined ? null : Number(bruto);
  if (monthlyLimit !== null && !(monthlyLimit > 0 && monthlyLimit <= 10000000)) return badRequest(res, 'Indique um valor válido.');
  await prisma.adAccount.upsert({ where: { userId: req.user.id }, create: { userId: req.user.id, monthlyLimit }, update: { monthlyLimit } });
  ok(res);
}));

// Recibo de uma campanha, só para o dono.
router.get('/:id/receipt', authenticate, run(async (req, res) => {
  const c = await prisma.adCampaign.findFirst({ where: { id: req.params.id, ownerId: req.user.id } });
  if (!c) return badRequest(res, 'Campanha inexistente.');
  const movimentos = await prisma.walletTransaction.findMany({ where: { referenceType: 'AD', referenceId: c.id, wallet: { userId: req.user.id } }, orderBy: { createdAt: 'asc' }, select: { type: true, amount: true, createdAt: true } });
  const soma = (t) => Math.round(movimentos.filter((m) => m.type === t).reduce((x, m) => x + m.amount, 0) * 100) / 100;
  const cobrado = soma('DEBITO_PROMOCAO'), devolvido = soma('ESTORNO');
  ok(res, { recibo: { numero: `ADS-${c.id.slice(0, 8).toUpperCase()}`, emitidoEm: new Date(), anunciante: c.advertiserName || req.user.name, campanha: c.title, modelo: c.billing, precoUnitario: c.unitPrice, dias: c.days, criadaEm: c.createdAt, estado: c.status, visualizacoes: c.views, cliques: c.clicks, cobrado, devolvido, total: Math.round((cobrado - devolvido) * 100) / 100 } });
}));

// Encerrar uma campanha por clique ou por visualizações e receber o que não foi gasto.
router.post('/:id/stop', authenticate, run(async (req, res) => {
  const c = await prisma.adCampaign.findFirst({ where: { id: req.params.id, ownerId: req.user.id } });
  if (!c || c.billing === 'DIA') return badRequest(res, 'Esta campanha não permite essa acção.');
  const devolvido = await ads.encerrar(c.id);
  devolvido === null ? badRequest(res, 'A campanha já terminou.') : ok(res, { devolvido });
}));

router.get('/', authenticate, run(async (req, res) => {
  await ads.encerrarVencidas({ ownerId: req.user.id }).catch((e) => logger.warn(`[Ads] acerto: ${e.message}`));
  const [mine, pending] = await Promise.all([
    prisma.adCampaign.findMany({ where: { ownerId: req.user.id }, orderBy: { createdAt: 'desc' } }),
    req.user.role === 'ADMIN' ? prisma.adCampaign.findMany({ where: { status: 'PENDENTE' }, orderBy: { createdAt: 'asc' } }) : []
  ]);
  const daily = await prisma.adDaily.groupBy({ by: ['day'], where: { adId: { in: mine.map((a) => a.id) }, day: { gte: dia(29) } }, _sum: { views: true, clicks: true }, orderBy: { day: 'asc' } })
    .catch((e) => { logger.warn(`[Ads] resumo diário: ${e.message}`); return []; });
  const P = await precos.varios(['adsDia', 'adsClique', 'adsMil']);
  const account = await prisma.adAccount.findUnique({ where: { userId: req.user.id } });
  ok(res, { mine, pending, pricePerDay: P.adsDia, pricePerClick: P.adsClique, pricePerThousand: P.adsMil, account: { monthlyLimit: account?.monthlyLimit ?? null, usedThisMonth: await ads.gastoDoMes(prisma, req.user.id) }, freeAds: await pro.freeAdsLeft(prisma, req.user.id), daily: daily.map((x) => ({ day: x.day, views: x._sum.views || 0, clicks: x._sum.clicks || 0 })) });
}));

// Aceita JSON, ou multipart com uma foto (campo "image"). Um vídeo vem como videoJobId de /media/video/process.
router.post('/', authenticate, walletMoneyLimiter, uploadLimiter, uploadSvc.upload.single('image'), run(async (req, res) => {
  const b = req.body, days = Math.floor(Number(b.days));
  const data = { ownerId: req.user.id, title: txt(b.title, 80), text: txt(b.text, 200), link: url(b.link), zone: txt(b.zone, 40) || null, imageUrl: b.imageUrl ? url(b.imageUrl) : null, days };
  if (!b.pedidoId || !data.title || !data.text || !data.link || !(days >= 1 && days <= 30)) return badRequest(res, 'Verifica os campos (link https, 1 a 30 dias).');
  const quem = (await identidades(req.user.id, 'publicidade')).find((i) => i.key === String(b.publishAs || 'pessoa'));
  if (b.publishAs && !quem) return badRequest(res, 'Não pode publicar com esse perfil.');
  data.advertiserName = quem?.nome || null;
  data.companyId = require('../services/identidadeService').empresaDe(quem?.key);
  const billing = ['CPC', 'CPM'].includes(b.billing) ? b.billing : 'DIA';
  const P = await precos.varios(['adsDia', 'adsClique', 'adsMil']);
  const unitPrice = { DIA: P.adsDia, CPC: P.adsClique, CPM: P.adsMil }[billing];
  if (!(unitPrice > 0)) return badRequest(res, 'Esse modo de pagamento não está disponível.');
  if (precos.mudou(b.preco, unitPrice)) return conflict(res, 'O preço mudou. Actualize a página e confirme o novo valor.');
  let amount = days * unitPrice, dailyBudget = null;
  if (billing !== 'DIA') {
    amount = Math.round(Number(b.budget) * 100) / 100;
    if (!(amount >= 50 && amount <= 100000)) return badRequest(res, 'O orçamento total vai de 50 a 100 000 MT.');
    if (b.dailyBudget) {
      dailyBudget = Math.round(Number(b.dailyBudget) * 100) / 100;
      const minimo = billing === 'CPC' ? unitPrice : unitPrice / 1000;
      if (!(dailyBudget >= minimo && dailyBudget <= amount)) return badRequest(res, 'O orçamento diário tem de caber no total e pagar pelo menos um resultado.');
    }
  }
  Object.assign(data, { billing, unitPrice, dailyBudget, budget: amount });
  const admin = await wallet.getPlatformAdmin(prisma);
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
      // Um de cada vez por conta, para dois pedidos não gastarem a mesma oferta.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'ads:' + req.user.id}))`;
      const gratis = billing === 'DIA' && days === pro.FREE_AD_DAYS && (await pro.freeAdsLeft(tx, req.user.id)) > 0;
      const conta = await tx.adAccount.findUnique({ where: { userId: req.user.id } });
      if (!gratis && conta?.monthlyLimit != null && (await ads.gastoDoMes(tx, req.user.id)) + amount > conta.monthlyLimit) {
        throw Object.assign(new Error('Este anúncio passa o seu limite mensal de gastos.'), { user: true });
      }
      const c = await tx.adCampaign.create({ data: { ...data, paid: gratis ? 0 : amount, pedidoId: `${req.user.id}:${txt(b.pedidoId, 60)}` } });
      const ref = { amount, referenceType: 'AD', referenceId: c.id };
      if (!gratis) {
        await wallet.debit(tx, { ...ref, userId: req.user.id, type: 'DEBITO_PROMOCAO', description: `Sokofy Ads: ${c.title}` });
        await wallet.credit(tx, { ...ref, userId: admin.id, type: 'CREDITO_PROMOCAO', description: `Campanha: ${c.title}` });
      }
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
    if (!(c.paid > 0)) return true;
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
    if (!approve && c.paid > 0) {
      const ref = { amount: c.paid, referenceType: 'AD', referenceId: c.id };
      await wallet.debit(tx, { ...ref, userId: admin.id, type: 'DEBITO_PROMOCAO', description: `Reembolso de campanha: ${c.title}` });
      await wallet.credit(tx, { ...ref, userId: c.ownerId, type: 'ESTORNO', description: `Campanha rejeitada: ${c.title}` });
    }
    return true;
  });
  if (done) Promise.resolve(notif.push(c.ownerId, { type: approve ? 'SUCCESS' : 'WARNING', title: approve ? 'Anúncio aprovado' : 'Anúncio rejeitado', message: approve ? c.title : `${c.title}. O valor voltou à sua carteira.`, link: '/ads', email: true })).catch((e) => logger.warn(`[Ads.notif] ${e.message}`));
  if (done) audit.record(req, approve ? 'AD_APPROVE' : 'AD_REJECT', { entity: 'AdCampaign', entityId: c.id });
  done ? ok(res) : badRequest(res, 'Campanha já tratada.');
}));

module.exports = router;
