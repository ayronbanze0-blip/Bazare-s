'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const ler = (f) => fs.readFileSync(path.join(__dirname, '../..', f), 'utf8');

test('um serviço não usa a tabela de produtos', () => {
  assert.doesNotMatch(ler('src/routes/serviceRoutes.js'), /prisma\.product/);
  assert.doesNotMatch(ler('src/routes/serviceRequestRoutes.js'), /prisma\.product/);
});
test('não se cria, edita nem reactiva serviço como produto', () => {
  assert.strictEqual((ler('src/controllers/productController.js').match(/Um serviço não é um produto/g) || []).length, 4);
});
test('a migração mantém o id e retira o produto antigo da loja', () => {
  const sql = ler('prisma/migrations/20261231060000_services/migration.sql');
  assert.match(sql, /SELECT p\."id"/);
  assert.match(sql, /UPDATE "Product" SET "active" = false/);
  assert.doesNotMatch(sql, /DELETE FROM "Product"/);
});
