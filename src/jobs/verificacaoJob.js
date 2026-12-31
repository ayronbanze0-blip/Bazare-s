'use strict';

const logger = require('../utils/logger');
const { noOverlap } = require('../utils/noOverlap');

function scheduleVerificationJob() {
  const correr = noOverlap(async () => {
    try {
      await require('../services/verificacaoService').atribuirSelos(require('../config/database'), require('../services/notificationService'));
    } catch (e) { logger.error(`[verificacaoJob] ${e.message}`); }
  });
  const timers = [setTimeout(correr, 20 * 1000), setInterval(correr, 60 * 1000)];
  timers.forEach((t) => t.unref && t.unref());
  return timers;
}

module.exports = { scheduleVerificationJob };
