'use strict';

const router = require('express').Router();
const ctrl = require('../controllers/userController');
const blockCtrl = require('../controllers/blockController');
const { authenticate, optionalAuth } = require('../middleware/auth');
const { upload } = require('../services/uploadService');
const { uploadLimiter, accountSecurityLimiter, socialWriteLimiter } = require('../middleware/rateLimiter');

// ─── Authenticated ────────────────────────────────────────────────
const browse = require('../controllers/browseController');
router.get('/me/stats', authenticate, ctrl.myStats);
router.put('/me', authenticate, uploadLimiter, upload.single('avatar'), ctrl.updateProfile);
router.put('/me/cover', authenticate, uploadLimiter, upload.single('cover'), ctrl.updateCover);
router.put('/me/password', authenticate, accountSecurityLimiter, ctrl.changePassword);
router.put('/me/onboarding', authenticate, ctrl.onboarding);
router.delete('/me', authenticate, accountSecurityLimiter, ctrl.deleteAccount);
router.post('/:id/thumb', authenticate, socialWriteLimiter, ctrl.sendThumb);
const seguirPessoa = require('../controllers/userFollowController');
router.get('/:id/follow', optionalAuth, seguirPessoa.status);
router.post('/:id/follow', authenticate, socialWriteLimiter, seguirPessoa.follow);
router.delete('/:id/follow', authenticate, socialWriteLimiter, seguirPessoa.unfollow);
router.post('/:id/block', authenticate, socialWriteLimiter, blockCtrl.block);
router.delete('/:id/block', authenticate, blockCtrl.unblock);

// ─── Autocomplete de menções ("@") — antes de /:id para não colidir ─
router.get('/search/mentions', authenticate, ctrl.searchMentionable);
// ─── Lista de bloqueados — também antes de /:id pela mesma razão (uma
// rota estática de um segmento só, como '/:id', tinha de vir primeiro
// ou '/:id' apanhava "blocked" como se fosse um userId). ─────────────
router.get('/blocked', authenticate, blockCtrl.myBlocked);
// ─── Presença em lote (pontinho "online") — antes de '/:id' pela mesma razão ──
router.get('/presence', authenticate, ctrl.getPresence);
// ─── @menção → utilizador (2 segmentos; antes das rotas '/:id/...') ──
router.get('/username/:username', optionalAuth, ctrl.byUsername);

// ─── Public ───────────────────────────────────────────────────────
// Deve ficar por último para não capturar /me como :id
router.get('/:id/view', optionalAuth, browse.userView);
router.get('/:id/posts', optionalAuth, browse.userPosts);
router.get('/:id/reels', optionalAuth, browse.userReels);
router.get('/:id/products', optionalAuth, browse.userProducts);
router.get('/:id/followers', optionalAuth, browse.userFollowers);
router.get('/:id/following', authenticate, browse.userFollowing);
router.get('/:id', optionalAuth, ctrl.publicProfile);

// Pedido gratuito antigo: agora a verificação é paga (POST /api/verification).
router.post('/me/request-verification', authenticate, (req, res) => res.status(400).json({ success: false, message: 'Pede a verificação na página /verificacao.' }));

module.exports = router;
