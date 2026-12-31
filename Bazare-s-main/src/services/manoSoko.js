'use strict';
// Mano Soko: responde com dados reais (vagas, produtos, eventos); a IA fica só para o resto.
const prisma = require('../config/database');
const notif = require('./notificationService');
const ai = require('./aiService');
const logger = require('../utils/logger');

const norm = (v) => String(v || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const CIDADES = ['maputo', 'matola', 'xai-xai', 'inhambane', 'beira', 'chimoio', 'tete', 'quelimane', 'nampula', 'pemba', 'lichinga'];
const VAZIAS = new Set('a o os as um uma de da do em no na para por com que me mim eu quero preciso procuro procurar encontrar encontra ha tem vaga vagas emprego empregos trabalho trabalhos biscate avisa avisar avise alerta alertas notifica notificar quando houver novas nova comprar onde compro evento eventos mano soko ola favor ajuda'.split(' '));

function ler(texto) {
  const t = norm(texto);
  const zone = CIDADES.find((c) => t.includes(c)) || null;
  const termos = t.split(/[^a-z0-9-]+/).filter((p) => p.length > 2 && !VAZIAS.has(p) && p !== zone).slice(0, 4);
  return { t, zone, termos };
}
const combina = (texto, termos) => !termos.length || termos.some((x) => norm(texto).includes(x));
const activas = () => prisma.job.findMany({ where: { status: 'ACTIVA', expiresAt: { gt: new Date() } }, orderBy: { createdAt: 'desc' }, take: 200 });

async function responder(userId, texto) {
  const { t, zone, termos } = ler(texto);
  if (/(o que (podes|sabes) fazer|^\s*(ajuda|menu)\s*[?!.]*$)/.test(t)) return 'Posso:\n• procurar vagas, produtos e eventos\n• avisar-te de vagas novas\n• mostrar "as minhas candidaturas"\n• mostrar "as minhas encomendas"\n• dizer "que alertas tenho"\n• ajudar-te a encontrar clientes';
  if (/que alertas|meus alertas/.test(t)) {
    const a = await prisma.alertaVaga.findUnique({ where: { userId } });
    return a ? `Alerta activo: ${a.termo || 'qualquer área'}, ${a.zone || 'todo o país'}. Para parar, escreve "parar alertas".` : 'Não tens alertas. Escreve "avisa-me de vagas" com a área e a cidade.';
  }
  if (/candidatura/.test(t)) {
    const c = await prisma.jobApplication.findMany({ where: { candidateId: userId }, orderBy: { createdAt: 'desc' }, take: 5, include: { job: { select: { title: true } } } });
    return c.length ? `As tuas candidaturas:\n${c.map((x) => `• ${x.job.title}: ${x.status.toLowerCase().replace('_', '-')}`).join('\n')}` : 'Ainda não te candidataste a nenhuma vaga.';
  }
  if (/minhas? encomendas?|onde esta (a minha|o meu) (encomenda|pedido)/.test(t)) {
    const o = await prisma.order.findMany({ where: { buyerId: userId }, orderBy: { createdAt: 'desc' }, take: 3 });
    return o.length ? `As tuas últimas encomendas:\n${o.map((x) => `• ${x.status.toLowerCase().replaceAll('_', ' ')}: /encomendas/${x.id}`).join('\n')}` : 'Ainda não tens encomendas.';
  }
  if (/(pagamento|carteira|encomenda|entrega|reembolso|senha|conta)/.test(t)) return null;
  const emprego = /\b(vagas?|empregos?|trabalhos?|biscates?)\b/.test(t);
  if (/(para de avisar|parar (os )?(avisos|alertas)|cancela\w* (o )?alerta|nao me avis)/.test(t)) {
    await prisma.alertaVaga.deleteMany({ where: { userId } });
    return 'Feito, já não envio avisos de vagas.';
  }
  if (emprego && /(avis|alerta|notific)/.test(t)) {
    const data = { termo: termos.join(' ') || null, zone };
    await prisma.alertaVaga.upsert({ where: { userId }, update: data, create: { userId, ...data } });
    return `Combinado. Aviso-te quando sair uma vaga${data.termo ? ` de ${data.termo}` : ''}${zone ? ` em ${zone}` : ''}. Para parar, escreve "parar alertas".`;
  }
  if (emprego) {
    const lista = (await activas()).filter((j) => (!zone || norm(j.zone).includes(zone)) && combina(`${j.title} ${j.description} ${j.company}`, termos)).slice(0, 5);
    if (!lista.length) return 'Ainda não há vagas assim. Escreve "avisa-me de vagas" com a área e a cidade, e eu notifico-te.';
    return `Encontrei estas vagas:\n${lista.map((j) => `• ${j.title}, ${j.company} (${j.zone}): /vagas?abrir=${j.id}`).join('\n')}`;
  }
  if (/(publico|clientes|vender mais|divulgar|anunciar)/.test(t)) return 'Para chegar a mais pessoas: cria um anúncio em /ads ou destaca um produto em /meus-produtos?promover=1. Os preços estão em /ecossistema/precos.';
  if (/\beventos?\b/.test(t)) {
    const ev = await prisma.event.findMany({ where: { status: 'APROVADO', startsAt: { gt: new Date() } }, orderBy: { startsAt: 'asc' }, take: 5 });
    return ev.length ? `Próximos eventos:\n${ev.map((e) => `• ${e.title} (${e.place}): /eventos?abrir=${e.id}`).join('\n')}` : 'De momento não há eventos marcados.';
  }
  if (/(procuro|quero comprar|onde (compro|encontro)|preciso de)/.test(t) && termos.length) {
    const p = await prisma.product.findMany({ where: { active: true, moderationStatus: 'APPROVED', OR: termos.map((x) => ({ name: { contains: x, mode: 'insensitive' } })) }, take: 5, select: { id: true, name: true, price: true } });
    return p.length ? `Olha o que encontrei:\n${p.map((x) => `• ${x.name}, ${x.price} MT: /produto/${x.id}`).join('\n')}` : 'Não encontrei nada com esse nome. Tenta uma palavra mais simples.';
  }
  return null;
}

async function reply(userId, texto, historico) {
  try {
    const r = await responder(userId, texto);
    if (r) return { ok: true, text: r };
  } catch (e) { logger.error(`[ManoSoko] ${e.message}`); }
  return ai.bazarBotReply(texto, historico);
}

async function avisarVaga(job) {
  const alertas = await prisma.alertaVaga.findMany({ where: { userId: { not: job.employerId } } });
  const texto = `${job.title} ${job.description} ${job.company}`;
  for (const a of alertas) {
    if (a.zone && !norm(job.zone).includes(a.zone)) continue;
    if (!combina(texto, a.termo ? a.termo.split(' ') : [])) continue;
    await notif.push(a.userId, { type: 'INFO', title: 'Mano Soko: nova vaga', message: `${job.title}, ${job.company} (${job.zone})`, link: `/vagas?abrir=${job.id}` });
  }
}

module.exports = { reply, avisarVaga };
