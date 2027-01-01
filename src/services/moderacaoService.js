'use strict';

// O que um administrador pode ver e retirar a partir de uma denúncia.
// Publicações e comentários são apagados (o registo de auditoria guarda o texto e o media);
// o resto só sai de circulação. Eventos ficam de fora: cancelar mexe em dinheiro (/events/:id/cancel).
const ALVOS = {
  ANNOUNCEMENT: { m: 'announcement', dono: 'sellerId', texto: 'text', apaga: true, imagens: true },
  REEL: { m: 'reel', dono: 'sellerId', texto: 'text', apaga: true, imagens: true },
  STORY: { m: 'story', dono: 'sellerId', texto: 'text', apaga: true },
  COMMENT: { m: 'comment', dono: 'userId', texto: 'text', apaga: true },
  GROUP_POST: { m: 'communityPost', dono: 'authorId', texto: 'text', apaga: true, imagens: true },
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
  const x = a && report.targetId && await db[a.m].findUnique({ where: { id: report.targetId }, ...(a.imagens ? { include: { images: true } } : {}) });
  if (!x) return null;
  // O que é preciso para repor, caso o recurso seja aceite.
  const anterior = a.apaga ? x : Object.fromEntries(Object.keys(a.retira).map((k) => [k, x[k]]));
  if (a.apaga) await db[a.m].delete({ where: { id: x.id } });
  else await db[a.m].update({ where: { id: x.id }, data: a.retira });
  return { donoId: x[a.dono], anterior, copia: { texto: x[a.texto] || null, media: x.videoUrl || x.imageUrl || null } };
}

const PRAZO = 30 * 864e5;
const erro = (m) => Object.assign(new Error(m), { user: true });

// Remove e guarda, na mesma transacção, o registo que permite recorrer.
async function removerComRegisto(prisma, report) {
  return prisma.$transaction(async (tx) => {
    const r = await remover(tx, report);
    if (r) {
      await tx.contentRemoval.create({ data: { userId: r.donoId, type: report.type, targetId: report.targetId, excerto: String(r.copia.texto || 'Sem texto').slice(0, 140), snapshot: JSON.parse(JSON.stringify(r.anterior)) } });
    }
    return r;
  });
}

async function recorrer(db, { id, userId, texto, agora = new Date() }) {
  const t = String(texto || '').trim();
  if (t.length < 10) throw erro('Explique porque discorda (pelo menos 10 letras).');
  const r = await db.contentRemoval.updateMany({ where: { id, userId, status: 'REMOVIDO', createdAt: { gt: new Date(agora.getTime() - PRAZO) } }, data: { status: 'RECURSO', appeal: t.slice(0, 1000) } });
  if (!r.count) throw erro('Já recorreu desta remoção ou o prazo de 30 dias passou.');
}

async function decidir(prisma, { id, repor }) {
  return prisma.$transaction(async (tx) => {
    const c = await tx.contentRemoval.updateMany({ where: { id, status: 'RECURSO' }, data: { status: repor ? 'REPOSTO' : 'MANTIDO', resolvedAt: new Date() } });
    if (!c.count) throw erro('Este recurso já foi decidido.');
    const reg = await tx.contentRemoval.findUnique({ where: { id } });
    const a = ALVOS[reg.type];
    if (repor && a.apaga) {
      const { images, ...dados } = reg.snapshot;
      // As imagens voltam sem a chave para o pai: a criação encadeada preenche-a.
      const filhas = (images || []).map((i) => Object.fromEntries(Object.entries(i).filter(([k, v]) => k === 'id' || v !== reg.targetId)));
      try {
        await tx[a.m].create({ data: { ...dados, ...(filhas.length ? { images: { create: filhas } } : {}) } });
      } catch (e) {
        if (e.code === 'P2003') throw erro('Não é possível repor: o local onde estava publicado já não existe.');
        throw e;
      }
    } else if (repor) {
      const r = await tx[a.m].updateMany({ where: { id: reg.targetId }, data: reg.snapshot });
      if (!r.count) throw erro('O conteúdo já não existe.');
    }
    // Depois da decisão a cópia deixa de ser precisa.
    await tx.contentRemoval.update({ where: { id }, data: { snapshot: {} } });
    return reg;
  });
}

module.exports = { ALVOS, comExcertos, remover, removerComRegisto, recorrer, decidir };
