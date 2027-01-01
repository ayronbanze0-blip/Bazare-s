'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { tempoResposta, correrAlertas } = require('../../src/services/extrasService');
const m = (chatId, senderId, min) => ({ chatId, senderId, createdAt: new Date(min * 60000) });

test('tempo de resposta usa a mediana e exige 3 respostas', () => {
  const l = [m('a', 'x', 0), m('a', 'x', 1), m('a', 'v', 10), m('b', 'x', 0), m('b', 'v', 20), m('c', 'x', 0), m('c', 'v', 600)];
  assert.deepStrictEqual(tempoResposta(l, 'v'), { minutos: 20, amostra: 3 });
  assert.strictEqual(tempoResposta(l.slice(0, 3), 'v').minutos, null);
});

test('alerta de preço avisa só quando desce e uma falha não pára os outros', async () => {
  const avisos = [], updates = [];
  const prisma = {
    alerta: { findMany: async () => [{ id: '1', userId: 'u', tipo: 'PRECO', productId: 'mau', preco: 100 }, { id: '2', userId: 'u', tipo: 'PRECO', productId: 'p', preco: 100 }, { id: '3', userId: 'u', tipo: 'PRECO', productId: 'q', preco: 50 }], update: async (x) => updates.push(x) },
    product: { findFirst: async ({ where }) => { if (where.id === 'mau') throw new Error('x'); return { id: where.id, name: 'P', price: where.id === 'p' ? 80 : 50 }; } }
  };
  assert.strictEqual(await correrAlertas(prisma, async (...a) => avisos.push(a)), 1);
  assert.strictEqual(avisos.length, 1);
  assert.strictEqual(updates.find((u) => u.where.id === '2').data.preco, 80);
});
