'use strict';

// ─────────────────────────────────────────────────────────────────
// Antes desta correcção existiam DOIS caminhos de eliminação de conta
// com conjuntos de limpeza diferentes: userController.deleteAccount
// (self-delete) era bastante completo, adminController.deleteUser
// (admin) só tratava Order/Review/Transaction/RevendedorInvite. Uma
// conta podia ser eliminável por um método mas não pelo outro,
// consoante que relações tivesse. Esta função é agora a ÚNICA fonte
// de verdade — ambos os controllers chamam-na dentro da sua própria
// transacção.
//
// A linha do utilizador NÃO é apagada: fica anónima e inactiva. Assim as
// encomendas, avaliações, mensagens e registos de dinheiro continuam a
// existir para a outra parte (que passa a ver «Conta eliminada»).
// Tudo o resto que é só desta conta é apagado.
// ─────────────────────────────────────────────────────────────────

const NOME = 'Conta eliminada';

// Tabelas ligadas à conta que guardam histórico partilhado ou de dinheiro.
const GUARDAR = new Set(['Chat', 'Message', 'Wallet', 'DepositRequest', 'WithdrawalRequest',
  'PremiumSubscription', 'MoneyRequest', 'CouponRedemption', 'Coupon', 'Bazar', 'Product']);

// Como a conta já não é apagada, o ON DELETE CASCADE deixa de disparar:
// lê da própria base quais as tabelas que dependiam dele e limpa-as.
async function limparDependentes(tx, userId) {
  const fks = await tx.$queryRaw`
    SELECT t.relname::text AS tabela, a.attname::text AS coluna
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
    WHERE c.contype = 'f' AND c.confdeltype = 'c' AND c.confrelid = '"User"'::regclass`;
  for (const { tabela, coluna } of fks) {
    if (GUARDAR.has(tabela)) continue;
    // Nomes vindos do catálogo da base, nunca de quem faz o pedido.
    await tx.$executeRawUnsafe(`DELETE FROM "${tabela}" WHERE "${coluna}" = $1`, userId);
  }
}

async function deleteUserData(tx, userId) {
  await tx.service.deleteMany({ where: { sellerId: userId } });
  // Módulos Soko: nada do que era desta conta pode continuar publicado.
  await tx.event.updateMany({ where: { organizerId: userId, status: { in: ['PENDENTE', 'APROVADO'] } }, data: { status: 'CANCELADO' } });
  await tx.learnItem.updateMany({ where: { sellerId: userId }, data: { active: false } });
  await tx.job.updateMany({ where: { employerId: userId }, data: { status: 'REMOVIDA' } });
  await tx.jobApplication.deleteMany({ where: { candidateId: userId } });
  await tx.adCampaign.updateMany({ where: { ownerId: userId, status: { in: ['APROVADA', 'PAUSADA'] } }, data: { status: 'TERMINADA', endsAt: new Date() } });
  await tx.talentProfile.deleteMany({ where: { userId } });
  await tx.verificationDocument.deleteMany({ where: { userId: userId } });
  await tx.businessMember.deleteMany({ where: { OR: [{ ownerId: userId }, { memberId: userId }] } });
  await tx.communityBan.deleteMany({ where: { userId } });
  await tx.businessProfile.deleteMany({ where: { ownerId: userId } });
  const bazar = await tx.bazar.findUnique({ where: { sellerId: userId } });

  await tx.notification.deleteMany({ where: { userId } });
  await tx.contentRemoval.deleteMany({ where: { userId } });
  // Dados pessoais dos módulos novos (exigem as migrações aplicadas).
  await tx.serviceRequest.deleteMany({ where: { OR: [{ clientId: userId }, { providerId: userId }], status: { not: 'CONCLUIDO' } } });
  await tx.customerNote.deleteMany({ where: { OR: [{ sellerId: userId }, { buyerId: userId }] } });
  await tx.loginAttempt.updateMany({ where: { userId }, data: { userId: null } });

  // Produtos que alguém comprou ou avaliou ficam escondidos; os outros saem.
  const meus = { sellerId: userId };
  const usados = { OR: [{ orderItems: { some: {} } }, { reviews: { some: {} } }] };
  const guardados = (await tx.product.findMany({ where: { ...meus, ...usados }, select: { id: true } })).map((p) => p.id);
  await tx.product.deleteMany({ where: { ...meus, id: { notIn: guardados } } });
  if (guardados.length) {
    await tx.product.updateMany({ where: { id: { in: guardados } }, data: { active: false } });
    await tx.favorite.deleteMany({ where: { productId: { in: guardados } } });
    await tx.cartItem.deleteMany({ where: { productId: { in: guardados } } });
  }
  if (bazar) {
    await tx.bazar.update({ where: { id: bazar.id }, data: {
      active: false, name: NOME, slug: `eliminado-${bazar.id}`, description: '',
      phone: null, location: null, latitude: null, longitude: null, bannerUrl: null, logoUrl: null,
      promoTitle: null, promoSubtitle: null,
    } });
  }
  await tx.coupon.updateMany({ where: meus, data: { active: false } });

  await limparDependentes(tx, userId);

  await tx.revendedorInvite.deleteMany({ where: { createdById: userId, used: false } });
  await tx.user.updateMany({ where: { revendedorId: userId }, data: { revendedorId: null } });

  await tx.user.update({ where: { id: userId }, data: {
    name: NOME, email: `eliminada-${userId}@eliminada.invalid`, username: null, passwordHash: null,
    phone: null, location: null, province: null, bio: null, avatarUrl: null, coverUrl: null,
    provider: null, providerId: null, active: false, verified: false, verifiedSeller: false,
    isPremium: false, premiumExpiresAt: null, proUntil: null, sokoVerifiedUntil: null,
    accountType: null, referralSource: null, revendedorId: null,
  } });
}

module.exports = { deleteUserData };
