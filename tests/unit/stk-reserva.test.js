// Dois pedidos em simultâneo só podem dar origem a um STK push. BD simulada: transacções em série,
// como o bloqueio do PostgreSQL faz para a mesma conta (o bloqueio real não é testado aqui).
const assert = require('assert');
const path = require('path');
const { test } = require('node:test');
const { reservar } = require(path.join(process.cwd(), 'src/services/stkReserva.js'));

const base = (rows) => {
  let fila = Promise.resolve();
  const tx = { $executeRaw: async () => 1 };
  const prisma = { $transaction: (fn) => { const p = fila.then(() => fn(tx)); fila = p.catch(() => {}); return p; } };
  const pedir = () => reservar(prisma, {
    bloqueio: 'premium:u1', prazo: 60000,
    procurar: async () => rows.find((r) => r.status === 'PROCESSANDO'),
    expirar: async (_, r) => { r.status = 'FALHADA'; },
    criar: async () => { const r = { id: rows.length + 1, status: 'PROCESSANDO', createdAt: new Date() }; rows.push(r); return r; }
  });
  return pedir;
};

test('dois pedidos em simultâneo criam um só pagamento', async () => {
  const rows = [], pedir = base(rows);
  const [a, b] = await Promise.all([pedir(), pedir()]);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(a.novo.id, 1);
  assert.strictEqual(b.emCurso.id, 1);
});
test('um pedido fora do prazo é dado como falhado e permite outro', async () => {
  const rows = [{ id: 1, status: 'PROCESSANDO', createdAt: new Date(Date.now() - 120000) }];
  const r = await base(rows)();
  assert.strictEqual(rows[0].status, 'FALHADA');
  assert.strictEqual(r.expirado.id, 1);
  assert.strictEqual(r.novo.id, 2);
});
