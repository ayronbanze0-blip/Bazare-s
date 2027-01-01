'use strict';
// Cálculos puros e o trabalho dos alertas (preço e pesquisa).
const HORA = 60 * 60 * 1000;

// Minutos (mediana) até o vendedor responder à primeira mensagem de cada vez que alguém lhe escreve.
function tempoResposta(mensagens, vendedorId) {
  const espera = new Map(), tempos = [];
  for (const m of [...mensagens].sort((a, b) => a.createdAt - b.createdAt)) {
    if (m.fromBot) continue;
    if (m.senderId !== vendedorId) { if (!espera.has(m.chatId)) espera.set(m.chatId, m.createdAt); } else if (espera.has(m.chatId)) {
      tempos.push((m.createdAt - espera.get(m.chatId)) / 60000); espera.delete(m.chatId);
    }
  }
  if (tempos.length < 3) return { minutos: null, amostra: tempos.length }; // pouco para ser justo
  tempos.sort((a, b) => a - b);
  const meio = Math.floor(tempos.length / 2);
  return { minutos: Math.max(1, Math.round(tempos.length % 2 ? tempos[meio] : (tempos[meio - 1] + tempos[meio]) / 2)), amostra: tempos.length };
}

// Cada alerta é independente: uma falha não impede os outros.
async function correrAlertas(prisma, notificar, agora = new Date()) {
  const alertas = await prisma.alerta.findMany({ orderBy: { verificadoEm: 'asc' }, take: 500 });
  let avisos = 0;
  for (const a of alertas) {
    try {
      const data = { verificadoEm: agora };
      if (a.tipo === 'PRECO') {
        const p = await prisma.product.findFirst({ where: { id: a.productId, active: true }, select: { id: true, name: true, price: true, slug: true } });
        if (p && p.price < a.preco) {
          await notificar(a.userId, { type: 'INFO', title: 'O preço desceu', message: `${p.name} custa agora ${p.price} MT (antes ${a.preco} MT).`, link: `/produto/${p.slug || p.id}`, productId: p.id });
          data.preco = p.price; avisos++;
        }
      } else {
        const p = await prisma.product.findFirst({ where: { active: true, sellerId: { not: a.userId }, createdAt: { gt: a.verificadoEm }, name: { contains: a.termo, mode: 'insensitive' } }, select: { id: true }, orderBy: { createdAt: 'desc' } });
        if (p) { await notificar(a.userId, { type: 'INFO', title: 'Há novidades na sua pesquisa', message: `Apareceram produtos novos para «${a.termo}».`, link: `/pesquisa?q=${encodeURIComponent(a.termo)}` }); avisos++; }
      }
      await prisma.alerta.update({ where: { id: a.id }, data });
    } catch { /* fica para a próxima volta */ }
  }
  return avisos;
}

function scheduleAlertas(prisma, notificar) {
  const t = setInterval(() => correrAlertas(prisma, notificar).catch(() => {}), HORA);
  t.unref?.();
  return t;
}

module.exports = { tempoResposta, correrAlertas, scheduleAlertas };
