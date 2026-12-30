'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const ler = (f) => fs.readFileSync(path.join(__dirname, '../../src/routes', f), 'utf8');

test('reembolso individual: bloqueia o evento antes do bilhete e exige bilhete não usado', () => {
  const s = ler('eventRoutes.js').split("'/:id/tickets/:ticketId/refund'")[1].split('// Cancelar')[0];
  assert.ok(s.indexOf('tx.event.updateMany') < s.indexOf('tx.ticket.updateMany'));
  assert.match(s, /refunded: false, usedAt: null/);
});
test('participantes: o código do bilhete nunca é devolvido', () => {
  const s = ler('eventRoutes.js').split("'/:id/participants'")[1].split("'/:id/tickets")[0];
  assert.doesNotMatch(s, /code:/);
});
test('candidaturas retiradas não chegam ao empregador', () => {
  assert.match(ler('jobRoutes.js'), /applications: \{ where: \{ status: \{ not: 'RETIRADA' \} \} \}/);
});
