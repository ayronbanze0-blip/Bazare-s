'use strict';
// Soko Services: entidade própria. Um serviço não é um produto.
const router = require('express').Router();
const prisma = require('../config/database');
const uploadSvc = require('../services/uploadService');
const aiSvc = require('../services/aiService');
const audit = require('../services/auditService');
const { assinatura, empresaDe } = require('../services/identidadeService');
const { authenticate, optionalAuth } = require('../middleware/auth');
const { uploadLimiter } = require('../middleware/rateLimiter');
const { ok, created, badRequest, forbidden, notFound, serverError } = require('../utils/response');
const { sanitize } = require('../utils/helpers');
const logger = require('../utils/logger');
const { semSuspensos, estaSuspenso } = require('../utils/suspensos');

const MAX_FOTOS = 8;
const txt = (v, max) => sanitize(String(v || '')).trim().slice(0, max);
const run = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e.user) return badRequest(res, e.message);
  logger.error(`[Services] ${e.message}`);
  return serverError(res);
});

// Nome a mostrar e fotos sem o identificador interno do armazenamento.
async function apresentar(lista) {
  const ids = [...new Set(lista.map((s) => s.sellerId))];
  const [pessoas, bazares] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }),
    prisma.bazar.findMany({ where: { sellerId: { in: ids } }, select: { sellerId: true, name: true } })
  ]);
  return lista.map((s) => ({
    ...s,
    images: (s.images || []).map((i) => ({ url: i.url })),
    provider: s.publisherName || bazares.find((b) => b.sellerId === s.sellerId)?.name || pessoas.find((p) => p.id === s.sellerId)?.name || ''
  }));
}

router.get('/', run(async (req, res) => {
  const seller = typeof req.query.seller === 'string' ? req.query.seller : ''; // perfil público de quem presta
  const category = txt(req.query.category, 40), zone = txt(req.query.zone, 40);
  const lista = await prisma.service.findMany({ where: { active: true, ...(seller && { sellerId: seller }), ...(category && { category }), ...(zone && { zone: { contains: zone, mode: 'insensitive' } }) }, orderBy: { createdAt: 'desc' }, take: 100 });
  const visiveis = await semSuspensos(prisma, lista, 'sellerId');
  const agora = Date.now(), destaque = (s) => (s.featuredUntil?.getTime() > agora ? 1 : 0);
  ok(res, { services: await apresentar(visiveis.sort((a, b) => destaque(b) - destaque(a))) });
}));

router.get('/mine', authenticate, run(async (req, res) => {
  ok(res, { services: await apresentar(await prisma.service.findMany({ where: { sellerId: req.user.id }, orderBy: { createdAt: 'desc' }, take: 100 })) });
}));

router.get('/:id', optionalAuth, run(async (req, res) => {
  const s = await prisma.service.findFirst({ where: { OR: [{ id: req.params.id }, { slug: req.params.id }] } });
  const dono = s && req.user && (req.user.id === s.sellerId || req.user.role === 'ADMIN');
  if (!s || (!dono && (!s.active || await estaSuspenso(prisma, s.sellerId)))) return notFound(res, 'Serviço não encontrado.');
  if (!dono) await prisma.service.updateMany({ where: { id: s.id }, data: { views: { increment: 1 } } });
  ok(res, { service: (await apresentar([s]))[0] });
}));

// Valida os campos e passa pela mesma moderação dos anúncios.
async function campos(body) {
  const data = { name: txt(body.name, 120), description: txt(body.description, 3000), price: Math.round(Number(body.price) * 100) / 100, deliveryTime: txt(body.deliveryTime, 80) || null, category: txt(body.category, 40) || null, zone: txt(body.zone, 40) || null };
  if (data.name.length < 3 || data.description.length < 10 || !(data.price > 0 && data.price <= 10000000)) throw Object.assign(new Error('Verifica o nome, a descrição e o preço.'), { user: true });
  const m = await aiSvc.moderateProduct({ name: data.name, description: data.description, category: 'Serviços', price: data.price });
  if (m.blocked) throw Object.assign(new Error(`Serviço recusado pela moderação: ${m.reason}`), { user: true });
  return data;
}
async function fotos(files) {
  if (!files?.length) return [];
  const r = await uploadSvc.uploadMany(files, 'bazares/services');
  return r.filter((x) => x.ok).map((x) => ({ url: x.url, publicId: x.publicId }));
}

router.post('/', authenticate, uploadLimiter, uploadSvc.upload.array('images', MAX_FOTOS), run(async (req, res) => {
  const data = await campos(req.body);
  const key = req.body.publishAs;
  const publisherName = await assinatura(req.user.id, key === 'bazar' ? null : key);
  const images = await fotos(req.files);
  if (!images.length) return badRequest(res, 'Adiciona pelo menos uma foto do teu trabalho.');
  const s = await prisma.service.create({ data: { ...data, publisherName, companyId: empresaDe(key), images, sellerId: req.user.id } });
  created(res, { service: s });
}));

router.put('/:id', authenticate, uploadLimiter, uploadSvc.upload.array('images', MAX_FOTOS), run(async (req, res) => {
  const s = await prisma.service.findUnique({ where: { id: req.params.id } });
  if (!s) return notFound(res);
  if (s.sellerId !== req.user.id && req.user.role !== 'ADMIN') return forbidden(res);
  const data = await campos({ ...s, ...req.body });
  const key = req.body.publishAs;
  if (key) Object.assign(data, { publisherName: await assinatura(req.user.id, key === 'bazar' ? null : key), companyId: empresaDe(key) });
  const novas = await fotos(req.files);
  if (novas.length) data.images = [...(s.images || []), ...novas].slice(-MAX_FOTOS);
  ok(res, { service: await prisma.service.update({ where: { id: s.id }, data }) });
}));

// Publicar de novo ou retirar.
router.patch('/:id/active', authenticate, run(async (req, res) => {
  const r = await prisma.service.updateMany({ where: { id: req.params.id, sellerId: req.user.id }, data: { active: req.body.active === true } });
  r.count ? ok(res) : notFound(res);
}));

router.delete('/:id', authenticate, run(async (req, res) => {
  const s = await prisma.service.findUnique({ where: { id: req.params.id } });
  if (!s) return notFound(res);
  if (s.sellerId !== req.user.id && req.user.role !== 'ADMIN') return forbidden(res);
  await prisma.service.update({ where: { id: s.id }, data: { active: false } });
  audit.record(req, 'SERVICE_REMOVE', { entity: 'Service', entityId: s.id });
  ok(res);
}));

module.exports = router;
