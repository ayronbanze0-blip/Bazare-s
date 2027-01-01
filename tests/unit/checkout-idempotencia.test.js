// O mesmo envio nunca cria duas encomendas. BD simulada, com chave única e transacção em série.
const Module = require('module');
const path = require('path');
const assert = require('assert');
const { test, beforeEach } = require('node:test');

let rows, orders, semTabela, fila;
const erro = (code) => Object.assign(new Error(code), { code });
const chaveDe = (w) => `${w.userId_key.userId}|${w.userId_key.key}`;
const checkoutRequest = {
  findUnique: async ({ where }) => { if (semTabela) throw erro('P2021'); return rows.get(chaveDe(where)) || null; },
  create: async ({ data }) => { const k = `${data.userId}|${data.key}`; if (rows.has(k)) throw erro('P2002'); rows.set(k, { ...data }); },
  update: async ({ where, data }) => Object.assign(rows.get(chaveDe(where)), data)
};
const order = {
  create: async ({ data }) => { const o = { id: `o${orders.length + 1}`, buyerId: data.buyerId, sellerId: data.sellerId, total: data.total, items: [{ name: 'Camisola' }] }; orders.push(o); return o; },
  findMany: async ({ where }) => orders.filter((o) => where.id.in.includes(o.id) && o.buyerId === where.buyerId)
};
const tx = { checkoutRequest, order, orderStatusHistory: { create: async () => ({}) }, product: { updateMany: async () => ({ count: 1 }) } };
const prisma = {
  checkoutRequest, order, user: { findUnique: async () => ({ email: null }) },
  $transaction: (fn) => { const p = fila.then(() => fn(tx)); fila = p.catch(() => {}); return p; }
};
const checkout = {
  paymentMode: 'SEGURA', totals: { total: 100, payNow: 0 },
  groups: [{ sellerId: 's1', bazar: { id: 'b1' }, subtotal: 100, discount: 0, shippingFee: 0, feeRate: 2, feeAmount: 2, total: 100,
    delivery: null, coupon: null, installments: null,
    lines: [{ productId: 'p1', name: 'Camisola', qty: 1, unitPrice: 100, listPrice: 100, onSale: false, imageUrl: null }],
    _internal: { coupon: null, plan: null, products: [] } }]
};
const stubs = {
  '../utils/helpers': { paginate: () => ({}), paginateMeta: () => ({}), calcFee: () => 0, parseLatLng: () => null, sanitize: (v) => v },
  'express-validator': { validationResult: () => ({ isEmpty: () => true, array: () => [] }) },
  '../config/database': prisma,
  '../services/notificationService': { orderReceived() {}, shouldEmail: async () => false, push() {} },
  '../services/eventBus': {}, '../services/emailService': {}, '../services/premiumService': {}, '../services/auditService': {},
  '../services/blockService': { blockedAmong: async () => [] },
  '../services/checkoutService': { buildCheckout: async () => checkout, publicQuote: () => ({}) },
  '../services/couponService': {}, '../services/installmentService': {}, '../services/walletFlowService': {},
  '../services/escrowService': { publicOrder: (o) => o },
  '../utils/logger': { error() {}, warn() {}, info() {} }
};
const orig = Module._load;
Module._load = function (req, parent, ...r) {
  if (stubs[req] && parent && /orderController/.test(parent.filename)) return stubs[req];
  return orig.call(this, req, parent, ...r);
};
const ctrl = require(path.join(process.cwd(), 'src/controllers/orderController.js'));

const enviar = async (extra = {}, user = 'u1') => {
  const res = { status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await ctrl.placeOrder({ user: { id: user, name: 'Ana' }, headers: {},
    body: { items: [{ productId: 'p1', qty: 1 }], buyerPhone: '840000000', address: 'Rua X', paymentMode: 'SEGURA', ...extra } }, res);
  return res;
};
const K = 'chave-de-teste-0001';
beforeEach(() => { rows = new Map(); orders = []; semTabela = false; fila = Promise.resolve(); });

test('repetir o envio devolve a mesma encomenda', async () => {
  const a = await enviar({ idempotencyKey: K });
  const b = await enviar({ idempotencyKey: K });
  assert.strictEqual(a.code, 201);
  assert.strictEqual(b.code, 200);
  assert.strictEqual(orders.length, 1);
  assert.strictEqual(b.body.data.orders[0].id, a.body.data.orders[0].id);
});
test('dois envios em simultâneo criam uma só encomenda', async () => {
  const r = await Promise.all([enviar({ idempotencyKey: K }), enviar({ idempotencyKey: K })]);
  assert.strictEqual(orders.length, 1);
  assert.deepStrictEqual(r.map((x) => x.code).sort(), [200, 201]);
});
test('a mesma chave noutra compra é recusada', async () => {
  await enviar({ idempotencyKey: K });
  const b = await enviar({ idempotencyKey: K, items: [{ productId: 'p1', qty: 3 }] });
  assert.strictEqual(b.code, 409);
  assert.strictEqual(orders.length, 1);
});
test('a chave é de cada conta', async () => {
  await enviar({ idempotencyKey: K });
  await enviar({ idempotencyKey: K }, 'u2');
  assert.strictEqual(orders.length, 2);
});
test('sem chave, ou sem a migração, a compra continua a funcionar', async () => {
  assert.strictEqual((await enviar()).code, 201);
  semTabela = true;
  assert.strictEqual((await enviar({ idempotencyKey: K })).code, 201);
});
