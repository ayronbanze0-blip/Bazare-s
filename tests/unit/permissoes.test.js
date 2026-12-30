const assert = require('assert');
const Module = require('module');
const { test } = require('node:test');

const membros = [];
const fake = {
  user: { findUnique: async () => ({ name: 'Ana' }) },
  bazar: { findUnique: async () => null },
  businessMember: { findMany: async ({ where }) => membros.filter((m) => m.memberId === where.memberId && m.accepted === where.accepted) },
  businessProfile: { findMany: async ({ where }) => where.ownerId.in.filter((id) => id !== 'u').map((id) => ({ ownerId: id, nome: `Empresa ${id}` })) }
};
const load = Module._load;
Module._load = function (request, ...rest) {
  if (/config\/database$/.test(request)) return fake;
  return load.call(this, request, ...rest);
};
const { pode, permissoesDe } = require('../../src/utils/permissoes');
const { identidades, nomePublicacao, assinatura } = require('../../src/services/identidadeService');

test('só o proprietário gere a equipa', () => {
  assert.ok(pode('PROPRIETARIO', 'gerirEquipa'));
  for (const p of ['ADMIN', 'EDITOR', 'PUBLICIDADE', 'RECRUTADOR', 'GESTOR', 'VENDEDOR']) assert.ok(!pode(p, 'gerirEquipa'), p);
  assert.deepStrictEqual(permissoesDe('constructor'), []);
});

test('cada papel só recebe as identidades que a acção permite; convite por aceitar não conta', async () => {
  membros.push(...['EDITOR', 'PUBLICIDADE', 'RECRUTADOR', 'VENDEDOR'].map((role) => ({ ownerId: role, memberId: 'u', role, accepted: true })),
    { ownerId: 'PENDENTE', memberId: 'u', role: 'ADMIN', accepted: false });
  const chaves = async (p) => (await identidades('u', p)).map((i) => i.key);
  assert.deepStrictEqual(await chaves('publicar'), ['pessoa', 'empresa:EDITOR']);
  assert.deepStrictEqual(await chaves('publicidade'), ['pessoa', 'empresa:PUBLICIDADE']);
  assert.deepStrictEqual(await chaves('recrutar'), ['pessoa', 'empresa:RECRUTADOR']);
  assert.ok(!(await chaves()).includes('empresa:VENDEDOR'));
  const req = (publishAs) => ({ params: {}, body: { publishAs }, user: { id: 'u' } });
  assert.strictEqual(await nomePublicacao(req('empresa:EDITOR')), 'Empresa EDITOR');
  await assert.rejects(nomePublicacao(req('empresa:PUBLICIDADE')));
});

test('assinatura: sem escolha é null; escolha permitida devolve o nome; a não permitida é recusada', async () => {
  assert.strictEqual(await assinatura('u', undefined), null);
  assert.strictEqual(await assinatura('u', 'pessoa'), 'Ana');
  assert.strictEqual(await assinatura('u', 'empresa:RECRUTADOR', 'recrutar'), 'Empresa RECRUTADOR');
  await assert.rejects(assinatura('u', 'empresa:RECRUTADOR', 'publicar'), { user: true });
  await assert.rejects(assinatura('u', 'empresa:OUTRA'), { user: true });
});
