'use strict';

// Um só pedido STK (M-Pesa/e-Mola) em curso por conta. Consultar e registar acontecem na mesma transacção,
// com bloqueio: dois pedidos em simultâneo não enviam duas cobranças para o telemóvel.
const reservar = (prisma, { bloqueio, procurar, expirar, criar, prazo }) => prisma.$transaction(async (tx) => {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${bloqueio}))`;
  const emCurso = await procurar(tx);
  if (emCurso) {
    if (Date.now() - new Date(emCurso.createdAt).getTime() < prazo) return { emCurso };
    await expirar(tx, emCurso);
  }
  return { novo: await criar(tx), expirado: emCurso || null };
});

module.exports = { reservar };
