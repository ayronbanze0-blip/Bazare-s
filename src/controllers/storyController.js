'use strict';

const { nomePublicacao, empresaDe } = require('../services/identidadeService');
const { MAX_STORIES_PER_BAZAR_LIST } = require('../config/uploadLimits');

const { ok, created, notFound, forbidden, serverError, badRequest } = require('../utils/response');
const { sanitize } = require('../utils/helpers');
const uploadSvc = require('../services/uploadService');
const notifSvc = require('../services/notificationService');
const blockSvc = require('../services/blockService');
const logger = require('../utils/logger');
const prisma = require('../config/database');

const STORY_TTL_MS = 24 * 60 * 60 * 1000;

const resolveBazar = (idOrSlug) =>
  prisma.bazar.findFirst({ where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] } });

// ─── GET /api/stories — histórias activas, agrupadas por bazar ───
// Usado na barra de histórias da Home. Devolve só bazares com pelo
// menos uma história ainda dentro das 24h, mais recentes primeiro,
// com `hasUnseen` para desenhar o anel a verde (por ver) ou cinza
// (já vistas por este utilizador).
const list = async (req, res) => {
  try {
    // Limites de segurança: no máximo MAX_BAZAR_GROUPS bazares com
    // histórias, e no máximo MAX_STORIES_PER_BAZAR por bazar. Antes
    // disto, a query carregava TODAS as stories das últimas 24h de
    // uma vez — com muitos vendedores activos isto crescia para uma
    // query e payload enormes. Não é paginação "verdadeira" (a barra
    // de stories não pagina como um feed), mas limita o pior caso.
    const MAX_STORIES_PER_BAZAR = MAX_STORIES_PER_BAZAR_LIST;
    const MAX_BAZAR_GROUPS = 60;

    const hidden = await blockSvc.getHiddenUserIdsSafe(req.user?.id);
    const stories = await prisma.story.findMany({
      where: { expiresAt: { gt: new Date() }, seller: { active: true }, ...(hidden.size && { sellerId: { notIn: [...hidden] } }) },
      orderBy: { createdAt: 'desc' },
      take: MAX_BAZAR_GROUPS * MAX_STORIES_PER_BAZAR,
      include: {
        bazar: { select: { id: true, name: true, slug: true, logoUrl: true } },
        seller: { select: { id: true, name: true, avatarUrl: true, isPremium: true } },
        product: { select: { id: true, name: true, slug: true, price: true } },
        ...(req.user && { views: { where: { userId: req.user.id }, select: { id: true } } })
      }
    });

    const byBazar = new Map();
    for (const s of stories) {
      const key = s.publisherName ? `autor:${s.sellerId}:${s.publisherName}` : s.bazarId;
      if (!byBazar.has(key)) byBazar.set(key, { bazar: s.publisherName ? { id: key, name: s.publisherName, slug: `autor-${s.sellerId}`, logoUrl: s.seller?.name === s.publisherName ? s.seller?.avatarUrl || null : null } : s.bazar, seller: s.seller, stories: [], hasUnseen: false });
      const group = byBazar.get(key);
      if (group.stories.length >= MAX_STORIES_PER_BAZAR) continue;
      const seen = req.user ? (s.views?.length > 0) : false;
      group.stories.push({ id: s.id, imageUrl: s.imageUrl, videoUrl: s.videoUrl, text: s.text, backgroundId: s.backgroundId, product: s.product, createdAt: s.createdAt, expiresAt: s.expiresAt, seen });
      if (!seen) group.hasUnseen = true;
    }
    // Bazares com história por ver aparecem primeiro (como no Instagram).
    const groups = [...byBazar.values()]
      .sort((a, b) => (b.hasUnseen - a.hasUnseen))
      .slice(0, MAX_BAZAR_GROUPS);

    return ok(res, { groups });
  } catch (err) {
    logger.error(`[Stories.list] ${err.message}`);
    return serverError(res);
  }
};

// ─── SELLER: Publicar uma história ────────────────────────────────
const create = async (req, res) => {
  try {
    const bazar = req.params.idOrSlug === '_autor' ? { id: null, sellerId: req.user.id, active: true } : await resolveBazar(req.params.idOrSlug);
    if (!bazar) return notFound(res, 'Bazar não encontrado.');
    if (bazar.sellerId !== req.user.id) return forbidden(res);
    // Mesma verificação aplicada em Product.create — um vendedor suspenso
    // (bazar.active=false) não deve poder publicar novo conteúdo só
    // porque o access token ainda não expirou.
    if (!bazar.active) return forbidden(res, 'O seu Bazar está inactivo.');

    // Uma história é imagem OU vídeo — nunca ambos. O vídeo já vem
    // editado e processado pelo editor de vídeo (Fase 3): em vez de
    // reenviar o ficheiro, o frontend refere o `processedVideoJobId`
    // devolvido por POST /api/media/video/process depois de
    // status=DONE. Fotos continuam a chegar por multipart normal
    // ('image').
    const jobId = req.body.processedVideoJobId;
    const imageFile = req.files?.image?.[0];

    // História de texto puro (sem foto/vídeo): precisa de um fundo
    // válido (1-8) e de texto — mesma ideia dos Posts de texto.
    let backgroundId = null;
    if (!imageFile && !jobId) {
      const n = parseInt(req.body.backgroundId, 10);
      const textForBg = (req.body.text || '').trim();
      if (n >= 1 && n <= 8 && textForBg) {
        backgroundId = n;
      } else {
        return badRequest(res, 'A história precisa de uma foto, de um vídeo (editado), ou de um fundo com texto.');
      }
    }

    let imageUrl = null, imagePublicId = null, videoUrl = null, videoPublicId = null;
    let thumbnailUrl = null, thumbnailPublicId = null, videoDurationSec = null;

    if (imageFile) {
      const up = await uploadSvc.uploadToCloud(imageFile.path, 'bazares/stories');
      if (!up.ok) return badRequest(res, 'Falha ao enviar a imagem.');
      imageUrl = up.url; imagePublicId = up.publicId;
    } else {
      const job = await prisma.videoJob.findUnique({ where: { id: jobId } });
      if (!job || job.userId !== req.user.id) return badRequest(res, 'Vídeo processado não encontrado.');
      if (job.status !== 'DONE') return badRequest(res, 'O vídeo ainda está a ser processado. Aguarda a conclusão antes de publicar.');
      // Um job de vídeo pertence a UM destino (stories OU reels), definido
      // quando foi pedido o processamento — sem esta verificação, um vídeo
      // editado para Reel podia ser publicado como Story (ou vice-versa).
      if (job.targetFolder !== 'bazares/stories') {
        return badRequest(res, 'Este vídeo foi processado para outro destino (Reel), não para Stories.');
      }
      // Claim atómico: um VideoJob só pode ser consumido UMA vez. Sem isto,
      // o mesmo `processedVideoJobId` podia ser reenviado (duplo clique,
      // ou reutilização deliberada) e publicar o mesmo vídeo repetidamente.
      const claim = await prisma.videoJob.updateMany({
        where: { id: jobId, consumedAt: null },
        data: { consumedAt: new Date() }
      });
      if (claim.count === 0) return badRequest(res, 'Este vídeo já foi publicado antes. Processa um novo vídeo.');

      videoUrl = job.resultUrl; videoPublicId = job.resultPublicId;
      thumbnailUrl = job.thumbnailUrl; thumbnailPublicId = job.thumbnailPublicId;
      videoDurationSec = job.durationSec;
    }

    const text = (req.body.text || '').trim().slice(0, 200) || null;

    // Produto associado (opcional) — mesma validação de posse dos Reels/Posts.
    let productId = null;
    if (req.body.productId) {
      const product = await prisma.product.findUnique({ where: { id: req.body.productId } });
      if (product && product.sellerId === req.user.id) productId = product.id;
    }

    const now = new Date();
    const publisherName = await nomePublicacao(req);
    const story = await prisma.story.create({
      data: {
        bazarId: publisherName ? null : bazar.id,
        publisherName,
        companyId: empresaDe(req.body.publishAs),
        sellerId: req.user.id,
        imageUrl, imagePublicId, videoUrl, videoPublicId,
        thumbnailUrl, thumbnailPublicId, videoDurationSec,
        text, backgroundId, productId,
        createdAt: now,
        expiresAt: new Date(now.getTime() + STORY_TTL_MS)
      }
    });

    return created(res, { story }, 'História publicada — fica visível durante 24h.');
  } catch (err) {
    if (err.user) return badRequest(res, err.message);
    logger.error(`[Stories.create] ${err.message}`);
    return serverError(res);
  }
};

// ─── POST /api/stories/:id/view — marca como vista pelo utilizador ─
const markViewed = async (req, res) => {
  try {
    await prisma.storyView.upsert({
      where: { storyId_userId: { storyId: req.params.id, userId: req.user.id } },
      update: {},
      create: { storyId: req.params.id, userId: req.user.id }
    });
    return ok(res, { viewed: true });
  } catch (err) {
    // Não é crítico — se falhar, a pior consequência é a história
    // continuar a aparecer como "por ver". Nunca deve rebentar a UI.
    logger.error(`[Stories.markViewed] ${err.message}`);
    return ok(res, { viewed: false });
  }
};

// ─── POST /api/stories/:storyId/reply — responder a uma história ──
// Ao estilo Instagram: a resposta não cria um sistema de comentários
// novo — vira uma mensagem normal no chat com o vendedor, com a foto
// da história em anexo para dar contexto de que se está a responder.
const reply = async (req, res) => {
  try {
    const story = await prisma.story.findUnique({ where: { id: req.params.storyId } });
    if (!story) return notFound(res, 'História não encontrada.');
    if (story.expiresAt < new Date()) return badRequest(res, 'Esta história já expirou.');
    if (story.sellerId === req.user.id) return badRequest(res, 'Não pode responder à sua própria história.');
    // A resposta a uma história cria uma mensagem de chat — tem de respeitar os
    // bloqueios exactamente como o envio normal de mensagens (antes contornava-os).
    if (await blockSvc.isBlockedEither(req.user.id, story.sellerId)) {
      return forbidden(res, 'Não é possível responder a esta história.');
    }

    const text = sanitize(req.body.text || '');
    if (!text) return badRequest(res, 'Escreva uma resposta.');
    if (text.length > 500) return badRequest(res, 'Máximo de 500 caracteres.');

    const [userAId, userBId] = [req.user.id, story.sellerId].sort();
    let chat = await prisma.chat.findUnique({ where: { userAId_userBId: { userAId, userBId } } });
    if (!chat) {
      try {
        chat = await prisma.chat.create({ data: { userAId, userBId } });
      } catch (createErr) {
        if (createErr.code !== 'P2002') throw createErr;
        chat = await prisma.chat.findUnique({ where: { userAId_userBId: { userAId, userBId } } });
      }
    }

    const message = await prisma.message.create({
      data: {
        chatId: chat.id,
        senderId: req.user.id,
        text: `Respondeu à sua história: "${text}"`,
        imageUrl: story.imageUrl
      },
      include: { sender: { select: { id: true, name: true, avatarUrl: true } } }
    });

    await prisma.chat.update({ where: { id: chat.id }, data: { updatedAt: new Date() } });

    const io = req.app.get('io');
    if (io) {
      io.to(`chat:${chat.id}`).emit('message:new', message);
      io.to(`user:${story.sellerId}`).emit('chat:unread', { chatId: chat.id });
    }
    notifSvc.newMessage(story.sellerId, req.user.name, `respondeu à sua história`, chat.id, req.user.id);

    return created(res, { chatId: chat.id, message }, 'Resposta enviada.');
  } catch (err) {
    logger.error(`[Stories.reply] ${err.message}`);
    return serverError(res);
  }
};

// ─── GET /api/stories/:storyId/viewers — quem viu (só o dono vê) ──
// Tal como no Instagram: o vendedor consegue ver a lista de quem viu
// cada história sua, e o total.
const viewers = async (req, res) => {
  try {
    const story = await prisma.story.findUnique({ where: { id: req.params.storyId } });
    if (!story) return notFound(res, 'História não encontrada.');
    if (story.sellerId !== req.user.id) return forbidden(res);

    // Limite de 200 linhas (uma história muito vista podia devolver milhares);
    // `count` continua a ser o total real.
    const [views, count] = await Promise.all([
      prisma.storyView.findMany({
        where: { storyId: story.id },
        include: { user: { select: { id: true, name: true, avatarUrl: true } } },
        orderBy: { createdAt: 'desc' },
        take: 200
      }),
      prisma.storyView.count({ where: { storyId: story.id } })
    ]);

    return ok(res, { count, views });
  } catch (err) {
    logger.error(`[Stories.viewers] ${err.message}`);
    return serverError(res);
  }
};

// ─── SELLER: obter uma história individual (para o formulário de edição) ──
const getOne = async (req, res) => {
  try {
    const story = await prisma.story.findUnique({
      where: { id: req.params.storyId },
      include: { product: { select: { id: true, name: true, slug: true, price: true } } }
    });
    if (!story) return notFound(res, 'História não encontrada.');
    if (story.sellerId !== req.user.id) return forbidden(res);
    return ok(res, { story });
  } catch (err) {
    logger.error(`[Stories.getOne] ${err.message}`);
    return serverError(res);
  }
};

// ─── SELLER: Editar a legenda de uma história (antes de expirar) ──
// Também aceita trocar a foto (campo multipart "image") quando a
// história é do tipo foto — vídeo continua só editável na legenda,
// tal como Reels (trocar o vídeo exige apagar e publicar de novo).
const updateText = async (req, res) => {
  try {
    const story = await prisma.story.findUnique({ where: { id: req.params.storyId } });
    if (!story) return notFound(res, 'História não encontrada.');
    if (story.sellerId !== req.user.id) return forbidden(res);
    if (story.expiresAt < new Date()) return badRequest(res, 'Esta história já expirou.');

    const text = (req.body.text || '').trim().slice(0, 200) || null;
    const data = { text };

    // Fundo só é editável em histórias de texto puro (sem foto/vídeo).
    if (!story.imageUrl && !story.videoUrl && req.body.backgroundId !== undefined) {
      const n = parseInt(req.body.backgroundId, 10);
      data.backgroundId = (n >= 1 && n <= 8) ? n : story.backgroundId;
    }

    if (req.body.productId !== undefined) {
      if (!req.body.productId) {
        data.productId = null;
      } else {
        const product = await prisma.product.findUnique({ where: { id: req.body.productId } });
        data.productId = (product && product.sellerId === req.user.id) ? product.id : null;
      }
    }

    const imageFile = req.files?.image?.[0] || req.file;
    if (imageFile) {
      if (story.videoUrl) return badRequest(res, 'Esta história tem vídeo — não é possível trocar por uma foto. Apaga e publica de novo.');
      const up = await uploadSvc.uploadToCloud(imageFile.path, 'bazares/stories');
      if (!up.ok) return badRequest(res, 'Falha ao enviar a foto.');
      if (story.imagePublicId) uploadSvc.deleteFromCloud(story.imagePublicId).catch(() => {});
      data.imageUrl = up.url;
      data.imagePublicId = up.publicId;
    }

    const updated = await prisma.story.update({
      where: { id: story.id },
      data,
      include: { product: { select: { id: true, name: true, slug: true, price: true } } }
    });
    return ok(res, { story: updated }, 'História actualizada.');
  } catch (err) {
    logger.error(`[Stories.updateText] ${err.message}`);
    return serverError(res);
  }
};

// ─── SELLER/ADMIN: Apagar uma história antes das 24h ──────────────
const remove = async (req, res) => {
  try {
    const story = await prisma.story.findUnique({ where: { id: req.params.storyId } });
    if (!story) return notFound(res, 'História não encontrada.');
    if (story.sellerId !== req.user.id && req.user.role !== 'ADMIN') return forbidden(res);

    if (story.imagePublicId) uploadSvc.deleteFromCloud(story.imagePublicId).catch(() => {});
    if (story.videoPublicId) uploadSvc.deleteFromCloud(story.videoPublicId).catch(() => {});
    if (story.thumbnailPublicId) uploadSvc.deleteFromCloud(story.thumbnailPublicId).catch(() => {});
    await prisma.story.delete({ where: { id: story.id } });
    return ok(res, {}, 'História removida.');
  } catch (err) {
    logger.error(`[Stories.remove] ${err.message}`);
    return serverError(res);
  }
};

module.exports = { list, create, markViewed, getOne, updateText, remove, reply, viewers };
