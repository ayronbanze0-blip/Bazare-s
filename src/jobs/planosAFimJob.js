'use strict';
// Avisa antes de o Pro (3 dias) e uma promoção (1 dia) acabarem. Um aviso por data, mesmo após reinícios.
const prisma = require('../config/database');
const notif = require('../services/notificationService');
const logger = require('../utils/logger');

const dia = (d) => d.toLocaleDateString('pt-MZ', { timeZone: 'Africa/Maputo' });
const ate = (dias) => ({ gt: new Date(), lte: new Date(Date.now() + dias * 864e5) });

async function avisarUmaVez(userId, title, message, link) {
  if (await prisma.notification.findFirst({ where: { userId, title, message } })) return;
  await notif.push(userId, { type: 'INFO', title, message, link, email: true });
}

async function correr() {
  for (const u of await prisma.user.findMany({ where: { proUntil: ate(3) }, select: { id: true, proUntil: true } })) {
    await avisarUmaVez(u.id, 'O Sokofy Pro está a acabar', `Termina em ${dia(u.proUntil)}.`, '/pro');
  }
  for (const u of await prisma.user.findMany({ where: { isPremium: true, premiumExpiresAt: ate(3) }, select: { id: true, premiumExpiresAt: true } })) {
    await avisarUmaVez(u.id, 'A Conta Premium está a acabar', `Termina em ${dia(u.premiumExpiresAt)}.`, '/premium');
  }
  for (const b of await prisma.boost.findMany({ where: { endsAt: ate(1) }, select: { userId: true, endsAt: true } })) {
    await avisarUmaVez(b.userId, 'A promoção está a acabar', `Termina em ${dia(b.endsAt)}.`, '/promote');
  }
}

const schedulePlanosAFim = () => {
  const run = () => correr().then(() => require('../routes/eventRoutes').repassarVencidos())
    .then(() => require('../services/adService').encerrarVencidas())
    .then(() => require('../services/servicePayService').libertarVencidos()).catch((e) => logger.warn(`[PlanosAFim] ${e.message}`));
  setTimeout(run, 60000).unref();
  setInterval(run, 6 * 3600 * 1000).unref();
};

module.exports = { schedulePlanosAFim, correr };
