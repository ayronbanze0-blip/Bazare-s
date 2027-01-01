'use strict';
// Identidades em que a conta pode publicar. O nome vem sempre do servidor, nunca do pedido.
const prisma = require('../config/database');
const { permissoesDe, pode } = require('../utils/permissoes');

// `permissao` filtra pelo que se vai fazer; sem ela devolve todas as identidades com alguma permissão.
async function identidades(userId, permissao) {
  const [user, bazar, membros] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { name: true } }),
    prisma.bazar.findUnique({ where: { sellerId: userId }, select: { name: true } }),
    prisma.businessMember.findMany({ where: { memberId: userId, accepted: true } }),
  ]);
  const papeis = new Map(membros.map((m) => [m.ownerId, m.role]));
  papeis.set(userId, 'PROPRIETARIO');
  const perfis = await prisma.businessProfile.findMany({ where: { ownerId: { in: [...papeis.keys()] } }, select: { ownerId: true, nome: true } });
  const proprias = (key, nome) => ({ key, nome, papel: 'PROPRIETARIO', pode: permissoesDe('PROPRIETARIO') });
  return [
    proprias('pessoa', user?.name),
    bazar && proprias('bazar', bazar.name),
    ...perfis.map((p) => ({ key: `empresa:${p.ownerId}`, nome: p.nome, papel: papeis.get(p.ownerId), pode: permissoesDe(papeis.get(p.ownerId)) })),
  ].filter((x) => x && x.nome && x.pode.length && (!permissao || pode(x.papel, permissao)));
}
module.exports = { identidades };

const recusado = () => Object.assign(new Error('Perfil de publicação não permitido.'), { user: true });

// Nome a gravar quando o pedido escolhe uma identidade; sem escolha devolve null.
async function assinatura(userId, key, permissao = 'publicar') {
  if (!key) return null;
  const quem = (await identidades(userId, permissao)).find((i) => i.key === String(key));
  if (!quem) throw recusado();
  return quem.nome;
}
module.exports.assinatura = assinatura;

// Assinatura da publicação. «bazar» (ou nada) mantém o comportamento de sempre.
async function nomePublicacao(req) {
  const semBazar = req.params.idOrSlug === '_autor';
  let key = String(req.body.publishAs || 'bazar');
  if (key === 'bazar' && !semBazar) return null;
  if (key === 'bazar') key = 'pessoa';
  const quem = (await identidades(req.user.id, 'publicar')).find((i) => i.key === key);
  if (!quem) throw recusado();
  return quem.nome;
}
module.exports.nomePublicacao = nomePublicacao;

// Id da empresa escolhida em «Publicar como» (o dono do perfil). Só usar depois de a assinatura ter sido aceite.
const empresaDe = (key) => (String(key || '').startsWith('empresa:') ? String(key).slice(8) : null);
module.exports.empresaDe = empresaDe;
