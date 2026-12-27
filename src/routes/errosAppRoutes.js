'use strict';
const router = require('express').Router();
const bot = require('../services/adminBot');
const { ok } = require('../utils/response');
// Erros vistos no telemóvel dos utilizadores (só em memória; o limitador geral da API aplica-se).
router.post('/', (req, res) => { bot.erroApp(req.body || {}); ok(res); });
module.exports = router;
