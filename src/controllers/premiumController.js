'use strict';

const { ok, badRequest, forbidden, notFound, serverError } = require('../utils/response');
const { paginate, paginateMeta } = require('../utils/helpers');
const eventBus = require('../services/eventBus');
const notifSvc = require('../services/notificationService');
const logger = require('../utils/logger');
const audit = require('../services/auditService');
const premiumService = require('../services/premiumService');
const precos = require('../services/precoService');
const stk = require('../services/stkReserva');
const zumboPay = require('../services/zumboPayService');

const prisma = require('../config/database');

class CodeAlreadyRedeemedError extends Error {
  constructor() {
    super('Este código já foi utilizado — provavelmente por um pedido duplicado (ex.: dois toques em "Resgatar"). Nada foi cobrado duas vezes.');
    this.name = 'CodeAlreadyRedeemedError';
  }
}

// Mesmo raciocínio do STK_INFLIGHT_EXPIRY_MS em walletController: depois
// deste tempo sem confirmação, uma subscrição "PROCESSANDO" é tratada
// como abandonada e deixa de bloquear novas tentativas.
const STK_INFLIGHT_EXPIRY_MS = (parseInt(process.env.STK_INFLIGHT_EXPIRY_MIN) || 6) * 60 * 1000;

// ─── ME: Estado actual da minha conta Premium ──────────────────────
const myStatus = async (req, res) => {
  try {
    let user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!user) return notFound(res);

    user = await premiumService.downgradeIfExpired(prisma, user);
    const mensal = await precos.valor('premium', prisma);

    return ok(res, {
      isPremium: premiumService.isActive(user),
      premiumSince: user.premiumSince,
      premiumExpiresAt: user.premiumExpiresAt,
      price: mensal,
      annualPrice: mensal * 10,
      feeRate: premiumService.PREMIUM_FEE_RATE
    });
  } catch (err) {
    logger.error(`[Premium.myStatus] ${err.message}`);
    return serverError(res);
  }
};

// ─── ME: Iniciar/renovar assinatura via STK push (M-Pesa/e-Mola) ──
const subscribe = async (req, res) => {
  try {
    const { msisdn } = req.body;
    if (!msisdn) return badRequest(res, 'Indique o número de telefone para o STK push.');

    if (!zumboPay.isConfigured()) {
      return badRequest(res, 'Pagamento automático via M-Pesa/e-Mola ainda não está disponível. Tente novamente mais tarde ou contacte o suporte.');
    }

    const anual = req.body.plan === 'anual';
    const mensal = await precos.valor('premium', prisma);
    const amount = anual ? mensal * 10 : mensal;
    if (precos.mudou(req.body.preco, amount)) return res.status(409).json({ success: false, message: 'O preço mudou. Actualize a página e confirme de novo.' });
    const sourceId = `premium-${req.user.id}-${Date.now()}`;

    // Um só STK push em curso: sem isto o webhook podia confirmar dois e cobrar o período duas vezes.
    const { emCurso, novo: pending, expirado } = await stk.reservar(prisma, {
      bloqueio: `premium:${req.user.id}`,
      prazo: STK_INFLIGHT_EXPIRY_MS,
      procurar: (tx) => tx.premiumSubscription.findFirst({ where: { userId: req.user.id, status: 'PROCESSANDO' } }),
      expirar: (tx, row) => tx.premiumSubscription.update({ where: { id: row.id }, data: { status: 'FALHADA', failReason: 'Expirado — sem confirmação do operador dentro do tempo limite.' } }),
      criar: (tx) => tx.premiumSubscription.create({ data: { userId: req.user.id, amount, status: 'PROCESSANDO', msisdn, periodDays: anual ? 365 : premiumService.PREMIUM_PERIOD_DAYS } })
    });
    if (emCurso) {
      return badRequest(res, 'Já existe um pagamento Premium em processamento. Aguarde a confirmação ou cancele-o para tentar de novo.', { pendingSubscriptionId: emCurso.id });
    }
    if (expirado) logger.warn(`[Premium.subscribe] STK push ${expirado.id} expirado automaticamente.`);

    try {
      const chargeResult = await zumboPay.initiateCharge({
        amount, msisdn, customerName: req.user.name, sourceId
      });

      await prisma.premiumSubscription.update({
        where: { id: pending.id },
        data: {
          gatewayReference: chargeResult.reference,
          gatewayChannel: chargeResult.channel,
          status: chargeResult.status === 'declined' ? 'FALHADA' : 'PROCESSANDO',
          failReason: chargeResult.failReason || null
        }
      });

      if (chargeResult.status === 'declined') {
        return badRequest(res, chargeResult.failReason || 'Pagamento recusado pelo operador.');
      }

      return ok(res, { reference: chargeResult.reference, id: pending.id, amount },
        'Pedido de pagamento enviado para o seu telemóvel. Introduza o seu PIN para confirmar e activar a Conta Premium.');
    } catch (gatewayErr) {
      await prisma.premiumSubscription.update({
        where: { id: pending.id },
        data: { status: 'FALHADA', failReason: gatewayErr.message }
      });
      return badRequest(res, gatewayErr.message || 'Não foi possível processar o pagamento. Tente novamente.');
    }
  } catch (err) {
    logger.error(`[Premium.subscribe] ${err.message}`);
    // Nunca devolver err.message ao cliente (pode conter detalhes internos).
    return serverError(res, 'Erro ao iniciar a subscrição Premium.');
  }
};

// ─── ME: Resgatar código Premium gerado pelo admin ──────────────────
const redeemCode = async (req, res) => {
  try {
    if (req.body.code !== undefined && typeof req.body.code !== 'string') return badRequest(res, 'Código inválido.');
    const raw = (req.body.code || '').trim().toUpperCase();
    if (!raw) return badRequest(res, 'Indique o código Premium.');
    if (raw.length > 64) return badRequest(res, 'Código inválido.');

    const record = await prisma.premiumCode.findUnique({ where: { code: raw } });
    if (!record) return notFound(res, 'Código inválido. Verifique se copiou correctamente.');

    if (record.status === 'USADO') return badRequest(res, 'Este código já foi utilizado.');
    if (record.status === 'REVOGADO') return badRequest(res, 'Este código foi revogado e já não pode ser usado.');
    if (record.status === 'EXPIRADO' || (record.expiresAt && new Date(record.expiresAt) < new Date())) {
      if (record.status !== 'EXPIRADO') {
        await prisma.premiumCode.update({ where: { id: record.id }, data: { status: 'EXPIRADO' } });
      }
      return badRequest(res, 'Este código expirou.');
    }

    const periodEnd = await prisma.$transaction(async (tx) => {
      // Marca o código como USADO de forma atómica e condicional — só
      // avança se ele ainda estiver no estado em que a verificação acima
      // o viu. Sem isto, dois pedidos concorrentes com o mesmo código
      // (ex.: duplo toque em "Resgatar") passavam ambos na verificação
      // (feita fora da transacção, antes desta), e ambos activavam
      // Premium antes de qualquer um marcar o código como usado — o
      // mesmo código de uso único a ser gasto duas vezes. Mesmo padrão
      // de correcção já usado no decremento de stock em orderController.
      const claim = await tx.premiumCode.updateMany({
        where: { id: record.id, status: 'ACTIVO' },
        data: { status: 'USADO', usedById: req.user.id, usedAt: new Date() }
      });
      if (claim.count === 0) {
        throw new CodeAlreadyRedeemedError();
      }
      return premiumService.activateOrExtend(tx, req.user.id, record.months * 30);
    });

    eventBus.emit(eventBus.EVENTS.PREMIUM_ACTIVATED, { userId: req.user.id, expiresAt: periodEnd });
    logger.info(`[Premium.redeemCode] Código ${record.code} resgatado por ${req.user.email} (+${record.months} mês(es)).`);
    return ok(res, { premiumExpiresAt: periodEnd, months: record.months }, 'Código resgatado! A sua Conta Premium está activa.');
  } catch (err) {
    if (err instanceof CodeAlreadyRedeemedError) return badRequest(res, err.message);
    logger.error(`[Premium.redeemCode] ${err.message}`);
    return serverError(res);
  }
};

// ─── ME: Consultar estado de uma tentativa de pagamento ────────────
const subscriptionStatus = async (req, res) => {
  try {
    const sub = await prisma.premiumSubscription.findUnique({ where: { id: req.params.id } });
    if (!sub) return notFound(res);
    if (sub.userId !== req.user.id && req.user.role !== 'ADMIN') return forbidden(res);
    return ok(res, { subscription: sub });
  } catch (err) {
    logger.error(`[Premium.subscriptionStatus] ${err.message}`);
    return serverError(res);
  }
};

// ─── ME: Cancelar um STK push preso em "PROCESSANDO" ───────────────
const cancelSubscription = async (req, res) => {
  try {
    const sub = await prisma.premiumSubscription.findUnique({ where: { id: req.params.id } });
    if (!sub) return notFound(res);
    if (sub.userId !== req.user.id && req.user.role !== 'ADMIN') return forbidden(res);
    if (sub.status !== 'PROCESSANDO') return badRequest(res, 'Este pagamento já não está em processamento.');

    // Estado próprio (CANCELADA), distinto de FALHADA (falha do gateway):
    // se o webhook confirmar o pagamento DEPOIS do utilizador o cancelar
    // manualmente aqui, não deve ser reprocessado — ver zumboPayWebhook,
    // que só aceita 'payment.succeeded' quando o estado ainda é
    // 'PROCESSANDO'.
    const updated = await prisma.premiumSubscription.update({
      where: { id: sub.id },
      data: { status: 'CANCELADA', failReason: 'Cancelado manualmente pelo utilizador.' }
    });
    return ok(res, { subscription: updated }, 'Pagamento cancelado. Já pode tentar novamente.');
  } catch (err) {
    logger.error(`[Premium.cancelSubscription] ${err.message}`);
    return serverError(res);
  }
};

// ─── ME: Analytics avançado (exclusivo Premium) ────────────────────
// Vendas por dia (últimos 30 dias), top produtos e distribuição por
// categoria — além dos números básicos já disponíveis em /finance
// para todos os vendedores.
const analytics = async (req, res) => {
  try {
    const bazar = await prisma.bazar.findUnique({ where: { sellerId: req.user.id } });
    if (!bazar) return notFound(res, 'Bazar não encontrado.');

    let user = await prisma.user.findUnique({ where: { id: req.user.id } });
    user = await premiumService.downgradeIfExpired(prisma, user);
    if (!premiumService.isActive(user)) {
      return forbidden(res, 'O analytics avançado é exclusivo da Conta Premium.');
    }

    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    const [orders, topProducts] = await Promise.all([
      prisma.order.findMany({
        where: { sellerId: req.user.id, createdAt: { gte: since }, status: { not: 'CANCELADA' } },
        select: { total: true, subtotal: true, createdAt: true, status: true }
      }),
      prisma.product.findMany({
        where: { sellerId: req.user.id, active: true },
        orderBy: { sales: 'desc' },
        take: 10,
        select: { id: true, name: true, sales: true, views: true, price: true, category: true }
      })
    ]);

    // Receita só conta encomendas efectivamente ENTREGUES — antes incluía
    // PENDENTE/ACEITE/EM_PREPARACAO/EM_ENTREGA (tudo menos CANCELADA), o
    // que mostrava ao vendedor dinheiro que ainda nem chegou a ser
    // recebido como se já fosse receita confirmada.
    const deliveredOrders = orders.filter(o => o.status === 'ENTREGUE');

    // Agrupa vendas (ENTREGUES) por dia (YYYY-MM-DD) para o gráfico
    const byDay = {};
    for (const o of deliveredOrders) {
      const day = o.createdAt.toISOString().slice(0, 10);
      byDay[day] = (byDay[day] || 0) + o.total;
    }
    const salesByDay = Object.entries(byDay)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, total]) => ({ date, total }));

    // Distribuição por categoria (a partir do top de produtos por vendas)
    const byCategory = {};
    for (const p of topProducts) {
      byCategory[p.category] = (byCategory[p.category] || 0) + p.sales;
    }

    return ok(res, {
      salesByDay,
      topProducts,
      categoryBreakdown: Object.entries(byCategory).map(([category, sales]) => ({ category, sales })),
      totalOrders30d: orders.length,
      totalRevenue30d: deliveredOrders.reduce((sum, o) => sum + o.total, 0),
      whatsappClicks: bazar.whatsappClicks
    });
  } catch (err) {
    logger.error(`[Premium.analytics] ${err.message}`);
    return serverError(res);
  }
};

// ─── ME: Melhorador de fotografias ──────────────────────────────
const enhancePhoto = async (req, res) => {
  try {
    const { imageUrl, imageId } = req.body;
    if (!imageUrl || typeof imageUrl !== 'string' || imageUrl.length > 500) return badRequest(res, 'Indique o URL da imagem a melhorar.');

    let user = await prisma.user.findUnique({ where: { id: req.user.id } });
    user = await premiumService.downgradeIfExpired(prisma, user);
    if (!premiumService.isActive(user)) {
      return forbidden(res, 'O melhorador de fotografias é exclusivo da Conta Premium.');
    }

    const enhancedUrl = premiumService.buildEnhancedPhotoUrl(imageUrl);
    if (!enhancedUrl) return badRequest(res, 'Esta imagem não pode ser melhorada (não pertence à Bazares).');

    // Se veio o id da imagem do produto, gravamos já o URL melhorado —
    // sem isto, a melhoria só existia na sessão de edição actual e
    // desaparecia ao recarregar a página (o URL guardado continuava a
    // apontar para o original).
    if (imageId) {
      const image = await prisma.productImage.findUnique({
        where: { id: imageId },
        include: { product: { select: { sellerId: true } } }
      });
      if (image && image.product.sellerId === req.user.id) {
        await prisma.productImage.update({ where: { id: imageId }, data: { url: enhancedUrl } });
      }
    }

    return ok(res, { enhancedUrl });
  } catch (err) {
    logger.error(`[Premium.enhancePhoto] ${err.message}`);
    return serverError(res);
  }
};

// ─── ME: Assistente de preços ───────────────────────────────────
// Sugestão baseada nos preços reais de produtos activos e semelhantes
// já publicados na Bazares — sem depender da API de IA (que já teve
// problemas de quota), por isso é rápido e sempre disponível.
const priceSuggestion = async (req, res) => {
  try {
    const { category, name } = req.query;
    if (!category) return badRequest(res, 'Indique a categoria do produto.');

    let user = await prisma.user.findUnique({ where: { id: req.user.id } });
    user = await premiumService.downgradeIfExpired(prisma, user);
    if (!premiumService.isActive(user)) {
      return forbidden(res, 'O assistente de preços é exclusivo da Conta Premium.');
    }

    const where = { category, active: true, stock: { gt: 0 } };
    const sameCategory = await prisma.product.findMany({
      where, select: { price: true, name: true }, take: 500
    });

    if (sameCategory.length < 3) {
      return ok(res, {
        sampleSize: sameCategory.length,
        message: 'Ainda não há produtos suficientes nesta categoria para uma sugestão fiável.'
      });
    }

    // Se o nome do produto partilhar palavras com outros já publicados,
    // restringe a amostra a esses — mais preciso que a categoria inteira.
    let sample = sameCategory;
    if (name && name.trim().length > 2) {
      const words = name.toLowerCase().split(/\s+/).filter(w => w.length > 2);
      const narrowed = sameCategory.filter(p =>
        words.some(w => p.name.toLowerCase().includes(w))
      );
      if (narrowed.length >= 3) sample = narrowed;
    }

    const prices = sample.map(p => p.price).sort((a, b) => a - b);
    const sum = prices.reduce((s, p) => s + p, 0);
    const avg = sum / prices.length;
    const median = prices[Math.floor(prices.length / 2)];
    const min = prices[0];
    const max = prices[prices.length - 1];
    // Sugestão: ligeiramente abaixo da mediana, para ficar competitivo
    // sem se afastar demasiado do valor de mercado.
    const suggested = Math.round(median * 0.95 / 5) * 5;

    return ok(res, {
      sampleSize: sample.length,
      min: Math.round(min), max: Math.round(max),
      average: Math.round(avg), median: Math.round(median),
      suggested
    });
  } catch (err) {
    logger.error(`[Premium.priceSuggestion] ${err.message}`);
    return serverError(res);
  }
};

// ─── ME: Respostas rápidas personalizadas (chat) ───────────────
const listQuickReplies = async (req, res) => {
  try {
    const replies = await prisma.quickReply.findMany({
      where: { sellerId: req.user.id },
      orderBy: { order: 'asc' }
    });
    return ok(res, { replies });
  } catch (err) {
    logger.error(`[Premium.listQuickReplies] ${err.message}`);
    return serverError(res);
  }
};

const createQuickReply = async (req, res) => {
  try {
    const { label, text } = req.body;
    if (!label?.trim() || !text?.trim()) return badRequest(res, 'Indique um título e o texto da resposta.');

    let user = await prisma.user.findUnique({ where: { id: req.user.id } });
    user = await premiumService.downgradeIfExpired(prisma, user);
    if (!premiumService.isActive(user)) {
      return forbidden(res, 'Respostas rápidas personalizadas são exclusivas da Conta Premium.');
    }

    const count = await prisma.quickReply.count({ where: { sellerId: req.user.id } });
    if (count >= 12) return badRequest(res, 'Limite de 12 respostas rápidas atingido.');

    const reply = await prisma.quickReply.create({
      data: { sellerId: req.user.id, label: label.trim().slice(0, 40), text: text.trim().slice(0, 500), order: count }
    });
    return ok(res, { reply }, 'Resposta rápida criada.');
  } catch (err) {
    logger.error(`[Premium.createQuickReply] ${err.message}`);
    return serverError(res);
  }
};

const deleteQuickReply = async (req, res) => {
  try {
    const reply = await prisma.quickReply.findUnique({ where: { id: req.params.id } });
    if (!reply) return notFound(res);
    if (reply.sellerId !== req.user.id) return forbidden(res);
    await prisma.quickReply.delete({ where: { id: reply.id } });
    return ok(res, {}, 'Resposta rápida removida.');
  } catch (err) {
    logger.error(`[Premium.deleteQuickReply] ${err.message}`);
    return serverError(res);
  }
};

// ═══════════════════════════════════════════════════════════════════
// ADMIN
// ═══════════════════════════════════════════════════════════════════

const adminList = async (req, res) => {
  try {
    const { status, page = 1, limit = 50 } = req.query;
    const { take, skip } = paginate(page, limit);
    const where = status ? { status } : {};
    const [subscriptions, total] = await Promise.all([
      prisma.premiumSubscription.findMany({
        where, take, skip, orderBy: { createdAt: 'desc' },
        include: { user: { select: { name: true, email: true } } }
      }),
      prisma.premiumSubscription.count({ where })
    ]);
    return ok(res, { subscriptions, meta: paginateMeta(total, page, limit) });
  } catch (err) {
    logger.error(`[Premium.adminList] ${err.message}`);
    return serverError(res);
  }
};

// Concede/revoga Premium manualmente (suporte, testes, cortesias) sem
// passar pelo STK push.
const adminGrant = async (req, res) => {
  try {
    const target = await prisma.user.findUnique({ where: { id: req.params.userId } });
    if (!target) return notFound(res, 'Utilizador não encontrado.');

    const result = await prisma.$transaction(async (tx) => {
      const periodEnd = await premiumService.activateOrExtend(tx, target.id);
      return periodEnd;
    });

    eventBus.emit(eventBus.EVENTS.PREMIUM_ACTIVATED, { userId: target.id, expiresAt: result });
    notifSvc.push(target.id, {
      type: 'SUCCESS', title: 'Conta Premium activada! ⭐',
      message: 'A sua Conta Premium foi activada pela equipa Bazares.',
      link: '/premium'
    });

    audit.record(req, 'ADMIN_PREMIUM_GRANT', {
      entity: 'User', entityId: target.id,
      oldValue: { isPremium: target.isPremium },
      newValue: { isPremium: true, premiumExpiresAt: result }
    });
    logger.info(`[Admin] Premium concedido a ${target.id} até ${result.toISOString()} por ${req.user.id}`);
    return ok(res, { premiumExpiresAt: result }, 'Conta Premium activada.');
  } catch (err) {
    logger.error(`[Premium.adminGrant] ${err.message}`);
    return serverError(res);
  }
};

const adminRevoke = async (req, res) => {
  try {
    const target = await prisma.user.findUnique({ where: { id: req.params.userId } });
    if (!target) return notFound(res, 'Utilizador não encontrado.');

    await prisma.user.update({ where: { id: target.id }, data: { isPremium: false } });
    audit.record(req, 'ADMIN_PREMIUM_REVOKE', {
      entity: 'User', entityId: target.id,
      oldValue: { isPremium: target.isPremium }, newValue: { isPremium: false }
    });
    logger.info(`[Admin] Premium revogado de ${target.id} por ${req.user.id}`);
    return ok(res, {}, 'Conta Premium revogada.');
  } catch (err) {
    logger.error(`[Premium.adminRevoke] ${err.message}`);
    return serverError(res);
  }
};

// Gera 1 ou mais códigos Premium de uma vez (ex: lote para uma feira
// ou parceria). "months" define quantos meses cada código concede.
const adminCreateCodes = async (req, res) => {
  try {
    const { months = 1, quantity = 1, note, expiresAt } = req.body;
    const n = Math.min(Math.max(parseInt(quantity) || 1, 1), 100);
    const m = Math.min(Math.max(parseInt(months) || 1, 1), 24);
    if (!n || !m) return badRequest(res, 'Indique quantidade e duração válidas.');

    const codes = [];
    for (let i = 0; i < n; i++) {
      let code;
      // Colisão é praticamente impossível (32^8 combinações), mas
      // confirma-se mesmo assim antes de gravar em lote.
      do { code = premiumService.generateCode(); }
      while (await prisma.premiumCode.findUnique({ where: { code } }));
      codes.push({
        code, months: m, note: note?.trim() || null,
        createdById: req.user.id,
        expiresAt: expiresAt ? new Date(expiresAt) : null
      });
    }

    await prisma.premiumCode.createMany({ data: codes });
    audit.record(req, 'ADMIN_PREMIUM_CODES_CREATE', { entity: 'PremiumCode', newValue: { quantity: n, months: m } });
    logger.info(`[Admin] ${n} código(s) Premium (${m} mês/es cada) gerados por ${req.user.id}.`);
    return ok(res, { codes: codes.map(c => c.code) }, `${n} código(s) Premium gerado(s).`);
  } catch (err) {
    logger.error(`[Premium.adminCreateCodes] ${err.message}`);
    return serverError(res);
  }
};

const adminListCodes = async (req, res) => {
  try {
    const { status, q, page = 1, limit = 30 } = req.query;
    const { take, skip } = paginate(page, limit);
    const where = {
      ...(status ? { status } : {}),
      ...(q ? { code: { contains: q.trim().toUpperCase() } } : {})
    };
    const [codes, total] = await Promise.all([
      prisma.premiumCode.findMany({
        where, take, skip, orderBy: { createdAt: 'desc' },
        include: {
          createdBy: { select: { name: true, email: true } },
          usedBy: { select: { name: true, email: true } }
        }
      }),
      prisma.premiumCode.count({ where })
    ]);
    return ok(res, { codes, meta: paginateMeta(total, page, limit) });
  } catch (err) {
    logger.error(`[Premium.adminListCodes] ${err.message}`);
    return serverError(res);
  }
};

const adminRevokeCode = async (req, res) => {
  try {
    const record = await prisma.premiumCode.findUnique({ where: { id: req.params.id } });
    if (!record) return notFound(res);
    if (record.status === 'USADO') return badRequest(res, 'Este código já foi usado — não pode ser revogado.');

    await prisma.premiumCode.update({ where: { id: record.id }, data: { status: 'REVOGADO' } });
    audit.record(req, 'ADMIN_PREMIUM_CODE_REVOKE', { entity: 'PremiumCode', entityId: record.id });
    return ok(res, {}, 'Código revogado.');
  } catch (err) {
    logger.error(`[Premium.adminRevokeCode] ${err.message}`);
    return serverError(res);
  }
};

module.exports = {
  myStatus, subscribe, subscriptionStatus, cancelSubscription, redeemCode, analytics,
  enhancePhoto, priceSuggestion, listQuickReplies, createQuickReply, deleteQuickReply,
  adminList, adminGrant, adminRevoke, adminCreateCodes, adminListCodes, adminRevokeCode
};
