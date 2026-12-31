const fs = require('fs');
const path = require('path');
const Module = require('module');
const assert = require('assert');
const { test } = require('node:test');

// Sem dependências instaladas: só o logger é substituído.
const load = Module._load;
Module._load = function (request, ...rest) {
  if (/utils\/logger$/.test(request)) return { info() {}, warn() {}, error() {} };
  return load.call(this, request, ...rest);
};
const ledger = require('../../src/services/ledgerService');
const wallet = require('../../src/services/walletService');
const pro = require('../../src/services/proService');

const schema = fs.readFileSync(path.join(__dirname, '../../prisma/schema.prisma'), 'utf8');
const TIPOS = /enum WalletTxType \{([^}]*)\}/.exec(schema)[1].split('\n').map((l) => l.replace(/\/\/.*/, '').trim()).filter(Boolean);

test('reconciliação: todos os tipos de movimento do schema têm direcção', () => {
  assert.ok(TIPOS.length >= 19);
  for (const type of TIPOS.filter((t) => t !== 'AJUSTE_ADMIN')) assert.notStrictEqual(ledger.signedAmount({ type, amount: 10 }), null, type);
});

// BD em memória: só o que walletService e proService usam.
const fakeDb = ({ balance = 1000, held = 0 } = {}) => {
  const wallets = { u: { id: 'wu', userId: 'u', balance }, admin: { id: 'wa', userId: 'admin', balance: 0 } };
  const moves = [];
  const user = { proUntil: null };
  const byId = (id) => Object.values(wallets).find((w) => w.id === id);
  return {
    wallets, moves, user: { findUnique: async () => ({ ...user }), update: async ({ data }) => Object.assign(user, data) },
    $executeRaw: async () => 0,
    installment: { findMany: async () => (held ? [{ id: 'i1' }] : []) },
    wallet: {
      findUnique: async ({ where }) => { const w = where.userId ? wallets[where.userId] : byId(where.id); return w ? { ...w } : null; },
      update: async ({ where, data }) => { const w = byId(where.id); w.balance += data.balance.increment; return { ...w }; },
      updateMany: async ({ where, data }) => { const w = byId(where.id); if (w.balance < where.balance.gte) return { count: 0 }; w.balance -= data.balance.decrement; return { count: 1 }; }
    },
    walletTransaction: {
      aggregate: async () => ({ _sum: { amount: held } }),
      create: async ({ data }) => { moves.push({ ...data, createdAt: new Date() }); return data; },
      findFirst: async ({ where }) => moves.find((m) => m.walletId === where.walletId && m.type === where.type
        && (where.referenceId ? m.referenceId === where.referenceId : m.createdAt > where.createdAt.gt)) || null
    }
  };
};

for (const type of ['DEBITO_PROMOCAO', 'DEBITO_PRO', 'DEBITO_VERIFICACAO', 'DEBITO_COMISSAO']) {
  test(`saldo retido não paga ${type}`, async () => {
    const db = fakeDb({ balance: 500, held: 400 });
    await assert.rejects(wallet.debit(db, { userId: 'u', amount: 200, type, description: 'x' }), wallet.InsufficientFundsError);
    assert.strictEqual(db.wallets.u.balance, 500);
    await wallet.debit(db, { userId: 'u', amount: 100, type, description: 'x' });
    assert.strictEqual(db.wallets.u.balance, 400);
  });
}

const assinar = (db, pedidoId) => pro.subscribe(db, wallet, { userId: 'u', adminId: 'admin', pedidoId });

test('Pro: o mesmo pedidoId só cobra uma vez; um novo renova', async () => {
  const db = fakeDb();
  const a = await assinar(db, 'p1');
  const b = await assinar(db, 'p1');
  assert.strictEqual(b.duplicate, true);
  assert.strictEqual(+b.proUntil, +a.proUntil);
  assert.strictEqual(db.wallets.u.balance, 1000 - pro.PRICE);
  const c = await assinar(db, 'p2');
  assert.ok(c.proUntil > a.proUntil);
  assert.strictEqual(db.wallets.u.balance, 1000 - 2 * pro.PRICE);
});

test('Pro sem pedidoId: duplo toque não cobra duas vezes', async () => {
  const db = fakeDb();
  await assinar(db);
  assert.strictEqual((await assinar(db)).duplicate, true);
  assert.strictEqual(db.wallets.u.balance, 1000 - pro.PRICE);
});
