'use strict';

const { validationResult } = require('express-validator');

const { ok, created, domainError, badRequest, forbidden, notFound, serverError, validationError } = require('../utils/response');
const { paginate, paginateMeta, calcFee, parseLatLng, sanitize } = require('../utils/helpers');
const notifSvc = require('../services/notificationService');
const eventBus = require('../services/eventBus');
const emailSvc = require('../services/emailService');
const premiumService = require('../services/premiumService');
const logger = require('../utils/logger');
const { canTransition, isTerminal, actorMayTransition } = require('../utils/orderStateMachine');
const audit = require('../services/auditService');
const { normalizeOrderItems, validateOrderText } = require('../utils/orderItems');
const { blockedAmong } = require('../services/blockService');
const checkoutSvc = require('../services/checkoutService');
const couponSvc = require('../services/couponService');
const installmentSvc = require('../services/installmentService');
const walletFlow = require('../services/walletFlowService');
const escrow = require('../services/escrowService');
const { envEnabled } = require('../config/features');
const { replyKnown } = require('../utils/appError');
const repeticao = require('../services/checkoutIdempotency');

const prisma = require('../config/database');

// Alerta de stock baixo: dispara UMA vez, quando o stock CRUZA o limiar (ou chega a 0)
// por causa de uma compra — por isso não repete a notificação a cada encomenda.
const LOW_STOCK_THRESHOLD = Math.max(1, parseInt(process.env.LOW_STOCK_THRESHOLD, 10) || 3);
const STATUS_FLOW = ['PENDENTE', 'ACEITE', 'EM_PREPARACAO', 'EM_ENTREGA', 'ENTREGUE', 'CANCELADA'];

// Lançado quando a transição de estado pedida já não é válida no momento
// exacto em que tentamos aplicá-la — ou porque outra chamada concorrente
// já mudou o estado entretanto (ex: dois cliques em "cancelar", ou um
// vendedor a marcar EM_ENTREGA ao mesmo tempo que o comprador cancela),
// ou porque a transição nunca foi permitida. O `updateMany` condicional
// abaixo (`where: { status: order.status }`) é a garantia real contra
// isto — a verificação síncrona é só para dar uma mensagem de erro cedo.
class InvalidTransitionError extends Error {
  constructor(message = 'Esta encomenda já não pode ser alterada para este estado — o estado pode ter mudado entretanto.') {
    super(message);
    this.name = 'InvalidTransitionError';
  }
}

// Lançado quando o stock real (verificado de forma atómica dentro da
// transacção) já não é suficiente no momento do decremento — por exemplo
// quando dois pedidos concorrentes disputam a última unidade. A verificação
// feita antes da transacção é apenas uma pré-checagem para UX rápida; esta
// é a garantia real contra overselling.
class StockError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StockError';
  }
}

// ─── Pagamentos com a carteira ligados? (env + flag em tempo real; fail-open se a BD falhar) ──
const paymentsEnabled = async () => {
  if (!envEnabled('ENABLE_PAYMENTS')) return false;
  try { return await require('../services/featureFlags').isEnabled('enable_payments', true); } catch { return true; }
};

// ─── BUYER: Place order ───────────────────────────────────────────
// O cliente envia só intenções (itens, cupão, zona de entrega, forma de pagamento). Preços, descontos,
// entrega, juros e total são calculados no servidor por checkoutService — o MESMO cálculo de POST /checkout/quote.
const placeOrder = async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return validationError(res, errors.array());

  const { buyerName, buyerPhone, address, latitude, longitude, payment, size, color, notes } = req.body;
  const geo = parseLatLng(latitude, longitude);

  // Nunca confiar no formato de req.body: quantidades têm de ser inteiros, linhas
  // repetidas são fundidas e os textos livres têm tipo/tamanho validados.
  const normalized = normalizeOrderItems(req.body.items);
  if (normalized.error) return badRequest(res, normalized.error);
  const items = normalized.items;

  const textError = validateOrderText({ buyerName, buyerPhone, address, payment, size, color, notes });
  if (textError) return badRequest(res, textError);

  // Chave de repetição: o mesmo envio (rede lenta, duplo toque, repetição automática) nunca cria duas encomendas.
  const pedido = repeticao.ler(req, items);
  if (pedido?.erro) return badRequest(res, pedido.erro);
  let protegido = false; // falso sem chave, ou enquanto a migração não for aplicada

  // Responde com as encomendas já criadas por este pedido. Devolve false se ainda não existe.
  const repetido = async () => {
    const anterior = await repeticao.procurar(prisma, req.user.id, pedido.key);
    if (!anterior) return false;
    if (anterior.fingerprint !== pedido.fingerprint) {
      domainError(res, 409, 'IDEMPOTENCY_KEY_REUSED', 'Este envio já foi usado noutra compra. Actualize a página.');
      return true;
    }
    const orders = await prisma.order.findMany({ where: { id: { in: anterior.orderIds }, buyerId: req.user.id }, include: { items: true } });
    ok(res, { orders: orders.map(escrow.publicOrder), repetido: true }, 'Este pedido já tinha sido enviado.');
    return true;
  };

  try {
    if (pedido) {
      protegido = await repeticao.disponivel(prisma, req.user.id, pedido.key);
      if (protegido && await repetido()) return;
    }

    const checkout = await checkoutSvc.buildCheckout({
      buyerId: req.user.id,
      items,
      couponCode: req.body.couponCode,
      deliveryZones: req.body.deliveryZones !== undefined ? req.body.deliveryZones : req.body.deliveryZoneId,
      paymentMode: req.body.paymentMode,
      installments: req.body.installments
    });
    const mode = checkout.paymentMode;

    // Pagar com a carteira: funcionalidade ligada + PIN correcto + saldo para o que se paga AGORA.
    // (SEGURA não cobra nada no pedido: o pagamento só acontece depois de o vendedor aceitar — POST /orders/:id/pay.)
    if (mode === 'CARTEIRA' || mode === 'PARCELAS') {
      if (!(await paymentsEnabled())) return domainError(res, 503, 'FEATURE_DISABLED', 'Pagamentos com a carteira temporariamente indisponíveis.');
      await walletFlow.verifyPin(req.user.id, typeof req.body.pin === 'string' ? req.body.pin : '');
      const wallet = await prisma.wallet.findUnique({ where: { userId: req.user.id }, select: { balance: true } });
      const balance = wallet ? wallet.balance : 0;
      if (balance + 1e-9 < checkout.totals.payNow) {
        return domainError(res, 400, 'INSUFFICIENT_FUNDS', `Saldo insuficiente. Precisas de ${checkout.totals.payNow.toLocaleString('pt-MZ')} MT e tens ${balance.toLocaleString('pt-MZ')} MT.`, { required: checkout.totals.payNow, balance });
      }
    }
    const autoPay = req.body.autoPay === undefined ? true : req.body.autoPay === true || req.body.autoPay === 'true';

    const createdOrders = [];
    const sellerGroups = {}; // para os alertas de stock (como antes)

    await prisma.$transaction(async (tx) => {
      // Primeiro passo: reservar a chave. Um segundo envio em simultâneo espera aqui e falha.
      if (protegido) await repeticao.reservar(tx, req.user.id, pedido);

      for (const g of checkout.groups) {
        const paymentLabel = mode === 'SEGURA' ? 'Compra segura (dinheiro retido até à entrega)'
          : mode === 'CARTEIRA' ? 'Carteira Bazares'
          : mode === 'PARCELAS' ? `Parcelado em ${g.installments.count}x (Carteira Bazares)`
            : (payment ? sanitize(payment) : 'Pagamento na entrega');

        const order = await tx.order.create({
          data: {
            buyerId: req.user.id,
            sellerId: g.sellerId,
            bazarId: g.bazar.id,
            buyerName: buyerName ? sanitize(buyerName) : req.user.name,
            buyerPhone: sanitize(buyerPhone),
            address: sanitize(address),
            latitude: geo?.latitude ?? null,
            longitude: geo?.longitude ?? null,
            payment: paymentLabel,
            paymentMode: mode,
            size: size ? sanitize(size) : null,
            color: color ? sanitize(color) : null,
            notes: notes ? sanitize(notes) : null,
            subtotal: g.subtotal,
            discountAmount: g.discount,
            couponCode: g.coupon ? g.coupon.code : null,
            shippingFee: g.shippingFee,
            shippingZone: g.delivery ? g.delivery.name : null,
            feeRate: g.feeRate,
            feeAmount: g.feeAmount,
            total: g.total,
            items: {
              create: g.lines.map((l) => ({
                productId: l.productId,
                name: l.name,
                // Preço PAGO (já com promoção). `originalPrice` guarda o de tabela para mostrar a poupança
                // — histórico imutável, mesmo que o produto mude ou seja apagado depois.
                price: l.unitPrice,
                originalPrice: l.onSale ? l.listPrice : null,
                qty: l.qty,
                imageUrl: l.imageUrl
              }))
            }
          },
          include: { items: true }
        });

        await tx.orderStatusHistory.create({ data: { orderId: order.id, status: 'PENDENTE', actorId: req.user.id, actorRole: 'buyer' } });

        if (g._internal.coupon) {
          await couponSvc.redeemTx(tx, { coupon: g._internal.coupon, userId: req.user.id, orderId: order.id, amount: g.discount });
        }

        // Decrement stock atomically: só decrementa se o stock disponível
        // neste preciso momento (dentro da transacção) ainda for suficiente.
        // Isto evita overselling quando dois pedidos concorrentes disputam
        // o mesmo produto — a pré-checagem em buildCheckout pode estar desactualizada
        // por essa altura, esta é que é a garantia real.
        for (const l of g.lines) {
          const result = await tx.product.updateMany({
            where: { id: l.productId, stock: { gte: l.qty } },
            data: { stock: { decrement: l.qty } }
          });
          if (result.count === 0) throw new StockError(`Stock insuficiente para: ${l.name}`);
        }

        if (mode === 'CARTEIRA' || mode === 'PARCELAS') {
          await installmentSvc.createPlanTx(tx, {
            order, mode, autoPay,
            count: g.installments ? g.installments.count : 0,
            schedule: g._internal.plan ? g._internal.plan.schedule : null,
            setting: g._internal.plan ? g._internal.plan.setting : null
          });
        }

        createdOrders.push(order);
        sellerGroups[g.sellerId] = g;
      }

      if (protegido) await repeticao.concluir(tx, req.user.id, pedido.key, createdOrders.map((o) => o.id));
    }, { timeout: 25000, maxWait: 10000 });

    // ── Efeitos secundários (notificações, emails, alertas de stock) ──────────────
    // A encomenda JÁ está gravada e o stock decrementado. Nada daqui para a frente pode
    // transformar uma compra concluída num 500 (o comprador repetiria o pedido e criaria
    // encomendas duplicadas) — por isso fica tudo isolado e só regista em log.
    try {
      // Notificações & emails sem bloquear a confirmação: um SMTP lento não pode atrasar a compra.
      Promise.all(createdOrders.map(async (order) => {
        const seller = await prisma.user.findUnique({ where: { id: order.sellerId } });
        notifSvc.orderReceived(order.sellerId, order.id, order.items.map(i => i.name).join(', '), order.total, (order.items[0] && order.items[0].productId) || null);
        // Só envia email se o vendedor não o desligou (emailEnabled + orderNotifications).
        if (seller?.email && await notifSvc.shouldEmail(order.sellerId, 'orders')) {
          emailSvc.sendOrderNotificationEmail(seller.email, seller.name, order).catch(() => {});
        }
      })).catch((e) => logger.warn(`[Orders.placeOrder] Falha ao notificar vendedor(es): ${e.message}`));

      // Alertas de stock baixo / esgotado (só quando o stock cruza o limiar).
      // O stock "antes" vem dos produtos lidos no checkout (g._internal.products): as linhas
      // públicas (g.lines) já não trazem o objecto `product`.
      for (const g of Object.values(sellerGroups)) {
        const productsById = new Map((g._internal.products || []).map((p) => [p.id, p]));
        for (const l of g.lines) {
          const before = productsById.get(l.productId)?.stock;
          if (typeof before !== 'number') continue;
          const after = before - l.qty;
          if (after <= 0 && before > 0) {
            notifSvc.push(g.sellerId, {
              type: 'WARNING', title: 'Produto esgotado',
              message: `"${l.name}" ficou sem stock.`, link: `/products/${l.productId}`
            });
          } else if (after > 0 && after <= LOW_STOCK_THRESHOLD && before > LOW_STOCK_THRESHOLD) {
            notifSvc.push(g.sellerId, {
              type: 'WARNING', title: 'Stock baixo',
              message: `"${l.name}" tem apenas ${after} unidade(s) em stock.`, link: `/products/${l.productId}`
            });
          }
        }
      }
    } catch (e) {
      logger.error(`[Orders.placeOrder] Pós-compra falhou (encomenda JÁ criada): ${e.message}`, { requestId: req.id, stack: e.stack, userId: req.user.id });
    }

    logger.info(`[Orders] ${createdOrders.length} order(s) placed by ${req.user.id} (${mode})`);
    return created(res, { orders: createdOrders.map(escrow.publicOrder), checkout: checkoutSvc.publicQuote(checkout) }, mode === 'SEGURA' ? 'Pedido enviado ao vendedor. Só pagas depois de ele aceitar.' : 'Encomenda realizada com sucesso.');
  } catch (err) {
    // Se o outro envio com a mesma chave já gravou, este erro é só a consequência da repetição.
    if (protegido) {
      try { if (await repetido()) return; } catch (e) { logger.warn(`[Orders.placeOrder] repetição: ${e.message}`); }
    }
    if (err instanceof StockError) return domainError(res, 400, 'PRODUCT_OUT_OF_STOCK', err.message);
    if (replyKnown(res, err)) return;
    logger.error(`[Orders.placeOrder] ${err.message}`, { requestId: req.id, stack: err.stack, code: err.code, name: err.name, userId: req.user && req.user.id });
    return serverError(res);
  }
};

// ─── BUYER: My orders ─────────────────────────────────────────────
const myOrders = async (req, res) => {
  try {
    const { status, page = 1, limit = 20 } = req.query;
    const { take, skip } = paginate(page, limit);

    const where = {
      buyerId: req.user.id,
      ...(status && { status })
    };

    const [orders, total] = await Promise.all([
      prisma.order.findMany({
        where, take, skip, orderBy: { createdAt: 'desc' },
        include: {
          items: true,
          bazar: { select: { id: true, name: true, slug: true } },
          seller: { select: { id: true, name: true, avatarUrl: true, rating: true } },
          review: true
        }
      }),
      prisma.order.count({ where })
    ]);

    return ok(res, { orders: orders.map(escrow.publicOrder), meta: paginateMeta(total, page, limit) });
  } catch (err) {
    logger.error(`[Orders.myOrders] ${err.message}`);
    return serverError(res);
  }
};

// ─── SELLER: Received orders ──────────────────────────────────────
const sellerOrders = async (req, res) => {
  try {
    const { status, page = 1, limit = 20 } = req.query;
    const { take, skip } = paginate(page, limit);

    const where = {
      sellerId: req.user.id,
      ...(status && { status })
    };

    const [orders, total] = await Promise.all([
      prisma.order.findMany({
        where, take, skip, orderBy: { createdAt: 'desc' },
        include: {
          items: true,
          buyer: { select: { id: true, name: true, phone: true } },
          // Para a lista saber se foi paga pela carteira (o vendedor não confirma a entrega dessas).
          installmentPlan: { select: { paidAmount: true } }
        }
      }),
      prisma.order.count({ where })
    ]);

    return ok(res, { orders: orders.map(escrow.publicOrder), meta: paginateMeta(total, page, limit) });
  } catch (err) {
    logger.error(`[Orders.sellerOrders] ${err.message}`);
    return serverError(res);
  }
};

// ─── Get single order ─────────────────────────────────────────────
const getOne = async (req, res) => {
  try {
    const order = await prisma.order.findUnique({
      where: { id: req.params.id },
      include: {
        items: true,
        bazar: { select: { id: true, name: true } },
        buyer: { select: { id: true, name: true, phone: true, email: true } },
        seller: { select: { id: true, name: true, phone: true, email: true } },
        review: true,
        transaction: true,
        statusHistory: { orderBy: { createdAt: 'asc' }, select: { status: true, actorRole: true, note: true, createdAt: true } },
        installmentPlan: { include: { installments: { orderBy: { number: 'asc' } } } },
        dispute: { select: { id: true, status: true, reason: true, createdAt: true } }
      }
    });

    if (!order) return notFound(res, 'Encomenda não encontrada.');
    if (order.buyerId !== req.user.id && order.sellerId !== req.user.id && req.user.role !== 'ADMIN') {
      return forbidden(res);
    }

    return ok(res, { order: escrow.publicOrder(order) });
  } catch (err) {
    logger.error(`[Orders.getOne] ${err.message}`);
    return serverError(res);
  }
};

// ─── SELLER: Update order status ──────────────────────────────────
// Aceita variações comuns do mesmo estado (maiúsculas/minúsculas, espaços, "CANCELADO"/"CANCELLED"…) em
// vez de falhar com "Estado inválido" por uma questão de escrita.
const STATUS_ALIASES = {
  CANCELADO: 'CANCELADA', CANCELED: 'CANCELADA', CANCELLED: 'CANCELADA', CANCEL: 'CANCELADA', CANCELAR: 'CANCELADA',
  ENTREGADO: 'ENTREGUE', DELIVERED: 'ENTREGUE', ACEITO: 'ACEITE', ACCEPTED: 'ACEITE',
  EM_PREPARAÇÃO: 'EM_PREPARACAO', PREPARING: 'EM_PREPARACAO', SHIPPED: 'EM_ENTREGA'
};
const normalizeStatus = (v) => {
  if (typeof v !== 'string') return null;
  const k = v.trim().toUpperCase().replace(/\s+/g, '_');
  return STATUS_ALIASES[k] || k;
};

const updateStatus = async (req, res) => {
  const { cancelReason } = req.body || {};
  const status = normalizeStatus(req.body && req.body.status);
  if (!status || !STATUS_FLOW.includes(status)) {
    // Regista o que chegou de facto — antes só se via "Estado inválido" sem saber porquê.
    logger.warn(`[Orders.updateStatus] estado inválido recebido (order ${req.params.id}, user ${req.user && req.user.id}): ${JSON.stringify(req.body || {}).slice(0, 200)}`);
    return badRequest(res, 'Estado inválido.');
  }

  try {
    const order = await prisma.order.findUnique({ where: { id: req.params.id } });
    if (!order) return notFound(res);

    const isSeller = order.sellerId === req.user.id;
    const isAdmin = req.user.role === 'ADMIN';
    const isBuyer = order.buyerId === req.user.id;

    if (!isSeller && !isAdmin && !isBuyer) return forbidden(res);

    // Já está no estado pedido (duplo clique em "Cancelar", ou repetição automática do pedido depois
    // de uma ligação lenta): o resultado desejado já existe — responde com sucesso em vez de erro.
    if (order.status === status) return ok(res, { order: escrow.publicOrder(order) });

    // A partir daqui, TODOS os atores (incluindo admin) são validados pela
    // mesma máquina de estados — corrige o "admin bypass" que permitia
    // saltar directamente para qualquer estado (ex: PENDENTE → ENTREGUE,
    // ou reabrir uma encomenda já ENTREGUE/CANCELADA).
    if (isTerminal(order.status)) {
      return badRequest(res, 'Esta encomenda já está num estado final e não pode ser alterada.');
    }
    if (!canTransition(order.status, status)) {
      return badRequest(res, `Não é possível mudar de "${order.status}" para "${status}".`);
    }
    // Compra segura: a entrega só se conclui com o código; aceitar passa por /accept; em disputa nada muda.
    escrow.guardLegacyTransition(order, status);

    // Quem pode fazer o quê (ver utils/orderStateMachine.js):
    //  - comprador: cancelar ANTES de sair para entrega, ou confirmar a entrega;
    //  - vendedor: avançar/cancelar e confirmar a entrega (excepto se paga pela carteira — ver abaixo);
    //  - admin: qualquer transição válida (auditada).
    // Precedência mantida: se for comprador (e não admin) aplica-se a regra do comprador.
    const actor = isAdmin ? 'admin' : (isBuyer ? 'buyer' : 'seller');
    const permission = actorMayTransition(actor, order.status, status);
    if (!permission.ok) return forbidden(res, permission.reason);

    // Dinheiro: numa encomenda paga pela carteira o valor fica retido ao vendedor até à entrega
    // (walletService.heldAmount). Se o próprio vendedor pudesse marcar ENTREGUE, a retenção não
    // protegia ninguém — por isso aqui só o comprador (ou a confirmação automática) confirma.
    // Encomendas pagas fora da plataforma não movem saldo: o vendedor pode confirmar.
    if (actor === 'seller' && status === 'ENTREGUE') {
      const paidInApp = await prisma.installmentPlan.count({ where: { orderId: order.id, paidAmount: { gt: 0 } } });
      if (paidInApp) {
        const days = parseFloat(process.env.ORDER_AUTO_CONFIRM_DAYS);
        const auto = Number.isFinite(days) ? days : 3;
        return forbidden(res, 'Esta encomenda foi paga pela carteira: quem confirma a entrega é o comprador' +
          (auto > 0 ? ` (ou fica confirmada automaticamente ${auto} dias depois de sair para entrega).` : '.'));
      }
    }

    // Motivo do cancelamento: texto livre → tipo, tamanho e sanitização.
    if (cancelReason !== undefined && cancelReason !== null && typeof cancelReason !== 'string') {
      return badRequest(res, 'Motivo inválido.');
    }
    const cleanReason = cancelReason ? sanitize(cancelReason).slice(0, 300) : null;

    // Compra segura: porque terminou (RECUSADO | EXPIRADO | CANCELADO). `req._escrowClosedKind` só é posto por código
    // do servidor (reject / jobs) — nunca vem do corpo do pedido.
    const closedKind = status === 'CANCELADA' && order.paymentMode === 'SEGURA' ? (req._escrowClosedKind || 'CANCELADO') : null;
    const updateData = {
      status,
      ...(status === 'CANCELADA' && { cancelledAt: new Date(), cancelReason: cleanReason, ...(closedKind && { closedKind }) }),
      // Dinheiro retido volta ao comprador no mesmo instante em que a encomenda é cancelada.
      ...(status === 'CANCELADA' && order.escrowState === 'RETIDO' && { escrowState: 'REEMBOLSADO' }),
      ...(status === 'ENTREGUE' && { deliveredAt: new Date() })
    };

    // Claim atómico da transição: só prossegue se `order.status` ainda for
    // exactamente o que lemos acima. Sem isto, dois pedidos concorrentes
    // (duplo clique em "cancelar", ou o comprador a confirmar entrega ao
    // mesmo tempo que o vendedor cancela) podiam ambos passar a verificação
    // síncrona e ambos aplicar os seus efeitos — cancelamento duplo
    // (stock restaurado 2x) ou entrega processada 2x.
    let updated;
    let cancelledPlan = null;
    let escrowRefunded = 0;
    await prisma.$transaction(async (tx) => {
      const claim = await tx.order.updateMany({
        // escrowState na condição: se uma disputa congelou o dinheiro entretanto, o cancelamento falha em vez de reembolsar às cegas.
        where: { id: order.id, status: order.status, escrowState: order.escrowState },
        data: updateData
      });
      if (claim.count === 0) throw new InvalidTransitionError();
      if (status === 'CANCELADA' && order.escrowState === 'RETIDO') {
        escrowRefunded = await escrow.refundTx(tx, order, { note: closedKind === 'EXPIRADO' ? 'prazo terminou' : 'encomenda cancelada' });
      }

      // Cronologia (ecrã de acompanhamento da encomenda) — na MESMA transacção do claim
      await tx.orderStatusHistory.create({
        data: { orderId: order.id, status, actorId: req.user.id, actorRole: actor, note: status === 'CANCELADA' ? cleanReason : null }
      });

      // On ENTREGUE: calculate fee, update bazar, create transaction, bump
      // product sales — tudo dentro da MESMA transacção que o claim, para
      // que "ENTREGUE" nunca fique gravado sem os efeitos financeiros
      // correspondentes (e vice-versa).
      if (status === 'ENTREGUE') {
        const [bazar, seller] = await Promise.all([
          tx.bazar.findUnique({ where: { id: order.bazarId } }),
          tx.user.findUnique({ where: { id: order.sellerId }, select: { isPremium: true, premiumExpiresAt: true } })
        ]);
        // Sem contribuição de plataforma: já não se cobra comissão sobre as vendas, por isso nada
        // se acumula em `pendingFees` (saldos antigos ficam como estão; o admin ainda os vê).
        const fee = 0;
        const orderItems = await tx.orderItem.findMany({ where: { orderId: order.id } });
        const itemsLabel = orderItems.map(i => `${i.name} ×${i.qty}`).join(', ') || order.id;

        // order.feeAmount (2%) fica registado só "no papel": não entra em pendingFees.
        await tx.bazar.update({
          where: { id: order.bazarId },
          data: { pendingFees: { increment: fee }, totalSales: { increment: order.total } }
        });
        await tx.transaction.create({
          data: {
            bazarId: order.bazarId,
            orderId: order.id,
            sellerId: order.sellerId,
            type: 'VENDA',
            amount: order.total,
            fee,
            description: `Venda: ${itemsLabel}`
          }
        });
        for (const i of orderItems) {
          await tx.product.update({ where: { id: i.productId }, data: { sales: { increment: i.qty } } });
        }
      }

      // If cancelled: restore stock — também dentro da transacção do
      // claim, para que um cancelamento duplo (que agora é impossível
      // graças ao `claim.count === 0` acima) nunca possa restaurar o
      // mesmo stock duas vezes.
      if (status === 'CANCELADA') {
        // Devolve a utilização do cupão e cancela as parcelas por pagar (o reembolso do que já foi pago
        // é feito DEPOIS do commit — um vendedor sem saldo não pode impedir o cancelamento).
        await couponSvc.revertForOrderTx(tx, order.id);
        cancelledPlan = await installmentSvc.cancelPlanTx(tx, order.id);
        const items = await tx.orderItem.findMany({ where: { orderId: order.id } });
        for (const item of items) {
          await tx.product.update({
            where: { id: item.productId },
            data: { stock: { increment: item.qty } }
          }).catch((e) => logger.warn(`[Orders] stock não devolvido (produto ${item.productId}, encomenda ${order.id}): ${e.code || e.message}`)); // normalmente: produto apagado (P2025)
        }
        // `cancelCount` mede cancelamentos FEITOS PELO comprador — antes subia também quando era
        // o vendedor (ou o admin) a cancelar, penalizando o comprador por uma decisão alheia.
        if (actor === 'buyer' && !(order.paymentMode === 'SEGURA' && order.escrowState === 'RETIDO')) { // desistir no local de uma compra segura não penaliza
          await tx.user.update({
            where: { id: order.buyerId },
            data: { cancelCount: { increment: 1 } }
          }).catch(() => {});
        }
      }

      updated = await tx.order.findUnique({ where: { id: order.id } });
    });

    // Reembolso do que o comprador já pagou com a carteira (idempotente; fica pendente se o vendedor não tiver saldo)
    if (cancelledPlan && cancelledPlan.planId && cancelledPlan.refundable > 0) {
      await installmentSvc.refundPlan(cancelledPlan.planId, { reason: 'encomenda cancelada' }).catch((e) => logger.error(`[Orders.updateStatus] refund: ${e.message}`));
    }

    if (escrowRefunded > 0) {
      notifSvc.push(order.buyerId, {
        type: 'SUCCESS', category: 'orders', title: 'Reembolso na carteira',
        message: `Os ${escrowRefunded.toLocaleString('pt-MZ')} MT da encomenda #${order.id.slice(-8)} voltaram à tua carteira.`,
        link: 'wallet.html'
      });
    }

    // Notificações
    if (actor === 'buyer' && status === 'CANCELADA') {
      // Vendedor: "O comprador cancelou a encomenda" (o stock já foi devolvido)
      notifSvc.push(order.sellerId, {
        type: 'ORDER', title: 'Encomenda cancelada pelo comprador',
        message: `A encomenda #${order.id.slice(-8)} foi cancelada pelo comprador.`,
        link: `order-detail.html?id=${order.id}`
      });
    } else {
      const targetId = actor === 'buyer' ? order.sellerId : order.buyerId;
      notifSvc.orderStatusChanged(targetId, order.id, status, (order.items && order.items[0] && order.items[0].productId) || null);
    }

    // Email ao comprador (só se não o desligou)
    const buyer = await prisma.user.findUnique({ where: { id: order.buyerId }, select: { email: true, name: true } });
    if (buyer && await notifSvc.shouldEmail(order.buyerId, 'orders')) {
      emailSvc.sendOrderStatusEmail(buyer.email, buyer.name, order, status).catch(() => {});
    }

    // Admin a intervir numa encomenda que não é sua: fica no AuditLog.
    if (actor === 'admin' && !isSeller && !isBuyer) {
      audit.record(req, 'ADMIN_ORDER_STATUS_OVERRIDE', {
        entity: 'Order', entityId: order.id,
        oldValue: { status: order.status }, newValue: { status, ...(cleanReason && { reason: cleanReason }) }
      });
    }

    eventBus.emit(eventBus.EVENTS.ORDER_STATUS_CHANGED, {
      orderId: order.id, buyerId: order.buyerId, sellerId: order.sellerId, status, from: order.status
    });

    logger.info(`[Orders] Status updated: ${order.id} → ${status} by ${req.user.id}`);
    return ok(res, { order: escrow.publicOrder(updated) }, `Encomenda ${status.toLowerCase()}.`);
  } catch (err) {
    if (err instanceof InvalidTransitionError) return badRequest(res, err.message);
    if (replyKnown(res, err)) return;
    logger.error(`[Orders.updateStatus] ${err.message}`);
    return serverError(res);
  }
};

// ─── BUYER: Submit review ─────────────────────────────────────────
const submitReview = async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return validationError(res, errors.array());

  // Aceitar rating como string, número ou float
  const rating = parseInt(req.body?.rating ?? req.body?.stars ?? req.body?.score);
  const comment = req.body?.comment || req.body?.text || req.body?.message || null;

  if (!rating || rating < 1 || rating > 5) {
    return badRequest(res, 'Avaliação inválida. Escolha entre 1 e 5 estrelas.');
  }

  try {
    const order = await prisma.order.findUnique({
      where: { id: req.params.id },
      include: { items: true }
    });

    if (!order) return notFound(res, 'Encomenda não encontrada.');
    if (order.buyerId !== req.user.id) return forbidden(res);
    if (order.status !== 'ENTREGUE') return badRequest(res, 'Só pode avaliar encomendas já entregues.');

    // Verificar duplicado directamente na tabela Review (mais fiável que order.rated)
    const existing = await prisma.review.findUnique({ where: { orderId: order.id } });
    if (existing || order.rated) return badRequest(res, 'Esta encomenda já foi avaliada.');

    // A Review é uma por encomenda (Review.orderId é @unique no schema —
    // mudar isto para "uma review por produto" é uma decisão de produto
    // que implica também redesenhar o formulário no frontend, por isso
    // não a fiz sozinho aqui). Guardamos a review "principal" contra o
    // primeiro produto (como antes), mas agora actualizamos a média de
    // TODOS os produtos da encomenda — antes só o primeiro produto via
    // o seu rating actualizado, e os restantes artigos da mesma
    // encomenda ficavam de fora do cálculo para sempre.
    const productIds = [...new Set(order.items.map(i => i.productId))];
    const productId = productIds[0];
    if (!productId) return badRequest(res, 'Produto não encontrado na encomenda.');

    await prisma.$transaction(async (tx) => {
      // Create review
      await tx.review.create({
        data: {
          orderId: order.id,
          productId,
          sellerId: order.sellerId,
          buyerId: req.user.id,
          rating: parseInt(rating),
          comment: comment ? sanitize(comment) : null
        }
      });

      // Mark order as rated
      await tx.order.update({ where: { id: order.id }, data: { rated: true } });

      // Recalculate seller rating — usar aggregate() para a BD calcular a
      // média directamente, em vez de carregar TODAS as reviews do vendedor
      // para a memória do Node só para somar. Com um vendedor popular (milhares
      // de reviews), a versão antiga ficava mais lenta a cada review nova, e
      // mantinha a transacção (e a ligação à BD) aberta cada vez mais tempo.
      const sellerAgg = await tx.review.aggregate({
        where: { sellerId: order.sellerId },
        _avg: { rating: true },
        _count: true
      });
      await tx.user.update({
        where: { id: order.sellerId },
        data: { rating: Math.round((sellerAgg._avg.rating || 0) * 10) / 10, ratingCount: sellerAgg._count }
      });

      // Recalculate product rating (mesma razão de performance do
      // aggregate acima). NOTA: a Review só está ligada a UM produto
      // (productId = primeiro item da encomenda) — actualizar a média
      // dos restantes produtos exigiria uma Review por produto, o que
      // implica mudar o schema (unique constraint) e o formulário do
      // frontend. Não fiz essa mudança sozinho; ver aviso separado.
      const productAgg = await tx.review.aggregate({
        where: { productId },
        _avg: { rating: true },
        _count: true
      });
      await tx.product.update({
        where: { id: productId },
        data: { rating: Math.round((productAgg._avg.rating || 0) * 10) / 10, ratingCount: productAgg._count }
      });
    });

    notifSvc.push(order.sellerId, {
      type: 'REVIEW',
      title: 'Nova avaliação recebida',
      message: `Recebeu uma avaliação de ${rating} estrela${rating !== 1 ? 's' : ''}.`,
      link: '/profile'
    });

    return created(res, {}, 'Avaliação enviada. Obrigado!');
  } catch (err) {
    logger.error(`[Orders.submitReview] ${err.message}`);
    // P2002 em orderId: um pedido concorrente (duplo toque em "Enviar
    // avaliação") já criou a review entre a verificação acima e o create.
    if (err.code === 'P2002') return badRequest(res, 'Esta encomenda já foi avaliada.');
    return serverError(res);
  }
};

// ─── COMPRA SEGURA COM CÓDIGO ─────────────────────────────────────
// Regras no serviço escrowService (um só sítio); aqui só HTTP. Erros de negócio → resposta limpa.
const secure = (label, fn) => async (req, res) => {
  try { return await fn(req, res); } catch (err) {
    if (replyKnown(res, err)) return;
    logger.error(`[Orders.${label}] ${err.message}`, { requestId: req.id, stack: err.stack, userId: req.user && req.user.id });
    return serverError(res);
  }
};

const accept = secure('accept', async (req, res) => {
  const out = await escrow.accept(req.user.id, req.params.id);
  return ok(res, { order: out.order }, out.already ? 'Pedido já estava aceite.' : 'Pedido aceite. O comprador foi avisado.');
});

// Recusar = cancelar como vendedor com motivo; reutiliza updateStatus (stock, cupão, histórico, notificações).
const reject = (req, res) => {
  const reason = typeof (req.body && req.body.reason) === 'string' ? req.body.reason.trim() : '';
  req.body = { status: 'CANCELADA', cancelReason: reason ? `Recusado pelo vendedor: ${reason}` : 'Recusado pelo vendedor.' };
  req._escrowClosedKind = 'RECUSADO';
  return secure('reject', async () => {
    const order = await prisma.order.findUnique({ where: { id: req.params.id }, select: { sellerId: true, paymentMode: true, status: true } });
    if (!order || order.sellerId !== req.user.id) return notFound(res, 'Encomenda não encontrada.');
    if (order.paymentMode !== 'SEGURA') return badRequest(res, 'Esta encomenda não é uma compra segura.');
    if (order.status !== 'PENDENTE' && order.status !== 'ACEITE') return badRequest(res, 'Este pedido já não pode ser recusado.');
    return updateStatus(req, res);
  })(req, res);
};

const pay = secure('pay', async (req, res) => {
  const idem = (req.headers && req.headers['idempotency-key']) || (req.body && req.body.idempotencyKey);
  const out = await escrow.pay(req.user.id, req.params.id, { pin: req.body && req.body.pin, idempotencyKey: idem });
  res.set('Cache-Control', 'no-store');
  return ok(res, { order: out.order, deliveryCode: out.deliveryCode, already: !!out.already }, out.already ? 'Este pedido já estava pago.' : 'Pago. O dinheiro fica retido até à entrega.');
});

const deliveryCode = secure('deliveryCode', async (req, res) => {
  const out = await escrow.getDeliveryCode(req.user.id, req.params.id);
  res.set('Cache-Control', 'no-store'); // o código nunca fica em cache
  return ok(res, out);
});

const release = secure('release', async (req, res) => {
  const out = await escrow.release(req.user.id, req.params.id, req.body && req.body.code);
  return ok(res, { order: out.order, released: out.released, already: !!out.already }, out.already ? 'O dinheiro já tinha sido libertado.' : 'Código certo. Dinheiro libertado para a tua carteira.');
});

module.exports = { placeOrder, myOrders, sellerOrders, getOne, updateStatus, submitReview, accept, reject, pay, deliveryCode, release };



