'use strict';
// Reputação do vendedor, alertas, colecções partilháveis e texto a partir de foto.
const router = require('express').Router();
const crypto = require('crypto');
const multer = require('multer');
const prisma = require('../config/database');
const ai = require('../services/aiService');
const { tempoResposta } = require('../services/extrasService');
const { authenticate } = require('../middleware/auth');
const { uploadLimiter } = require('../middleware/rateLimiter');
const { ok, badRequest, notFound, serverError } = require('../utils/response');
const logger = require('../utils/logger');

const run = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => { logger.error(`[Extras] ${e.message}`); return serverError(res); });
const txt = (v, n) => String(v || '').trim().slice(0, n);

router.get('/reputacao/:userId', run(async (req, res) => {
  const id = req.params.userId;
  const [chats, vendasConcluidas] = await Promise.all([
    prisma.chat.findMany({ where: { OR: [{ userAId: id }, { userBId: id }] }, orderBy: { updatedAt: 'desc' }, take: 50, select: { id: true } }),
    prisma.order.count({ where: { sellerId: id, status: 'ENTREGUE' } })
  ]);
  const msgs = chats.length ? await prisma.message.findMany({ where: { chatId: { in: chats.map((c) => c.id) }, createdAt: { gte: new Date(Date.now() - 90 * 864e5) } }, orderBy: { createdAt: 'desc' }, take: 1000, select: { chatId: true, senderId: true, fromBot: true, createdAt: true } }) : [];
  ok(res, { ...tempoResposta(msgs, id), vendasConcluidas });
}));

router.get('/alertas', authenticate, run(async (req, res) => ok(res, { alertas: await prisma.alerta.findMany({ where: { userId: req.user.id }, select: { tipo: true, chave: true }, take: 30 }) })));

router.post('/alertas', authenticate, run(async (req, res) => {
  const userId = req.user.id, tipo = req.body.tipo;
  let chave, dados;
  if (tipo === 'PRECO') {
    const p = await prisma.product.findFirst({ where: { id: txt(req.body.productId, 60), active: true }, select: { id: true, price: true } });
    if (!p) return notFound(res, 'Produto não encontrado.');
    chave = p.id; dados = { productId: p.id, preco: p.price };
  } else if (tipo === 'PESQUISA') {
    const termo = txt(req.body.termo, 80).toLowerCase();
    if (termo.length < 2) return badRequest(res, 'Pesquisa demasiado curta.');
    chave = termo; dados = { termo };
  } else return badRequest(res, 'Tipo de alerta inválido.');
  const where = { userId_tipo_chave: { userId, tipo, chave } };
  if (!(await prisma.alerta.findUnique({ where })) && (await prisma.alerta.count({ where: { userId } })) >= 30) return badRequest(res, 'Já tem 30 alertas. Apague algum primeiro.');
  await prisma.alerta.upsert({ where, update: { ...dados, verificadoEm: new Date() }, create: { userId, tipo, chave, ...dados } });
  ok(res, {}, 'Alerta criado.');
}));

router.delete('/alertas', authenticate, run(async (req, res) => {
  const tipo = txt(req.query.tipo, 10), chave = tipo === 'PESQUISA' ? txt(req.query.chave, 80).toLowerCase() : txt(req.query.chave, 60);
  if (!['PRECO', 'PESQUISA'].includes(tipo) || !chave) return badRequest(res);
  await prisma.alerta.deleteMany({ where: { userId: req.user.id, tipo, chave } });
  ok(res);
}));

// As minhas colecções, para ficarem iguais em todos os aparelhos.
router.get('/coleccoes', authenticate, run(async (req, res) => {
  const items = await prisma.coleccao.findMany({ where: { userId: req.user.id }, select: { nome: true, itens: true }, take: 30 });
  ok(res, { items });
}));

// Guardar ou partilhar uma colecção: o mesmo nome actualiza a mesma ligação.
router.post('/coleccoes', authenticate, run(async (req, res) => {
  const userId = req.user.id, nome = txt(req.body.nome, 60);
  const itens = (Array.isArray(req.body.itens) ? req.body.itens : []).slice(0, 100)
    .map((i) => ({ url: txt(i?.url, 300), t: txt(i?.t, 120) }))
    .filter((i) => /^\/(?![\/\\])/.test(i.url)); // só páginas da própria aplicação
  if (!nome || !itens.length) return badRequest(res, 'A colecção precisa de nome e de pelo menos um item.');
  const where = { userId_nome: { userId, nome } };
  if (!(await prisma.coleccao.findUnique({ where })) && (await prisma.coleccao.count({ where: { userId } })) >= 30) return badRequest(res, 'Limite de 30 colecções.');
  const c = await prisma.coleccao.upsert({ where, update: { itens }, create: { userId, nome, itens, codigo: crypto.randomBytes(9).toString('base64url') } });
  ok(res, { codigo: c.codigo });
}));

router.delete('/coleccoes', authenticate, run(async (req, res) => {
  await prisma.coleccao.deleteMany({ where: { userId: req.user.id, nome: txt(req.query.nome, 60) } });
  ok(res);
}));

router.get('/coleccoes/:codigo', run(async (req, res) => {
  const c = await prisma.coleccao.findUnique({ where: { codigo: txt(req.params.codigo, 20) }, select: { nome: true, itens: true, user: { select: { name: true, active: true } } } });
  if (!c || !c.user.active) return notFound(res, 'Colecção não encontrada.');
  ok(res, { nome: c.nome, itens: c.itens, autor: c.user.name });
}));

const foto = multer({ storage: multer.memoryStorage(), limits: { fileSize: 4 * 1024 * 1024, files: 1 } }).single('foto');
router.post('/texto-da-foto', authenticate, uploadLimiter, (req, res, next) => foto(req, res, (e) => (e ? badRequest(res, 'Foto demasiado grande (máximo 4 MB).') : next())), run(async (req, res) => {
  const f = req.file;
  if (!f || !/^image\/(jpeg|png|webp)$/.test(f.mimetype)) return badRequest(res, 'Envie uma foto JPG, PNG ou WebP.');
  const r = await ai.callGemini({
    imagens: [{ mimeType: f.mimetype, data: f.buffer.toString('base64') }],
    prompt: 'Escreve em português de Moçambique um anúncio curto para o artigo da foto. Não inventes marca, medidas, estado nem preço que não se vejam. Devolve apenas JSON: {"nome": "...", "descricao": "..."}'
  });
  let j = null;
  try { j = JSON.parse(String(r.text || '').match(/\{[\s\S]*\}/)?.[0]); } catch { /* resposta sem JSON */ }
  if (!r.ok || !j?.nome) return badRequest(res, r.error || 'Não foi possível ler a foto.');
  ok(res, { nome: txt(j.nome, 120), descricao: txt(j.descricao, 1500) });
}));

module.exports = router;
