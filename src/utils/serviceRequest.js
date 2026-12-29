// Quem pode fazer o quê, e a partir de que estado.
const REGRAS = {
  confirmar: { quem: 'providerId', de: ['PENDENTE'], para: 'CONFIRMADO', tipo: 'RESERVA' },
  propor: { quem: 'providerId', de: ['PENDENTE'], para: 'PROPOSTA', tipo: 'ORCAMENTO' },
  aceitar: { quem: 'clientId', de: ['PROPOSTA'], para: 'CONFIRMADO' },
  recusar: { quem: 'providerId', de: ['PENDENTE'], para: 'RECUSADO' },
  cancelar: { quem: 'clientId', de: ['PENDENTE', 'PROPOSTA', 'CONFIRMADO'], para: 'CANCELADO' },
  concluir: { quem: 'providerId', de: ['CONFIRMADO'], para: 'CONCLUIDO' },
};

function transicao(pedido, userId, accao) {
  const r = Object.prototype.hasOwnProperty.call(REGRAS, accao) ? REGRAS[accao] : null;
  if (!r || pedido[r.quem] !== userId || !r.de.includes(pedido.status)) return null;
  if (r.tipo && r.tipo !== pedido.kind) return null;
  return r.para;
}

module.exports = { transicao };
