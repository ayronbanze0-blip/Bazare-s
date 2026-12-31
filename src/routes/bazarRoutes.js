'use strict';

const { MAX_IMAGES_PER_POST } = require('../config/uploadLimits');

const { publicTrackLimiter } = require('../middleware/rateLimiter');
const router = require('express').Router();
const { ESTILOS, VOZES } = require('../utils/estilos');
const { body } = require('express-validator');
const ctrl = require('../controllers/bazarController');
const experienceCtrl = require('../controllers/experienceController');
const browse = require('../controllers/browseController');
const announcementCtrl = require('../controllers/announcementController');
const storyCtrl = require('../controllers/storyController');
const reelCtrl = require('../controllers/reelController');
const { authenticate, isSeller, optionalAuth } = require('../middleware/auth');
const { upload, uploadMedia } = require('../services/uploadService');

const bazarValidation = [
  body('name').trim().isLength({ min: 3, max: 100 }).withMessage('Nome deve ter entre 3 e 100 caracteres.'),
  body('description').optional().trim().isLength({ max: 1000 }).withMessage('Descrição demasiado longa.'),
  body('category').notEmpty().withMessage('Categoria obrigatória.'),
  body('estilo').optional({ values: 'falsy' }).isIn(ESTILOS).withMessage('Tipo de actividade inválido.'),
  body('voz').optional({ values: 'falsy' }).isIn(VOZES).withMessage('Escolha quem fala.')
];

// Visitantes sem sessão: mesma listagem servida da memória durante 20 s (ver middleware/publicCache.js).
const anonCache = require('../middleware/publicCache').publicCache({ ttlMs: 20 * 1000 });
const semBazarOu = (mw) => (req, res, next) => (req.params.idOrSlug === '_autor' ? next() : mw(req, res, next));
router.get('/', anonCache, ctrl.list);
router.get('/me', authenticate, isSeller, ctrl.myBazar);
router.get('/ranking', anonCache, ctrl.ranking);
router.get('/:idOrSlug/products', optionalAuth, browse.bazarProducts);
router.get('/:idOrSlug/posts', optionalAuth, announcementCtrl.list);   // alias de /announcements (nome do documento)
router.get('/:idOrSlug/reviews', browse.bazarReviews);
router.get('/:idOrSlug/followers', browse.bazarFollowers);
router.get('/:idOrSlug/trust', require('../controllers/trustController').publicTrust);
router.get('/:idOrSlug/view', optionalAuth, experienceCtrl.bazarView); // experiência: bazar + dono + produtos + posts + reels, 1 pedido
router.get('/:idOrSlug', optionalAuth, ctrl.getOne);
router.post('/:idOrSlug/whatsapp-click', publicTrackLimiter, ctrl.trackWhatsappClick);
router.get('/:idOrSlug/follow-status', optionalAuth, ctrl.followStatus);
router.post('/:idOrSlug/follow', authenticate, ctrl.toggleFollow);
router.get('/:idOrSlug/announcements', announcementCtrl.list);
router.get('/:idOrSlug/announcements/:announcementId', authenticate, isSeller, announcementCtrl.getOne);
// Até MAX_IMAGES_PER_POST (20) fotos por anúncio (campo multipart "images"), como pedido em anuncio.html.
router.post('/:idOrSlug/announcements', authenticate, semBazarOu(isSeller), upload.array('images', MAX_IMAGES_PER_POST), announcementCtrl.create);
router.put('/:idOrSlug/announcements/:announcementId', authenticate, isSeller, upload.array('images', MAX_IMAGES_PER_POST), announcementCtrl.update);
router.delete('/:idOrSlug/announcements/:announcementId', authenticate, isSeller, announcementCtrl.remove);

// Histórias: imagem OU vídeo no mesmo endpoint (campos "image" / "video").
router.post(
  '/:idOrSlug/stories',
  authenticate, semBazarOu(isSeller),
  uploadMedia.fields([{ name: 'image', maxCount: 1 }, { name: 'video', maxCount: 1 }]),
  storyCtrl.create
);

// Reels: vídeo OU foto (campos "video" / "image"), legenda opcional e produto associado opcional.
router.get('/:idOrSlug/reels', optionalAuth, reelCtrl.list);
router.get('/:idOrSlug/reels/:reelId', authenticate, isSeller, reelCtrl.getOne);
router.post(
  '/:idOrSlug/reels',
  authenticate, semBazarOu(isSeller),
  uploadMedia.fields([{ name: 'video', maxCount: 1 }, { name: 'image', maxCount: 1 }, { name: 'images', maxCount: MAX_IMAGES_PER_POST }]),
  reelCtrl.create
);
router.put(
  '/:idOrSlug/reels/:reelId',
  authenticate, isSeller,
  uploadMedia.fields([{ name: 'image', maxCount: 1 }, { name: 'images', maxCount: MAX_IMAGES_PER_POST }]),
  reelCtrl.update
);
router.delete('/:idOrSlug/reels/:reelId', authenticate, isSeller, reelCtrl.remove);

router.post('/', authenticate, isSeller, bazarValidation, ctrl.create);
router.put('/me', authenticate, isSeller, upload.fields([{ name: 'banner', maxCount: 1 }, { name: 'logo', maxCount: 1 }]), ctrl.update);

module.exports = router;
