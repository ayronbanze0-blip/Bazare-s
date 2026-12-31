'use strict';
// Tipos de actividade de um Bazar (espelho de lib/estilos.js no frontend) e quem fala: a pessoa ou o espaço.
const ESTILOS = ['LOJA', 'BANCA', 'CASA', 'COMIDA', 'BELEZA', 'OFICINA', 'ATELIER', 'MACHAMBA', 'PROFISSIONAL', 'ENSINO', 'ASSOCIACAO', 'PESSOA'];
const VOZES = ['EU', 'MARCA'];
module.exports = { ESTILOS, VOZES };

// Publicações do perfil de um Bazar. Quando o dono fala em pessoa, as que assina com o seu nome
// ficam sem bazarId (ver identidadeService); contam também, desde que o Bazar existe.
async function doBazar(prisma, bazar) {
  if (bazar.voz !== 'EU') return { bazarId: bazar.id };
  const dono = await prisma.user.findUnique({ where: { id: bazar.sellerId }, select: { name: true } });
  if (!dono?.name) return { bazarId: bazar.id };
  return { OR: [{ bazarId: bazar.id }, { bazarId: null, sellerId: bazar.sellerId, publisherName: dono.name, createdAt: { gte: bazar.createdAt } }] };
}
module.exports.doBazar = doBazar;
