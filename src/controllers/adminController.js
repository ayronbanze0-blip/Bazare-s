'use strict';


const { ok, badRequest, notFound, conflict, serverError } = require('../utils/response');
const { paginate, paginateMeta, sanitize } = require('../utils/helpers');
const audit = require('../services/auditService');
const analyticsSvc = require('../services/analyticsService');
const { summarizeHealth } = require('../services/productHealth');
const notifSvc = require('../services/notificationService');
const emailSvc = require('../services/emailService');
const logger = require('../utils/logger');

const prisma = require('../config/database');
const { deleteUserData } = require('../services/accountDeletionService');
const moderacao = require('../services/moderacaoService');
const { impedimentos } = require('../services/accountBlockers');
const { forceDisconnectUser } = require('../sockets/chatSocket');

// Projecção segura de um utilizador para respostas do painel admin — nunca
// devolver a linha inteira do Prisma (inclui passwordHash, providerId, etc.).
const safeUser = (u) => ({
  id: u.id, name: u.name, email: u.email, role: u.role, active: u.active,
  verified: u.verified, verifiedSeller: u.verifiedSeller, isPremium: u.isPremium,
  phone: u.phone, location: u.location, avatarUrl: u.avatarUrl,
  rating: u.rating, ratingCount: u.ratingCount, createdAt: u.createdAt, lastLoginAt: u.lastLoginAt
});

// ─── Platform overview ────────────────────────────────────────────
const overview = async (req, res) => {
  try {
    const [
      sellersCount, buyersCount, revendedoresCount, bazarsCount, productsCount,
      ordersCount, totalSalesAgg, feesAgg, pendingReports, ordersByStatus
    ] = await Promise.all([
      prisma.user.count({ where: { role: 'SELLER' } }),
      prisma.user.count({ where: { role: 'BUYER' } }),
      prisma.user.count({ where: { role: 'REVENDEDOR' } }),
      prisma.bazar.count(),
      prisma.product.count(),
      prisma.order.count(),
      prisma.order.aggregate({ where: { status: 'ENTREGUE' }, _sum: { total: true } }),
      prisma.transaction.aggregate({ where: { fee: { gt: 0 } }, _sum: { fee: true } }),
      prisma.report.count({ where: { status: 'PENDENTE' } }),
      prisma.order.groupBy({ by: ['status'], _count: true })
    ]);

    return ok(res, {
      sellers: sellersCount,
      buyers: buyersCount,
      revendedores: revendedoresCount,
      revendedoresMax: 20,
      bazars: bazarsCount,
      products: productsCount,
      orders: ordersCount,
      totalSalesVolume: totalSalesAgg._sum.total || 0,
      totalFeesGenerated: feesAgg._sum.fee || 0,
      pendingReports,
      ordersByStatus
    });
  } catch (err) {
    logger.error(`[Admin.overview] ${err.message}`);
    return serverError(res);
  }
};

// ─── List users with filters ─────────────────────────────────────
const listUsers = async (req, res) => {
  try {
    const { role, q, active, pendingVerification, page = 1, limit = 30 } = req.query;
    const { take, skip } = paginate(page, limit);

    const where = {
      ...(role && { role: role.toUpperCase() }),
      ...(active !== undefined && { active: active === 'true' }),
      ...(pendingVerification === 'true' && { verifiedSeller: false, verificationRequestedAt: { not: null } }),
      ...(q && {
        OR: [
          { name: { contains: q, mode: 'insensitive' } },
          { email: { contains: q, mode: 'insensitive' } }
        ]
      })
    };

    // Na fila de verificação, contas Premium aparecem sempre primeiro
    // (prioridade), e dentro de cada grupo o pedido mais antigo primeiro.
    const orderBy = pendingVerification === 'true'
      ? [{ isPremium: 'desc' }, { verificationRequestedAt: 'asc' }]
      : { createdAt: 'desc' };

    const [users, total] = await Promise.all([
      prisma.user.findMany({
        where, take, skip, orderBy,
        select: {
          id: true, name: true, email: true, role: true, active: true, verified: true,
          verifiedSeller: true, isPremium: true, verificationRequestedAt: true,
          rating: true, ratingCount: true, cancelCount: true,
          createdAt: true, lastLoginAt: true,
          bazar: { select: { id: true, name: true, totalSales: true, pendingFees: true } },
          revendedor: { select: { id: true, name: true } },
          _count: { select: { orders: true, sellerOrders: true } }
        }
      }),
      prisma.user.count({ where })
    ]);

    return ok(res, { users, meta: paginateMeta(total, page, limit) });
  } catch (err) {
    logger.error(`[Admin.listUsers] ${err.message}`);
    return serverError(res);
  }
};

// ─── Toggle user active/suspended ─────────────────────────────────
const toggleUser = async (req, res) => {
  try {
    const { reason } = req.body;
    const user = await prisma.user.findUnique({ where: { id: req.params.id } });
    if (!user) return notFound(res);
    if (user.role === 'ADMIN') return badRequest(res, 'Não é possível suspender um administrador.');

    const updated = await prisma.user.update({
      where: { id: user.id },
      data: { active: !user.active }
    });

    // If suspending seller, deactivate bazar too
    if (!updated.active) {
      await prisma.bazar.updateMany({ where: { sellerId: user.id }, data: { active: false } });
      // Revoke sessions
      await prisma.refreshToken.updateMany({ where: { userId: user.id }, data: { revoked: true } });
      // Corta qualquer sessão de socket já aberta — sem isto, a conta
      // suspensa continuava a enviar/receber chat em tempo real até o
      // access token expirar (~15 min), mesmo sem conseguir usar a API REST.
      const io = req.app.get('io');
      if (io) forceDisconnectUser(io, user.id);
      notifSvc.accountSuspended(user.id, reason);
      emailSvc.sendAccountSuspendedEmail(user.email, user.name, reason).catch(() => {});
    } else {
      await prisma.bazar.updateMany({ where: { sellerId: user.id }, data: { active: true } });
      notifSvc.push(user.id, { type: 'SUCCESS', title: 'Conta reactivada', message: 'A sua conta foi reactivada pelo administrador.' });
    }

    audit.record(req, updated.active ? 'ADMIN_USER_REACTIVATE' : 'ADMIN_USER_SUSPEND', {
      entity: 'User', entityId: user.id,
      oldValue: { active: user.active },
      newValue: { active: updated.active, ...(reason && { reason: String(reason).slice(0, 300) }) }
    });
    logger.info(`[Admin] User ${updated.active ? 'reactivated' : 'suspended'}: ${user.id} by ${req.user.id}`);
    return ok(res, { user: safeUser(updated) }, `Utilizador ${updated.active ? 'reactivado' : 'suspenso'}.`);
  } catch (err) {
    logger.error(`[Admin.toggleUser] ${err.message}`);
    return serverError(res);
  }
};

// ─── Verify seller badge ──────────────────────────────────────────
const verifySeller = async (req, res) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.params.id } });
    if (!user) return notFound(res);
    if (user.role === 'ADMIN') return badRequest(res, 'Contas de administrador não precisam de verificação.');

    const updated = await prisma.user.update({
      where: { id: user.id },
      data: { verifiedSeller: !user.verifiedSeller }
    });

    if (updated.verifiedSeller) notifSvc.accountVerified(user.id);

    audit.record(req, updated.verifiedSeller ? 'ADMIN_SELLER_VERIFY' : 'ADMIN_SELLER_UNVERIFY', {
      entity: 'User', entityId: user.id,
      oldValue: { verifiedSeller: user.verifiedSeller },
      newValue: { verifiedSeller: updated.verifiedSeller }
    });
    return ok(res, { user: safeUser(updated) }, `Vendedor ${updated.verifiedSeller ? 'verificado' : 'desverificado'}.`);
  } catch (err) {
    logger.error(`[Admin.verifySeller] ${err.message}`);
    return serverError(res);
  }
};

// ─── Send message to user ──────────────────────────────────────────
const messageUser = async (req, res) => {
  try {
    const message = sanitize(req.body.message);
    if (!message) return badRequest(res, 'Mensagem obrigatória.');
    if (message.length > 1000) return badRequest(res, 'Mensagem demasiado longa (máx. 1000 caracteres).');
    const user = await prisma.user.findUnique({ where: { id: req.params.id } });
    if (!user) return notFound(res);

    notifSvc.push(user.id, { type: 'INFO', title: 'Mensagem do Administrador', message });
    audit.record(req, 'ADMIN_MESSAGE_USER', { entity: 'User', entityId: user.id, newValue: { length: message.length } });
    return ok(res, {}, 'Mensagem enviada.');
  } catch (err) {
    logger.error(`[Admin.messageUser] ${err.message}`);
    return serverError(res);
  }
};

// ─── Broadcast to role ──────────────────────────────────────────────
const VALID_BROADCAST_ROLES = ['all', 'BUYER', 'SELLER', 'REVENDEDOR', 'ADMIN'];
const VALID_NOTIFICATION_TYPES = ['INFO', 'SUCCESS', 'WARNING', 'ERROR', 'ORDER', 'CHAT', 'REVIEW', 'SYSTEM', 'SOCIAL'];

const broadcast = async (req, res) => {
  try {
    const { role, type = 'INFO' } = req.body;
    // Anúncios são "marketing" (o utilizador pode desligá-los); avisos críticos podem ir como
    // category:'system' (não desligáveis). Qualquer outro valor cai em marketing.
    const category = req.body.category === 'system' ? 'system' : 'marketing';
    const message = sanitize(req.body.message);
    if (!message) return badRequest(res, 'Mensagem obrigatória.');
    if (message.length > 1000) return badRequest(res, 'Mensagem demasiado longa (máx. 1000 caracteres).');

    // Validação contra os enums reais — antes um `role`/`type` inválido
    // (ex: erro de digitação no painel admin) chegava directo ao Prisma
    // e rebentava com 500, em vez de um erro claro de pedido inválido.
    const normalizedRole = role ? role.toUpperCase() : 'all';
    if (!VALID_BROADCAST_ROLES.map(r => r.toUpperCase()).includes(normalizedRole)) {
      return badRequest(res, `Role inválido. Use um de: ${VALID_BROADCAST_ROLES.join(', ')}.`);
    }
    if (!VALID_NOTIFICATION_TYPES.includes(type)) {
      return badRequest(res, `Tipo de notificação inválido. Use um de: ${VALID_NOTIFICATION_TYPES.join(', ')}.`);
    }

    const where = normalizedRole !== 'ALL' ? { role: normalizedRole, active: true } : { active: true };
    const users = await prisma.user.findMany({ where, select: { id: true } });

    await notifSvc.warmPrefs(users.map(u => u.id));
    await Promise.all(users.map(u => notifSvc.push(u.id, { type, category, title: 'Aviso da plataforma', message })));

    audit.record(req, 'ADMIN_BROADCAST', { entity: 'Notification', newValue: { role: normalizedRole, type, category, recipientCount: users.length } });
    logger.info(`[Admin] Broadcast sent to ${users.length} users by ${req.user.id}`);
    return ok(res, { recipientCount: users.length }, `Aviso enviado a ${users.length} utilizadores.`);
  } catch (err) {
    logger.error(`[Admin.broadcast] ${err.message}`);
    return serverError(res);
  }
};

// ─── Analytics da plataforma ─────────────────────────────────────
// GET /api/admin/analytics?period=today|7d|30d|90d|all  (cache 60 s — agregações, não listas)
const analytics = async (req, res) => {
  try {
    const range = analyticsSvc.periodRange(req.query.period);
    return ok(res, await analyticsSvc.adminAnalytics(prisma, range));
  } catch (err) {
    logger.error(`[Admin.analytics] ${err.message}`);
    return serverError(res, 'Não foi possível carregar as estatísticas.');
  }
};

// ─── Produtos que precisam de atenção ────────────────────────────
// GET /api/admin/products/health?page=1&limit=20&includeInactive=true
// Filtra na BD os produtos com problema evidente (sem stock, preço inválido, sem imagens, sem
// categoria/descrição) e detalha os problemas de cada um. Paginado (máx. 100 por página).
const productsHealth = async (req, res) => {
  try {
    const { page = 1, limit = 20, includeInactive } = req.query;
    const { take, skip } = paginate(page, limit);
    const problem = [
      { stock: { lte: 0 } }, { price: { lte: 0 } }, { images: { none: {} } },
      { category: '' }, { description: '' }
    ];
    const where = includeInactive === 'true' ? { OR: [...problem, { active: false }] } : { active: true, OR: problem };

    const [products, total] = await Promise.all([
      prisma.product.findMany({
        where, orderBy: { updatedAt: 'desc' }, take, skip,
        select: {
          id: true, name: true, sellerId: true, description: true, price: true, category: true, stock: true, active: true,
          _count: { select: { images: true } }
        }
      }),
      prisma.product.count({ where })
    ]);
    const summary = summarizeHealth(products);
    // sellerId por produto (para o admin contactar o vendedor)
    const sellerById = new Map(products.map((p) => [p.id, p.sellerId]));
    const items = summary.items.map((i) => ({ ...i, sellerId: sellerById.get(i.id) }));
    return ok(res, { items, meta: paginateMeta(total, page, limit) });
  } catch (err) {
    logger.error(`[Admin.productsHealth] ${err.message}`);
    return serverError(res);
  }
};

// ─── List/manage products ────────────────────────────────────────
const listProducts = async (req, res) => {
  try {
    const { page = 1, limit = 30, active } = req.query;
    const { take, skip } = paginate(page, limit);
    const where = active !== undefined ? { active: active === 'true' } : {};
    const [products, total] = await Promise.all([
      prisma.product.findMany({
        where, take, skip, orderBy: { createdAt: 'desc' },
        include: { images: { take: 1 }, bazar: { select: { name: true } } }
      }),
      prisma.product.count({ where })
    ]);
    return ok(res, { products, meta: paginateMeta(total, page, limit) });
  } catch (err) {
    logger.error(`[Admin.listProducts] ${err.message}`);
    return serverError(res);
  }
};

const toggleProduct = async (req, res) => {
  try {
    const product = await prisma.product.findUnique({ where: { id: req.params.id } });
    if (!product) return notFound(res);
    const updated = await prisma.product.update({ where: { id: product.id }, data: { active: !product.active } });
    notifSvc.push(product.sellerId, {
      type: 'WARNING', title: `Produto ${updated.active ? 'restaurado' : 'removido'}`,
      message: `O produto "${product.name}" foi ${updated.active ? 'restaurado' : 'removido'} pelo administrador.`
    });
    audit.record(req, 'ADMIN_PRODUCT_TOGGLE', {
      entity: 'Product', entityId: product.id,
      oldValue: { active: product.active }, newValue: { active: updated.active }
    });
    return ok(res, { active: updated.active });
  } catch (err) {
    logger.error(`[Admin.toggleProduct] ${err.message}`);
    return serverError(res);
  }
};

// ─── List all orders ──────────────────────────────────────────────
const listOrders = async (req, res) => {
  try {
    const { status, page = 1, limit = 50 } = req.query;
    const { take, skip } = paginate(page, limit);
    const where = status ? { status } : {};
    const [orders, total] = await Promise.all([
      prisma.order.findMany({
        where, take, skip, orderBy: { createdAt: 'desc' },
        include: {
          items: { take: 1 },
          buyer: { select: { name: true } },
          seller: { select: { name: true } }
        }
      }),
      prisma.order.count({ where })
    ]);
    return ok(res, { orders, meta: paginateMeta(total, page, limit) });
  } catch (err) {
    logger.error(`[Admin.listOrders] ${err.message}`);
    return serverError(res);
  }
};

// ─── Reports management ──────────────────────────────────────────
const listReports = async (req, res) => {
  try {
    const { status, page = 1, limit = 30 } = req.query;
    const { take, skip } = paginate(page, limit);
    const where = status ? { status } : {};
    const [reports, total] = await Promise.all([
      prisma.report.findMany({
        where, take, skip, orderBy: { createdAt: 'desc' },
        include: {
          reporter: { select: { name: true, email: true } },
          targetUser: { select: { name: true, email: true } },
          targetProduct: { select: { name: true } }
        }
      }),
      prisma.report.count({ where })
    ]);
    return ok(res, { reports: await moderacao.comExcertos(prisma, reports), meta: paginateMeta(total, page, limit) });
  } catch (err) {
    logger.error(`[Admin.listReports] ${err.message}`);
    return serverError(res);
  }
};

const resolveReport = async (req, res) => {
  try {
    const { status } = req.body;
    const resolution = req.body.resolution ? sanitize(req.body.resolution).slice(0, 1000) : req.body.resolution;
    if (!['RESOLVIDA', 'ARQUIVADA', 'EM_ANALISE'].includes(status)) return badRequest(res, 'Estado inválido.');

    let removido = null;
    if (req.body.remover === true) {
      const antes = await prisma.report.findUnique({ where: { id: req.params.id } });
      if (!antes) return notFound(res, 'Denúncia não encontrada.');
      removido = await moderacao.removerComRegisto(prisma, antes);
      if (!removido) return badRequest(res, 'Este conteúdo já não existe ou não pode ser removido aqui.');
      audit.record(req, 'ADMIN_CONTENT_REMOVE', { entity: antes.type, entityId: antes.targetId, oldValue: removido.copia });
      notifSvc.push(removido.donoId, { type: 'WARNING', title: 'Conteúdo removido', message: 'Um conteúdo seu foi removido por violar as regras. Pode recorrer durante 30 dias.', link: '/recursos' });
    }

    const report = await prisma.report.update({
      where: { id: req.params.id },
      data: { status, resolution, resolvedAt: new Date(), resolvedBy: req.user.id }
    });
    // Quem denunciou fica a saber que houve resposta.
    if (status !== 'EM_ANALISE') notifSvc.push(report.reporterId, { type: 'INFO', title: 'A sua denúncia foi analisada', message: removido ? 'O conteúdo foi removido. Obrigado.' : status === 'ARQUIVADA' ? 'Não encontrámos uma violação das regras.' : 'Tomámos as medidas adequadas. Obrigado.' });

    audit.record(req, 'ADMIN_REPORT_RESOLVE', { entity: 'Report', entityId: report.id, newValue: { status } });
    return ok(res, { report }, `Denúncia ${status.toLowerCase().replace('_', ' ')}.`);
  } catch (err) {
    if (err.code === 'P2025') return notFound(res, 'Denúncia não encontrada.');
    logger.error(`[Admin.resolveReport] ${err.message}`);
    return serverError(res);
  }
};

// ─── Reports analytics ────────────────────────────────────────────
const reports = async (req, res) => {
  try {
    const topSellers = await prisma.bazar.findMany({
      orderBy: { totalSales: 'desc' }, take: 10,
      include: { seller: { select: { name: true } } }
    });

    const topProducts = await prisma.product.findMany({
      orderBy: { sales: 'desc' }, take: 10,
      select: { id: true, name: true, sales: true, price: true }
    });

    const byCategory = await prisma.product.groupBy({
      by: ['category'],
      _count: true,
      _sum: { sales: true },
      orderBy: { _sum: { sales: 'desc' } }
    });

    return ok(res, { topSellers, topProducts, byCategory });
  } catch (err) {
    logger.error(`[Admin.reports] ${err.message}`);
    return serverError(res);
  }
};

// ─── Audit logs ────────────────────────────────────────────────────
const auditLogs = async (req, res) => {
  try {
    const { page = 1, limit = 50 } = req.query;
    const { take, skip } = paginate(page, limit);
    const [logs, total] = await Promise.all([
      prisma.auditLog.findMany({ orderBy: { createdAt: 'desc' }, take, skip }),
      prisma.auditLog.count()
    ]);
    return ok(res, { logs, meta: paginateMeta(total, page, limit) });
  } catch (err) {
    logger.error(`[Admin.auditLogs] ${err.message}`);
    return serverError(res);
  }
};


// ─── Admin: Adjust bazar feeRate ────────────────────────────────
const setBazarFeeRate = async (req, res) => {
  try {
    const { feeRate } = req.body;
    const rate = parseFloat(feeRate);
    if (isNaN(rate) || rate < 0 || rate > 20) return badRequest(res, 'Taxa inválida (0–20%).');
    const bazar = await prisma.bazar.findUnique({ where: { id: req.params.bazarId } });
    if (!bazar) return notFound(res, 'Bazar não encontrado.');
    const updated = await prisma.bazar.update({ where: { id: bazar.id }, data: { feeRate: rate } });
    notifSvc.push(bazar.sellerId, {
      type: 'INFO',
      title: 'Taxa de contribuição actualizada',
      message: `A sua taxa de contribuição foi ajustada para ${rate}% pelo administrador.`,
      link: '/finance'
    });
    audit.record(req, 'ADMIN_FEE_RATE_CHANGE', {
      entity: 'Bazar', entityId: bazar.id,
      oldValue: { feeRate: bazar.feeRate }, newValue: { feeRate: rate }
    });
    logger.info(`[Admin] feeRate for bazar ${bazar.id} set to ${rate}% by ${req.user.id}`);
    return ok(res, { bazar: updated }, 'Taxa actualizada.');
  } catch (err) {
    logger.error(`[Admin.setBazarFeeRate] ${err.message}`);
    return serverError(res);
  }
};

// ─── Admin: Toggle featured product ─────────────────────────────
const toggleFeatured = async (req, res) => {
  try {
    const product = await prisma.product.findUnique({ where: { id: req.params.id } });
    if (!product) return notFound(res, 'Produto não encontrado.');
    const updated = await prisma.product.update({
      where: { id: product.id },
      data: { featured: !product.featured }
    });
    notifSvc.push(product.sellerId, {
      type: updated.featured ? 'SUCCESS' : 'INFO',
      title: updated.featured ? '⭐ Produto em destaque!' : 'Produto removido do destaque',
      message: `"${product.name}" foi ${updated.featured ? 'adicionado ao' : 'removido do'} destaque da plataforma.`
    });
    audit.record(req, 'ADMIN_PRODUCT_FEATURE', {
      entity: 'Product', entityId: product.id,
      oldValue: { featured: product.featured }, newValue: { featured: updated.featured }
    });
    return ok(res, { featured: updated.featured }, `Produto ${updated.featured ? 'destacado' : 'removido do destaque'}.`);
  } catch (err) {
    logger.error(`[Admin.toggleFeatured] ${err.message}`);
    return serverError(res);
  }
};

// ─── Delete user permanently ──────────────────────────────────────
// Reutiliza exactamente a mesma lógica de limpeza do self-delete
// (accountDeletionService.deleteUserData) — antes, este endpoint de
// admin só tratava Order/Review/Transaction/RevendedorInvite, um
// subconjunto muito menor do que o self-delete, o que fazia algumas
// contas serem elimináveis por um caminho mas não pelo outro.
const deleteUser = async (req, res) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.params.id } });
    if (!user) return notFound(res);
    if (user.role === 'ADMIN') return badRequest(res, 'Não é possível eliminar um administrador.');

    const falta = await impedimentos(prisma, user.id);
    if (falta.length) return conflict(res, `Não é possível eliminar ainda. ${falta.map((x) => x.message).join(' ')}`);

    await prisma.$transaction((tx) => deleteUserData(tx, user.id));

    // O registo de auditoria fica (não depende do utilizador apagado).
    audit.record(req, 'ADMIN_USER_DELETE', {
      entity: 'User', entityId: user.id,
      oldValue: { role: user.role, email: user.email }
    });
    logger.info(`[Admin] User deleted: ${user.id} by ${req.user.id}`);
    return ok(res, {}, 'Conta eliminada definitivamente.');
  } catch (err) {
    if (err.code === 'P2003') {
      logger.error(`[Admin.deleteUser] FK constraint: ${err.message}`);
      return conflict(res, 'Não foi possível eliminar: existem dados associados que ainda não podem ser removidos.');
    }
    logger.error(`[Admin.deleteUser] ${err.message}`);
    return serverError(res);
  }
};

module.exports = {
  overview, listUsers, toggleUser, verifySeller, messageUser, broadcast, deleteUser,
  listProducts, toggleProduct, toggleFeatured, listOrders, listReports, resolveReport, reports, auditLogs,
  setBazarFeeRate, analytics, productsHealth
};

