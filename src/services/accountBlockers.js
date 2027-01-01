'use strict';

// O que impede eliminar uma conta: dinheiro por resolver ou compromissos com outras pessoas.
// Usado pelo próprio utilizador e pelo admin, ANTES de deleteUserData.
const ABERTO = { notIn: ['ENTREGUE', 'CANCELADA'] };

async function impedimentos(db, userId) {
  const out = [];
  const juntar = (code, total, message, link) => { if (total) out.push({ code, total, message, link }); };
  const eu = [{ buyerId: userId }, { sellerId: userId }];
  const agora = new Date();

  const carteira = await db.wallet.findUnique({ where: { userId }, select: { balance: true } });
  juntar('SALDO', carteira && carteira.balance > 0 ? 1 : 0, `Tem ${Number(carteira?.balance || 0).toFixed(2)} MT na carteira. Levante o saldo primeiro.`, '/carteira');

  const [comunidades, levantamentos, depositos, pedidos, disputas, parcelas, servicos, anuncios, bilhetes, aulas] = await Promise.all([
    // Apagar o dono apagaria a comunidade inteira, com as publicações dos outros.
    db.community.count({ where: { ownerId: userId, members: { some: { userId: { not: userId } } } } }),
    db.withdrawalRequest.count({ where: { userId, status: 'PENDENTE' } }),
    db.depositRequest.count({ where: { userId, status: { in: ['PENDENTE', 'PROCESSANDO'] } } }),
    db.order.count({ where: { AND: [{ OR: eu }, { OR: [{ status: ABERTO }, { escrowState: { in: ['RETIDO', 'CONGELADO'] } }] }] } }),
    db.orderDispute.count({ where: { OR: eu, status: { in: ['OPEN', 'SELLER_RESPONDED'] } } }),
    db.installmentPlan.count({ where: { OR: eu, status: { in: ['ACTIVE', 'DEFAULTED'] } } }),
    db.serviceRequest.count({ where: { OR: [{ clientId: userId }, { providerId: userId }], status: 'CONFIRMADO' } }),
    db.adCampaign.count({ where: { ownerId: userId, status: 'PENDENTE' } }),
    // Eventos meus com bilhetes por cumprir ou com dinheiro por repassar.
    db.ticket.count({ where: { refunded: false, event: { organizerId: userId, status: 'APROVADO', OR: [{ startsAt: { gt: agora } }, { price: { gt: 0 } }] } } }),
    db.learnPurchase.count({ where: { price: { gt: 0 }, item: { sellerId: userId }, OR: [{ item: { startsAt: { gt: agora } } }, { releaseAt: { not: null }, releasedAt: null }] } }),
  ]);

  juntar('COMUNIDADES', comunidades, `${comunidades} comunidade(s) suas têm membros. Passe-as a outra pessoa ou apague-as.`, '/comunidades');
  juntar('LEVANTAMENTO', levantamentos, 'Há um levantamento por processar.', '/carteira');
  juntar('DEPOSITO', depositos, 'Há um depósito por confirmar.', '/carteira');
  juntar('ENCOMENDAS', pedidos, `${pedidos} encomenda(s) por concluir ou com dinheiro retido.`, '/encomendas');
  juntar('DISPUTAS', disputas, `${disputas} disputa(s) em aberto.`, '/encomendas');
  juntar('PARCELAS', parcelas, `${parcelas} plano(s) de parcelas por liquidar.`, '/carteira');
  juntar('SERVICOS', servicos, `${servicos} serviço(s) confirmado(s) por concluir ou cancelar.`, '/business?folha=pedidos');
  const [emCurso, retidos] = await Promise.all([
    db.adCampaign.count({ where: { ownerId: userId, billing: { not: 'DIA' }, status: { in: ['APROVADA', 'PAUSADA'] } } }),
    db.serviceRequest.count({ where: { OR: [{ clientId: userId }, { providerId: userId }], payStatus: { in: ['RETIDO', 'CONTESTADO'] } } }),
  ]);
  juntar('ANUNCIOS_EM_CURSO', emCurso, `${emCurso} campanha(s) por clique ou visualizações em curso. Encerre para receber o que sobrar.`, '/ads');
  juntar('SERVICOS_PAGOS', retidos, `${retidos} serviço(s) com dinheiro retido.`, '/business?folha=pedidos');
  juntar('ANUNCIOS', anuncios, `${anuncios} campanha(s) paga(s) à espera de análise. Cancele para receber o valor.`, '/ads');
  juntar('BILHETES', bilhetes, `${bilhetes} bilhete(s) dos seus eventos por cumprir ou repassar.`, '/eventos');
  juntar('DISPUTA_MODULO', await db.moduleDispute.count({ where: { userId, status: 'ABERTA' } }), 'Tem disputas de pagamentos por resolver.', '/carteira');
  juntar('LEARN', aulas, `${aulas} inscrição(ões) pagas em aulas suas por dar ou com dinheiro por repassar.`, '/aprender');
  return out;
}

module.exports = { impedimentos };
