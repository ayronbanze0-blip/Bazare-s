'use strict';

// Os módulos Soko guardam o dono só pelo id: é aqui que se sabe se a conta está suspensa.
async function suspensos(db, ids) {
  const lista = [...new Set(ids.filter(Boolean))];
  if (!lista.length) return new Set();
  const l = await db.user.findMany({ where: { id: { in: lista }, active: false }, select: { id: true } });
  return new Set(l.map((u) => u.id));
}
async function semSuspensos(db, itens, campo) {
  const fora = await suspensos(db, itens.map((i) => i[campo]));
  return fora.size ? itens.filter((i) => !fora.has(i[campo])) : itens;
}
const estaSuspenso = async (db, id) => (await suspensos(db, [id])).has(id);

module.exports = { suspensos, semSuspensos, estaSuspenso };
