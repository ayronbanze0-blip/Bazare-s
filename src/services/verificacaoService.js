'use strict';

// Verificação de conta: paga a taxa, o selo é atribuído sozinho ao fim de alguns minutos.
// Não há recusa. Um selo mal usado retira-se no painel de utilizadores.
const MINUTOS = Number(process.env.VERIFICATION_MINUTES) || 10;

async function atribuirSelos(db, notif, { userId, agora = Date.now() } = {}) {
  const pagos = { active: true, verifiedSeller: false, verificationSuspendedAt: null, verificationRequestedAt: { lte: new Date(agora - MINUTOS * 60000) } };
  const lista = await db.user.findMany({ where: { ...pagos, ...(userId && { id: userId }) }, select: { id: true }, take: 100 });
  let n = 0;
  for (const u of lista) {
    // Claim atómico: o job e o ecrã podem correr ao mesmo tempo, o aviso sai uma vez.
    const r = await db.user.updateMany({ where: { ...pagos, id: u.id }, data: { verifiedSeller: true, verificationRequestedAt: null } });
    if (!r.count) continue;
    n++;
    await notif.push(u.id, { type: 'SUCCESS', category: 'system', title: 'Verificação', message: 'A sua conta foi verificada.', link: '/verificacao' });
  }
  return n;
}

module.exports = { atribuirSelos, MINUTOS };
