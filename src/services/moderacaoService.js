'use strict';

// O que um administrador pode ver e retirar a partir de uma denúncia.
// Publicações e comentários são apagados (o registo de auditoria guarda o texto e o media);
// o resto só sai de circulação. Eventos ficam de fora: cancelar mexe em dinheiro (/events/:id/cancel).
const ALVOS = {
  ANNOUNCEMENT: { m: 'announcement', dono: 'sellerId', texto: 'text', apaga: true },
  REEL: { m: 'reel', dono: 'sellerId', texto: 'text', apaga: true },
  STORY: { m: 'story', dono: 'sellerId', texto: 'text', apaga: true },
  COMMENT: { m: 'comment', dono: 'userId', texto: 'text', apaga: true },
  GROUP_POST: { m: 'communityPost', dono: 'authorId', texto: 'text', apaga: true },
  PRODUCT: { m: 'product', dono: 'sellerId', texto: 'name', retira: { active: false } },
  SERVICE: { m: 'service', dono: 'sellerId', texto: 'name', retira: { active: false } },
  LEARN: { m: 'learnItem', dono: 'sellerId', texto: 'title', retira: { active: false } },
  JOB: { m: 'job', dono: 'employerId', texto: 'title', retira: { status: 'REMOVIDA' } },
};

const alvo = (db, r) => {
  const a = ALVOS[r.type];
  return a && r.targetId ? db[a.m].findUnique({ where: { id: r.targetId } }) : null;
};

// Excerto do que foi denunciado, para o admin decidir sabendo o que é.
async function comExcertos(db, reports) {
  return Promise.all(reports.map(async (r) => {
    const a = ALVOS[r.type];
    if (!a) return r;
    const x = await Promise.resolve(alvo(db, r)).catch(() => null);
    return { ...r, removivel: !!x, preview: x ? String(x[a.texto] || 'Sem texto').slice(0, 140) : 'Conteúdo já removido' };
  }));
}

async function remover(db, report) {
  const a = ALVOS[report.type];
  const x = a && await alvo(db, report);
  if (!x) return null;
  if (a.apaga) await db[a.m].delete({ where: { id: x.id } });
  else await db[a.m].update({ where: { id: x.id }, data: a.retira });
  return { donoId: x[a.dono], copia: { texto: x[a.texto] || null, media: x.videoUrl || x.imageUrl || null } };
}

module.exports = { ALVOS, comExcertos, remover };
