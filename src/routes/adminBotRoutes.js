'use strict';
const router = require('express').Router();
const { authenticate, isAdmin } = require('../middleware/auth');
const bot = require('../services/adminBot');
const { ok, serverError } = require('../utils/response');
const logger = require('../utils/logger');

router.post('/', authenticate, isAdmin, async (req, res) => {
  try { ok(res, { resposta: await bot.responder(req.body.pergunta) }); }
  catch (e) { logger.error(`[AdminBot] ${e.message}`); serverError(res); }
});
module.exports = router;
