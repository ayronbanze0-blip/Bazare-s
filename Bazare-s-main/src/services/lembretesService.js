'use strict';

// Avisa 2 a 3 dias antes de algo pago ou publicado terminar. Corre de hora a hora;
// a própria notificação serve de marca para não repetir (a mensagem inclui a data).
const DIA = 864e5;
const data = (d) => new Date(d).toLocaleDateString('pt-MZ', { timeZone: 'Africa/Maputo', day: '2-digit', month: '2-digit' });

async function lembrarFins(db, notif, agora = Date.now()) {
  const janela = { gt: new Date(agora + 2 * DIA), lte: new Date(agora + 3 * DIA) };
  const [pro, selo, vagas, anuncios] = await Promise.all([
    db.user.findMany({ where: { active: true, proUntil: janela }, select: { id: true, proUntil: true } }),
    db.user.findMany({ where: { active: true, sokoVerifiedUntil: janela }, select: { id: true, sokoVerifiedUntil: true } }),
    db.job.findMany({ where: { status: 'ACTIVA', expiresAt: janela }, select: { employerId: true, title: true, expiresAt: true } }),
    db.adCampaign.findMany({ where: { status: 'APROVADA', endsAt: janela }, select: { ownerId: true, title: true, endsAt: true } }),
  ]);
  const avisos = [
    ...pro.map((u) => [u.id, 'Sokofy Pro a terminar', `Termina a ${data(u.proUntil)}.`, '/pro']),
    ...selo.map((u) => [u.id, 'Selo Soko Verification a terminar', `Termina a ${data(u.sokoVerifiedUntil)}.`, '/soko-verification']),
    ...vagas.map((j) => [j.employerId, 'Vaga a terminar', `«${j.title}» termina a ${data(j.expiresAt)}. Pode renovar.`, '/vagas?aba=minhas']),
    ...anuncios.map((a) => [a.ownerId, 'Campanha a terminar', `«${a.title}» termina a ${data(a.endsAt)}.`, '/ads']),
  ];
  let enviados = 0;
  for (const [userId, title, message, link] of avisos) {
    if (await db.notification.findFirst({ where: { userId, title, message }, select: { id: true } })) continue;
    await notif.push(userId, { type: 'INFO', category: 'system', title, message, link });
    enviados++;
  }
  return enviados;
}

module.exports = { lembrarFins };
