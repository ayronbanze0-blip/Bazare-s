'use strict';

const notifSvc = require('../services/notificationService');
const blockSvc = require('../services/blockService');
const { nomePublicacao, empresaDe } = require('../services/identidadeService');
const { MAX_IMAGES_PER_POST } = require('../config/uploadLimits');

const fs = require('fs');
const { ok, created, notFound, forbidden, serverError, badRequest } = require('../utils/response');
const { sanitize, paginate, paginateMeta } = require('../utils/helpers');
const uploadSvc = require('../services/uploadService');
const { attachReelEngagement, attachFollowState } = require('../services/feedEngagementService');
const affinitySvc = require('../services/affinityService');
const logger = require('../utils/logger');
const { makeStage } = require('../utils/resilience');
const stage = makeStage('Reels');
const prisma = require('../config/database');
const { doBazar } = require('../utils/estilos');

const resolveBazar = (idOrSlug) =>
  prisma.bazar.findFirst({ where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] } });

// ─── PUBLIC: List reels from a bazar ──────────────────────────────
const list = async (req, res) => {
  try {
    const bazar = await resolveBazar(req.params.idOrSlug);
    if (!bazar) return notFound(res, 'Bazar não encontrado.');
    // Mesma regra do produto único: um bazar suspenso não deve mostrar
    // o seu conteúdo publicamente, mesmo que se conheça o link directo.
    if (!bazar.active) return notFound(res, 'Bazar não encontrado.');

    const { page = 1, limit = 20 } = req.query;
    const { take, skip } = paginate(page, limit);

    const where = await doBazar(prisma, bazar);
    const [reels, total] = await Promise.all([
      prisma.reel.findMany({
        where,
        take, skip,
        orderBy: { createdAt: 'desc' },
        include: { images: { orderBy: { order: 'asc' } }, product: { select: { id: true, name: true, slug: true, price: true } } }
      }),
      prisma.reel.count({ where })
    ]);

    return ok(res, { reels: await attachReelEngagement(reels, req.user?.id), meta: paginateMeta(total, page, limit) });
  } catch (err) {
    logger.error(`[Reels.list] ${err.message}`);
    return serverError(res);
  }
};

// ─── PUBLIC: Global reels feed (mais recentes primeiro) ───────────
// Usado pela página de Reels entre bazares (reels.html junta estes
// vídeos reais aos produtos mais vendidos no mesmo carrossel).
const listGlobal = async (req, res) => {
  try {
    const { page = 1, limit = 10 } = req.query;
    const { take, skip } = paginate(page, limit);
    // Esconde reels de bazares suspensos do feed global — antes só o
    // feed por bazar específico existia; este feed cruza todos os
    // bazares e não filtrava nada.
    const hidden = await blockSvc.getHiddenUserIdsSafe(req.user?.id);
    const where = { AND: [{ OR: [{ bazarId: null }, { bazar: { is: { active: true } } }] }], seller: { active: true }, ...(hidden.size && { sellerId: { notIn: [...hidden] } }) };

    const [reels, total] = await Promise.all([
      prisma.reel.findMany({
        where,
        take, skip,
        orderBy: { createdAt: 'desc' },
        include: {
          images: { orderBy: { order: 'asc' } },
          bazar: { select: { id: true, name: true, slug: true, logoUrl: true } },
          product: { select: { id: true, name: true, slug: true, price: true } }
        }
      }),
      prisma.reel.count({ where })
    ]);

    let reelsOrdered = reels;
    if (req.user?.id) {
      reelsOrdered = await stage('afinidade-ordem', () => affinitySvc.applyAffinityOrder(reels, req.user.id, (r) => r.bazarId), () => reels);
    }
    return ok(res, { reels: await attachFollowState(await attachReelEngagement(reelsOrdered, req.user?.id), req.user?.id), meta: paginateMeta(total, page, limit) });
  } catch (err) {
    logger.error(`[Reels.listGlobal] ${err.message}`);
    return serverError(res);
  }
};

// ─── SELLER: obter um Reel individual (para o formulário de edição) ────
const getOne = async (req, res) => {
  try {
    const bazar = req.params.idOrSlug === '_autor' ? { id: null } : await resolveBazar(req.params.idOrSlug);
    if (!bazar) return notFound(res, 'Bazar não encontrado.');
    const reel = await prisma.reel.findFirst({
      where: { id: req.params.reelId, OR: [{ bazarId: bazar.id }, { bazarId: null, sellerId: req.user.id }] },
      include: { images: { orderBy: { order: 'asc' } }, product: { select: { id: true, name: true, slug: true, price: true } } }
    });
    if (!reel) return notFound(res, 'Reel não encontrado.');
    if (reel.sellerId !== req.user.id) return forbidden(res);
    return ok(res, { reel });
  } catch (err) {
    logger.error(`[Reels.getOne] ${err.message}`);
    return serverError(res);
  }
};

// ─── SELLER: Publicar um Reel (vídeo OU foto) ─────────────────────
const create = async (req, res) => {
  try {
    const bazar = req.params.idOrSlug === '_autor' ? { id: null, sellerId: req.user.id, active: true } : await resolveBazar(req.params.idOrSlug);
    if (!bazar) return notFound(res, 'Bazar não encontrado.');
    if (bazar.sellerId !== req.user.id) return forbidden(res);
    if (!bazar.active) return forbidden(res, 'O seu Bazar está inactivo.');

    // Um Reel é vídeo OU foto — nunca ambos. O vídeo já vem editado e
    // processado pelo editor de vídeo (Fase 3): em vez de reenviar o
    // ficheiro, o frontend refere o `processedVideoJobId` devolvido
    // por POST /api/media/video/process depois de status=DONE. Fotos
    // continuam a chegar por multipart normal ('image').
    const jobId = req.body.processedVideoJobId;
    const imageFiles = req.files?.images || [];
    const imageFile = req.files?.image?.[0];
    if (!jobId && !imageFile && imageFiles.length === 0) return badRequest(res, 'O Reel precisa de um vídeo (editado) ou de uma/várias fotos.');
    if (imageFiles.length > MAX_IMAGES_PER_POST) return badRequest(res, `Máximo de ${MAX_IMAGES_PER_POST} fotos por Reel.`);

    let productId = null;
    if (req.body.productId) {
      const product = await prisma.product.findUnique({ where: { id: req.body.productId } });
      if (product && product.sellerId === req.user.id) productId = product.id;
    }

    let videoUrl = null, videoPublicId = null, imageUrl = null, imagePublicId = null;
    let thumbnailUrl = null, thumbnailPublicId = null, videoDurationSec = null;

    if (jobId) {
      // Se vier jobId E foto(s) ao mesmo tempo, o job de vídeo ganha —
      // mas os ficheiros que o Multer já gravou em disco ficam órfãos
      // se não forem limpos explicitamente (uploadToCloud nunca chega
      // a correr para eles, por isso nunca são apagados pelo caminho normal).
      if (imageFile?.path) fs.unlink(imageFile.path, () => {});
      imageFiles.forEach(f => { if (f.path) fs.unlink(f.path, () => {}); });

      const job = await prisma.videoJob.findUnique({ where: { id: jobId } });
      if (!job || job.userId !== req.user.id) return badRequest(res, 'Vídeo processado não encontrado.');
      if (job.status !== 'DONE') return badRequest(res, 'O vídeo ainda está a ser processado. Aguarda a conclusão antes de publicar.');
      if (job.targetFolder !== 'bazares/reels') {
        return badRequest(res, 'Este vídeo foi processado para outro destino (Story), não para Reels.');
      }
      // Claim atómico — ver storyController.create para a mesma lógica.
      const claim = await prisma.videoJob.updateMany({
        where: { id: jobId, consumedAt: null },
        data: { consumedAt: new Date() }
      });
      if (claim.count === 0) return badRequest(res, 'Este vídeo já foi publicado antes. Processa um novo vídeo.');

      videoUrl = job.resultUrl; videoPublicId = job.resultPublicId;
      thumbnailUrl = job.thumbnailUrl; thumbnailPublicId = job.thumbnailPublicId;
      videoDurationSec = job.durationSec;
    } else if (imageFiles.length > 0) {
      // Reel de várias fotos (carrossel) — sobe todas, guarda a
      // primeira também nos campos legados `imageUrl`/`imagePublicId`
      // para código antigo (notificações/miniaturas) que ainda só olhe
      // para esse campo continuar a mostrar alguma coisa.
      const uploadResults = await uploadSvc.uploadMany(imageFiles, 'bazares/reels');
      const validImages = uploadResults.filter(r => r.ok);
      const imageUploadErrors = uploadResults.filter(r => !r.ok).map(r => r.error);
      if (validImages.length === 0) return badRequest(res, 'Falha ao enviar as fotos.');
      imageUrl = validImages[0].url; imagePublicId = validImages[0].publicId;
      req._reelImagesToCreate = validImages; // consumido depois de criar o Reel
      req._reelImageUploadErrors = imageUploadErrors.length ? imageUploadErrors : undefined;
    } else {
      const up = await uploadSvc.uploadToCloud(imageFile.path, 'bazares/reels');
      if (!up.ok) return badRequest(res, 'Falha ao enviar a foto.');
      imageUrl = up.url; imagePublicId = up.publicId;
    }

    const text = (req.body.text || '').trim().slice(0, 500) || null;
    const publisherName = await nomePublicacao(req);
    const reel = await prisma.reel.create({
      data: {
        bazarId: publisherName ? null : bazar.id,
        sellerId: req.user.id,
        videoUrl, videoPublicId, imageUrl, imagePublicId,
        publisherName,
        companyId: empresaDe(req.body.publishAs),
        thumbnailUrl, thumbnailPublicId, videoDurationSec,
        text,
        productId
      }
    });

    if (req._reelImagesToCreate?.length) {
      await prisma.reelImage.createMany({
        data: req._reelImagesToCreate.map((r, i) => ({ reelId: reel.id, url: r.url, publicId: r.publicId, order: i }))
      });
    }

    const full = await prisma.reel.findUnique({
      where: { id: reel.id },
      include: { images: { orderBy: { order: 'asc' } }, product: { select: { id: true, name: true, slug: true, price: true } } }
    });

    if (publisherName && publisherName === req.user.name) notifSvc.newPostFromPerson(req.user.id, publisherName, text, `reels.html?reel=${reel.id}`).catch(() => {});

    return created(res, { reel: full, imageUploadErrors: req._reelImageUploadErrors }, 'Reel publicado!');
  } catch (err) {
    if (err.user) return badRequest(res, err.message);
    logger.error(`[Reels.create] ${err.message}`);
    return serverError(res);
  }
};

// ─── SELLER: Editar um Reel — legenda, produto associado e (só para
// Reels de FOTO) trocar a foto. Trocar o VÍDEO de um Reel não é
// suportado aqui: o vídeo passa sempre pelo editor/processamento
// (ver create() acima) — para trocar o vídeo, apaga o Reel e publica
// de novo. Editar aqui a legenda/foto/produto de um Reel de vídeo
// continua a funcionar normalmente, só o próprio ficheiro de vídeo
// é que fica de fora.
const update = async (req, res) => {
  try {
    const reel = await prisma.reel.findUnique({ where: { id: req.params.reelId }, include: { images: true } });
    if (!reel) return notFound(res, 'Reel não encontrado.');
    if (reel.sellerId !== req.user.id) return forbidden(res);

    const text = (req.body.text || '').trim().slice(0, 500) || null;
    const data = { text };

    if (req.body.productId !== undefined) {
      if (!req.body.productId) {
        data.productId = null;
      } else {
        const product = await prisma.product.findUnique({ where: { id: req.body.productId } });
        if (product && product.sellerId === req.user.id) data.productId = product.id;
      }
    }

    let imageUploadErrors = [];
    const newFiles = req.files?.images || [];

    if (reel.images.length > 0) {
      // Reel já criado com várias fotos: gere a lista de `ReelImage`
      // tal como nos Posts (`keepImageIds` + `images` novas).
      if (reel.videoUrl) return badRequest(res, 'Este Reel tem vídeo — não é possível trocar por fotos. Apaga e publica de novo.');
      let keepIds = reel.images.map(i => i.id); // por omissão, mantém tudo
      if (req.body.keepImageIds !== undefined) {
        try { keepIds = JSON.parse(req.body.keepImageIds); } catch (_) { keepIds = []; }
        if (!Array.isArray(keepIds)) keepIds = [];

        const toRemove = reel.images.filter(img => !keepIds.includes(img.id));
        if (toRemove.length) {
          await prisma.reelImage.deleteMany({ where: { id: { in: toRemove.map(i => i.id) } } });
          toRemove.forEach(img => { if (img.publicId) uploadSvc.deleteFromCloud(img.publicId).catch(() => {}); });
        }
        await Promise.all(keepIds.map((id, i) =>
          prisma.reelImage.updateMany({ where: { id, reelId: reel.id }, data: { order: i } }).catch(() => {})
        ));
      }

      if (newFiles.length) {
        if (keepIds.length + newFiles.length > MAX_IMAGES_PER_POST) return badRequest(res, `Máximo de ${MAX_IMAGES_PER_POST} fotos por Reel.`);
        const uploadResults = await uploadSvc.uploadMany(newFiles, 'bazares/reels');
        const validImages = uploadResults.filter(r => r.ok);
        imageUploadErrors = uploadResults.filter(r => !r.ok).map(r => r.error);
        if (validImages.length > 0) {
          await uploadSvc.withUploadCleanup(validImages, () => prisma.reelImage.createMany({
            data: validImages.map((r, i) => ({ reelId: reel.id, url: r.url, publicId: r.publicId, order: keepIds.length + i }))
          }));
        }
      }

      // Mantém o campo legado alinhado com a 1ª foto actual, para código
      // antigo que ainda só olhe para `imageUrl` (ex.: notificações).
      const firstImg = await prisma.reelImage.findFirst({ where: { reelId: reel.id }, orderBy: { order: 'asc' } });
      data.imageUrl = firstImg?.url || null;
      data.imagePublicId = firstImg?.publicId || null;
    } else if (newFiles.length > 0) {
      // Reel antigo de foto única (ou sem foto) a ganhar várias fotos de
      // uma vez — é sempre uma substituição total (não dá para "manter"
      // a foto legada individualmente, já que ela não vive em ReelImage).
      if (reel.videoUrl) return badRequest(res, 'Este Reel tem vídeo — não é possível trocar por fotos. Apaga e publica de novo.');
      if (newFiles.length > MAX_IMAGES_PER_POST) return badRequest(res, `Máximo de ${MAX_IMAGES_PER_POST} fotos por Reel.`);
      const uploadResults = await uploadSvc.uploadMany(newFiles, 'bazares/reels');
      const validImages = uploadResults.filter(r => r.ok);
      imageUploadErrors = uploadResults.filter(r => !r.ok).map(r => r.error);
      if (validImages.length === 0) return badRequest(res, 'Falha ao enviar as fotos.');
      if (reel.imagePublicId) uploadSvc.deleteFromCloud(reel.imagePublicId).catch(() => {});
      await uploadSvc.withUploadCleanup(validImages, () => prisma.reelImage.createMany({
        data: validImages.map((r, i) => ({ reelId: reel.id, url: r.url, publicId: r.publicId, order: i }))
      }));
      data.imageUrl = validImages[0].url;
      data.imagePublicId = validImages[0].publicId;
    } else {
      // Reel antigo de foto única, sem fotos novas neste pedido —
      // comportamento de sempre: uma foto nova (campo singular `image`)
      // substitui a única foto; sem ficheiro nenhum, não mexe em nada.
      const imageFile = req.files?.image?.[0];
      if (imageFile) {
        if (reel.videoUrl) return badRequest(res, 'Este Reel tem vídeo — não é possível trocar por uma foto. Apaga e publica de novo.');
        const up = await uploadSvc.uploadToCloud(imageFile.path, 'bazares/reels');
        if (!up.ok) return badRequest(res, 'Falha ao enviar a foto.');
        if (reel.imagePublicId) uploadSvc.deleteFromCloud(reel.imagePublicId).catch(() => {});
        data.imageUrl = up.url;
        data.imagePublicId = up.publicId;
      }
    }

    const updated = await prisma.reel.update({
      where: { id: reel.id },
      data,
      include: { images: { orderBy: { order: 'asc' } }, product: { select: { id: true, name: true, slug: true, price: true } } }
    });

    return ok(res, { reel: updated, imageUploadErrors: imageUploadErrors.length ? imageUploadErrors : undefined }, 'Reel actualizado.');
  } catch (err) {
    logger.error(`[Reels.update] ${err.message}`);
    return serverError(res);
  }
};

// ─── SELLER/ADMIN: Apagar um Reel ─────────────────────────────────
const remove = async (req, res) => {
  try {
    const reel = await prisma.reel.findUnique({ where: { id: req.params.reelId }, include: { images: true } });
    if (!reel) return notFound(res, 'Reel não encontrado.');
    if (reel.sellerId !== req.user.id && req.user.role !== 'ADMIN') return forbidden(res);

    if (reel.videoPublicId) uploadSvc.deleteFromCloud(reel.videoPublicId).catch(() => {});
    if (reel.imagePublicId) uploadSvc.deleteFromCloud(reel.imagePublicId).catch(() => {});
    if (reel.thumbnailPublicId) uploadSvc.deleteFromCloud(reel.thumbnailPublicId).catch(() => {});
    reel.images.forEach(img => { if (img.publicId) uploadSvc.deleteFromCloud(img.publicId).catch(() => {}); });
    await prisma.reel.delete({ where: { id: reel.id } });
    return ok(res, {}, 'Reel removido.');
  } catch (err) {
    logger.error(`[Reels.remove] ${err.message}`);
    return serverError(res);
  }
};

module.exports = { list, listGlobal, getOne, create, update, remove };
