'use strict';
// Perfil empresarial (Soko Business). Privado: cada conta só lê e escreve o seu.
const router = require('express').Router();
const prisma = require('../config/database');
const { authenticate } = require('../middleware/auth');
const { ok, badRequest, serverError } = require('../utils/response');
const { sanitize } = require('../utils/helpers');
const { identidades } = require('../services/identidadeService');
const { PAPEIS, pode, permissoesDe } = require('../utils/permissoes');
const CAMPOS = { nome: 80, nomeLegal: 120, tipo: 40, categoria: 60, descricao: 600, provincia: 40, morada: 160, telefone: 20, email: 120, website: 200, nuit: 20 };

// Dono do perfil: a própria conta, ou uma empresa onde o papel permite editar o perfil (convite aceite).
async function dono(req) {
  const de = String(req.query.empresa || '');
  if (!de || de === req.user.id) return req.user.id;
  const m = await prisma.businessMember.findUnique({ where: { ownerId_memberId: { ownerId: de, memberId: req.user.id } } });
  return m?.accepted && pode(m.role, 'editarPerfil') ? de : null;
}
const seguro = (fn) => async (req, res) => { try { await fn(req, res); } catch (e) { serverError(res); } };

const MODELOS = { anuncio: 'announcement', reel: 'reel', historia: 'story' };
router.get('/posts', authenticate, seguro(async (req, res) => {
  const listas = await Promise.all(Object.entries(MODELOS).map(async ([tipo, m]) => (await prisma[m].findMany({ where: { sellerId: req.user.id, bazarId: null }, orderBy: { createdAt: 'desc' }, take: 20, select: { id: true, text: true, publisherName: true, createdAt: true } })).map((x) => ({ ...x, tipo }))));
  ok(res, { posts: listas.flat() });
}));
router.delete('/posts/:tipo/:id', authenticate, seguro(async (req, res) => {
  const m = MODELOS[req.params.tipo];
  if (!m) return badRequest(res, 'Tipo inválido.');
  await prisma[m].deleteMany({ where: { id: req.params.id, sellerId: req.user.id, bazarId: null } });
  ok(res, {});
}));

router.get('/identities', authenticate, seguro(async (req, res) => ok(res, { identidades: await identidades(req.user.id) })));

router.get('/team', authenticate, seguro(async (req, res) => {
  const linhas = await prisma.businessMember.findMany({ where: { OR: [{ ownerId: req.user.id }, { memberId: req.user.id }] } });
  const users = await prisma.user.findMany({ where: { id: { in: linhas.flatMap((l) => [l.ownerId, l.memberId]) } }, select: { id: true, username: true } });
  const nome = (id) => users.find((u) => u.id === id)?.username || 'conta';
  const ver = (l, outro) => ({ ...l, nome: nome(outro), pode: permissoesDe(l.role) });
  ok(res, {
    equipa: linhas.filter((l) => l.ownerId === req.user.id).map((l) => ver(l, l.memberId)),
    minhas: linhas.filter((l) => l.memberId === req.user.id).map((l) => ver(l, l.ownerId)),
  });
}));
router.post('/team', authenticate, seguro(async (req, res) => {
  const username = String(req.body.username || '').trim().replace(/^@/, '').toLowerCase(), role = String(req.body.role || '');
  if (!username || !PAPEIS.includes(role)) return badRequest(res, 'Indica o utilizador e a função.');
  const u = await prisma.user.findUnique({ where: { username }, select: { id: true } });
  if (!u || u.id === req.user.id) return badRequest(res, 'Utilizador não encontrado.');
  if ((await prisma.businessMember.count({ where: { ownerId: req.user.id } })) >= 20) return badRequest(res, 'Limite de 20 membros.');
  const key = { ownerId: req.user.id, memberId: u.id };
  await prisma.businessMember.upsert({ where: { ownerId_memberId: key }, create: { ...key, role }, update: { role } });
  ok(res, {});
}));
router.post('/team/:ownerId/accept', authenticate, seguro(async (req, res) => {
  await prisma.businessMember.updateMany({ where: { ownerId: req.params.ownerId, memberId: req.user.id }, data: { accepted: true } });
  ok(res, {});
}));
router.delete('/team/:ownerId/:memberId', authenticate, seguro(async (req, res) => {
  const { ownerId, memberId } = req.params;
  if (![ownerId, memberId].includes(req.user.id)) return badRequest(res, 'Sem permissão.');
  await prisma.businessMember.deleteMany({ where: { ownerId, memberId } });
  ok(res, {});
}));

router.get('/me', authenticate, async (req, res) => {
  try { const ownerId = await dono(req); if (!ownerId) return badRequest(res, 'Sem permissão.'); ok(res, { perfil: await prisma.businessProfile.findUnique({ where: { ownerId } }) }); } catch (e) { serverError(res); }
});
router.put('/me', authenticate, async (req, res) => {
  try {
    const data = Object.fromEntries(Object.entries(CAMPOS).map(([k, max]) => [k, sanitize(String(req.body[k] || '')).trim().slice(0, max) || null]));
    if (!data.nome) return badRequest(res, 'Indica o nome comercial.');
    const ownerId = await dono(req);
    if (!ownerId) return badRequest(res, 'Sem permissão.');
    ok(res, { perfil: await prisma.businessProfile.upsert({ where: { ownerId }, create: { ownerId, ...data }, update: data }) });
  } catch (e) { serverError(res); }
});
module.exports = router;
