'use strict';

// Chave de repetição das encomendas (POST /orders). Aceita o cabeçalho Idempotency-Key ou body.idempotencyKey.
// Sem chave (aplicações antigas) o comportamento fica como antes.
const crypto = require('crypto');
const { isValidIdempotencyKey } = require('./walletRules');

// A impressão digital cobre O QUE se compra; corrigir a morada numa repetição não cria outra encomenda.
const impressao = (items, mode) => crypto.createHash('sha256')
  .update(JSON.stringify([String(mode || 'ENTREGA').toUpperCase(), items.map((i) => `${i.productId}:${i.qty}`).sort()]))
  .digest('hex');

const ler = (req, items) => {
  const key = (req.headers && req.headers['idempotency-key']) || req.body.idempotencyKey;
  if (!key) return null;
  if (!isValidIdempotencyKey(key)) return { erro: 'idempotencyKey inválida.' };
  return { key, fingerprint: impressao(items, req.body.paymentMode) };
};

const procurar = (db, userId, key) => db.checkoutRequest.findUnique({ where: { userId_key: { userId, key } } });

// Só a falta da tabela (migração por aplicar) desliga a protecção; qualquer outro erro sobe.
const disponivel = async (db, userId, key) => {
  try { await procurar(db, userId, key); return true; } catch (e) {
    if (e.code === 'P2021') return false;
    throw e;
  }
};

const reservar = (tx, userId, { key, fingerprint }) => tx.checkoutRequest.create({ data: { userId, key, fingerprint, orderIds: [] } });
const concluir = (tx, userId, key, orderIds) => tx.checkoutRequest.update({ where: { userId_key: { userId, key } }, data: { orderIds } });

module.exports = { ler, procurar, disponivel, reservar, concluir, impressao };
