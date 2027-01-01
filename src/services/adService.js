'use strict';
// Cobrança por clique e por mil visualizações: o orçamento é pago adiantado, gasta-se por resultado
// e o que sobra volta à carteira quando a campanha acaba.
const crypto = require('crypto');
const prisma = require('../config/database');
const wallet = require('./walletService');
const notif = require('./notificationService');
const logger = require('../utils/logger');

const r2 = (v) => Math.round(v * 100) / 100;
const FOLGA = 1e-6; // os valores são Float: evita recusar o último resultado por arredondamento
// Dia em Maputo (UTC+2), no formato AAAA-MM-DD.
const dia = (atras = 0) => new Date(Date.now() + 2 * 36e5 - atras * 864e5).toISOString().slice(0, 10);
const custo = (c) => (c.billing === 'CPC' ? c.unitPrice : c.billing === 'CPM' ? c.unitPrice / 1000 : 0);

const contarDia = (adId, campo, valor = 0) => prisma.adDaily.upsert({ where: { adId_day: { adId, day: dia() } }, create: { adId, day: dia(), [campo]: 1, spent: valor }, update: { [campo]: { increment: 1 }, spent: { increment: valor } } })
  .catch((e) => logger.warn(`[Ads] contagem diária: ${e.message}`));

// Só as campanhas que ainda podem pagar o próximo resultado (total e do dia).
async function comOrcamento(lista) {
  const diarias = lista.filter((a) => a.dailyBudget);
  const hoje = diarias.length ? await prisma.adDaily.findMany({ where: { adId: { in: diarias.map((a) => a.id) }, day: dia() } }) : [];
  return lista.filter((a) => {
    const v = custo(a);
    if (!v) return true;
    if (a.spent + v > a.paid + FOLGA) return false;
    return !a.dailyBudget || (hoje.find((d) => d.adId === a.id)?.spent || 0) + v <= a.dailyBudget + FOLGA;
  });
}

// Reserva o valor de um resultado. Atómico: dois pedidos em simultâneo não passam o orçamento total.
async function cobrar(c, valor) {
  const [ok] = await comOrcamento([c]);
  if (!ok) return false;
  const r = await prisma.adCampaign.updateMany({ where: { id: c.id, status: 'APROVADA', spent: { lte: c.paid - valor + FOLGA } }, data: { spent: { increment: valor } } });
  if (!r.count) return false;
  if (c.spent + valor * 2 > c.paid + FOLGA) await encerrar(c.id).catch((e) => logger.warn(`[Ads] acerto: ${e.message}`));
  return true;
}

// Termina e devolve o que não foi gasto. Devolve o valor, ou null se já estava terminada.
async function encerrar(id) {
  const admin = await wallet.getPlatformAdmin(prisma);
  const feito = await prisma.$transaction(async (tx) => {
    // Fecha primeiro: a partir daqui não se cobra mais nada, e só um pedido faz o acerto.
    const r = await tx.adCampaign.updateMany({ where: { id, billing: { not: 'DIA' }, status: { in: ['APROVADA', 'PAUSADA'] } }, data: { status: 'TERMINADA', endsAt: new Date() } });
    if (!r.count) return null;
    const c = await tx.adCampaign.findUnique({ where: { id } });
    const devolver = r2(Math.max(0, c.paid - c.spent));
    await tx.adCampaign.update({ where: { id }, data: { paid: r2(c.paid - devolver) } });
    if (devolver > 0) {
      const ref = { amount: devolver, referenceType: 'AD', referenceId: id };
      await wallet.debit(tx, { ...ref, userId: admin.id, type: 'DEBITO_PROMOCAO', description: `Orçamento não gasto: ${c.title}` });
      await wallet.credit(tx, { ...ref, userId: c.ownerId, type: 'ESTORNO', description: `Orçamento não gasto: ${c.title}` });
    }
    return { devolver, c };
  });
  if (!feito) return null;
  Promise.resolve(notif.push(feito.c.ownerId, { type: 'INFO', title: 'Campanha terminada', message: feito.devolver > 0 ? `${feito.c.title}. Voltaram ${feito.devolver} MT à sua carteira.` : `${feito.c.title}. O orçamento foi gasto.`, link: '/ads', email: true })).catch(() => {});
  return feito.devolver;
}

async function encerrarVencidas(filtro = {}) {
  const lista = await prisma.adCampaign.findMany({ where: { ...filtro, billing: { not: 'DIA' }, status: 'APROVADA', endsAt: { lte: new Date() } }, select: { id: true }, take: 100 });
  for (const c of lista) await encerrar(c.id).catch((e) => logger.warn(`[Ads] acerto ${c.id}: ${e.message}`));
}

// O que o anunciante comprometeu este mês (calendário de Maputo).
async function gastoDoMes(db, ownerId) {
  const inicio = new Date(`${dia().slice(0, 7)}-01T00:00:00+02:00`);
  const a = await db.adCampaign.aggregate({ _sum: { paid: true }, where: { ownerId, createdAt: { gte: inicio }, status: { notIn: ['REJEITADA', 'CANCELADA'] } } });
  return r2(a._sum.paid || 0);
}

const ROBO = /bot|crawl|spider|slurp|curl|wget|python-requests|headless/i;
const invalido = (req, ownerId) => req.user?.id === ownerId || ROBO.test(req.headers?.['user-agent'] || '');
const chave = () => process.env.JWT_SECRET || process.env.JWT_ACCESS_SECRET || 'sokofy-ads';
const hmac = (id, ip, ts) => crypto.createHmac('sha256', chave()).update(`${id}|${ip}|${ts}`).digest('hex').slice(0, 32);
const assinar = (id, ip) => { const ts = Date.now(); return `${ts}.${hmac(id, ip, ts)}`; };
const confirmar = (token, id, ip) => {
  const [ts, mac] = String(token || '').split('.');
  if (!mac || !(Date.now() - Number(ts) < 36e5)) return false;
  const certo = hmac(id, ip, Number(ts));
  return mac.length === certo.length && crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(certo));
};

module.exports = { dia, custo, contarDia, comOrcamento, cobrar, encerrar, encerrarVencidas, gastoDoMes, invalido, assinar, confirmar };
