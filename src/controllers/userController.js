'use strict';

const bcrypt = require('../utils/passwordHasher'); // bcrypt fora da thread principal (ver o ficheiro)
const { ok, badRequest, notFound, serverError } = require('../utils/response');
const { sanitize } = require('../utils/helpers');
const { uploadAvatar, uploadBazarBanner } = require('../services/uploadService');
const walletService = require('../services/walletService');
const logger = require('../utils/logger');
const { makeStage } = require('../utils/resilience');
const stage = makeStage('Users');
const audit = require('../services/auditService');
const blockSvc = require('../services/blockService');
const prisma = require('../config/database');
const { deleteUserData } = require('../services/accountDeletionService');
const { impedimentos } = require('../services/accountBlockers');

// ─── GET /api/users/me/stats ──────────────────────────────────────
// Dashboard stats do utilizador autenticado (comprador ou vendedor).
const myStats = async (req, res) => {
  try {
    const userId = req.user.id;
    const isSeller = true; // conta única: qualquer conta pode ter loja

    const [
      totalOrders,
      pendingOrders,
      totalFavorites,
      cartCount,
      unreadMessages,
      unreadNotifications
    ] = await Promise.all([
      stage('total-encomendas', () => prisma.order.count({ where: { buyerId: userId } }), 0),
      stage('encomendas-pendentes', () => prisma.order.count({ where: { buyerId: userId, status: 'PENDENTE' } }), 0),
      stage('favoritos', () => prisma.favorite.count({ where: { userId } }), 0),
      stage('carrinho', () => prisma.cartItem.count({ where: { userId } }), 0),
      stage('mensagens-por-ler', () => prisma.message.count({
        where: {
          read: false,
          senderId: { not: userId },
          chat: { OR: [{ userAId: userId }, { userBId: userId }] }
        }
      }), 0),
      stage('notificações', () => prisma.notification.count({ where: { userId, read: false } }), 0)
    ]);

    let sellerStats = null;
    if (isSeller) {
      const bazar = await prisma.bazar.findUnique({ where: { sellerId: userId } });
      if (bazar) {
        const [receivedOrders, pendingSellerOrders] = await Promise.all([
          prisma.order.count({ where: { sellerId: userId } }),
          prisma.order.count({ where: { sellerId: userId, status: 'PENDENTE' } })
        ]);
        sellerStats = {
          bazarId: bazar.id,
          totalSales: bazar.totalSales,
          pendingFees: bazar.pendingFees,
          receivedOrders,
          pendingSellerOrders
        };
      }
    }

    const walletBalance = await walletService.getBalance(prisma, userId);

    return ok(res, {
      totalOrders,
      pendingOrders,
      totalFavorites,
      cartCount,
      unreadMessages,
      unreadNotifications,
      walletBalance,
      seller: sellerStats
    });
  } catch (err) {
    logger.error(`[Users.myStats] ${err.message}`);
    return serverError(res);
  }
};

// ─── PUT /api/users/me ────────────────────────────────────────────
const updateProfile = async (req, res) => {
  try {
    // Lista branca explícita (nunca role/active/verified/isPremium/…) + tipo e
    // tamanho: valores não-string (objectos/arrays via JSON) são rejeitados.
    const { name, bio, phone, location } = req.body;
    const fields = { name, bio, phone, location };
    for (const [k, v] of Object.entries(fields)) {
      if (v !== undefined && v !== null && typeof v !== 'string') return badRequest(res, `Campo "${k}" inválido.`);
    }
    if (name && name.trim().length > 100) return badRequest(res, 'Nome demasiado longo (máx. 100 caracteres).');
    if (bio && bio.length > 500) return badRequest(res, 'Bio demasiado longa (máx. 500 caracteres).');
    if (phone && !/^[+\d\s()-]{6,30}$/.test(phone)) return badRequest(res, 'Número de telefone inválido.');
    if (location && location.length > 120) return badRequest(res, 'Localização demasiado longa (máx. 120 caracteres).');

    const data = {};
    if (name) data.name = sanitize(name);
    if (bio !== undefined) data.bio = sanitize(bio);
    if (phone !== undefined) data.phone = phone === null ? null : phone.trim();
    if (location !== undefined) data.location = location === null ? null : sanitize(location);

    let avatarUploadError = null;
    if (req.file) {
      const result = await uploadAvatar(req.file.path);
      if (result.ok) data.avatarUrl = result.url;
      else avatarUploadError = result.error;
    }

    const user = await prisma.user.update({ where: { id: req.user.id }, data });
    return ok(res, {
      user: {
        id: user.id, name: user.name, bio: user.bio,
        phone: user.phone, location: user.location, avatarUrl: user.avatarUrl
      },
      avatarUploadError
    }, avatarUploadError ? `Perfil actualizado, mas a foto falhou: ${avatarUploadError}` : 'Perfil actualizado.');
  } catch (err) {
    logger.error(`[Users.updateProfile] ${err.message}`);
    return serverError(res);
  }
};

// ─── PUT /api/users/me/cover ──────────────────────────────────────
const updateCover = async (req, res) => {
  try {
    if (!req.file) return badRequest(res, 'Imagem de capa obrigatória.');
    const result = await uploadBazarBanner(req.file.path);
    if (!result.ok) return serverError(res, result.error);
    const user = await prisma.user.update({
      where: { id: req.user.id },
      data: { coverUrl: result.url }
    });
    return ok(res, { coverUrl: user.coverUrl }, 'Foto de capa actualizada.');
  } catch (err) {
    logger.error(`[Users.updateCover] ${err.message}`);
    return serverError(res);
  }
};

// ─── PUT /api/users/me/password ───────────────────────────────────
const changePassword = async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword) return badRequest(res, 'Preencha todos os campos.');
    if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') return badRequest(res, 'Dados inválidos.');
    if (newPassword.length > 128) return badRequest(res, 'Palavra-passe demasiado longa (máx. 128 caracteres).');
    if (newPassword.length < 8) return badRequest(res, 'Nova palavra-passe muito curta (mín. 8 caracteres).');
    if (currentPassword === newPassword) return badRequest(res, 'A nova palavra-passe não pode ser igual à actual.');

    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    // Contas de login social não têm palavra-passe — antes isto rebentava com 500.
    if (!user || !user.passwordHash) {
      return badRequest(res, 'Esta conta usa login social e não tem palavra-passe definida. Use "Esqueci a palavra-passe" para criar uma.');
    }
    const valid = await bcrypt.compare(currentPassword, user.passwordHash);
    if (!valid) return badRequest(res, 'Palavra-passe actual incorrecta.');

    const passwordHash = await bcrypt.hash(newPassword, parseInt(process.env.BCRYPT_ROUNDS) || 12);
    await prisma.user.update({ where: { id: user.id }, data: { passwordHash } });

    // Revoga todas as sessões — utilizador terá de fazer login novamente
    await prisma.refreshToken.updateMany({ where: { userId: user.id, revoked: false }, data: { revoked: true, revokedAt: new Date() } });
    audit.record(req, 'AUTH_PASSWORD_CHANGE', { entity: 'User', entityId: user.id });

    return ok(res, {}, 'Palavra-passe alterada com sucesso. Faça login novamente.');
  } catch (err) {
    logger.error(`[Users.changePassword] ${err.message}`);
    return serverError(res);
  }
};

// ─── GET /api/users/:id ───────────────────────────────────────────
// Perfil público (qualquer utilizador pode ver o perfil de um vendedor)
const publicProfile = async (req, res) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.params.id, active: true },
      select: {
        id: true, name: true, username: true, bio: true, avatarUrl: true, coverUrl: true,
        role: true, rating: true, ratingCount: true, verifiedSeller: true,
        isPremium: true,
        thumbsUp: true, thumbsDown: true,
        createdAt: true,
        bazar: {
          select: {
            id: true, name: true, slug: true, description: true,
            category: true, location: true, bannerUrl: true, logoUrl: true,
            totalSales: true, active: true,
            _count: { select: { products: { where: { active: true } } } }
          }
        },
        _count: { select: { sellerOrders: true, reviewsReceived: true } }
      }
    });
    if (!user) return notFound(res, 'Utilizador não encontrado.');

    let myVote = null;
    if (req.user?.id) {
      const vote = await prisma.sellerThumbVote.findUnique({
        where: { voterId_sellerId: { voterId: req.user.id, sellerId: req.params.id } }
      });
      myVote = vote ? vote.vote.toLowerCase() : null;
    }

    return ok(res, { user, myVote });
  } catch (err) {
    logger.error(`[Users.publicProfile] ${err.message}`);
    return serverError(res);
  }
};

// ─── POST /api/users/:id/thumb ─────────────────────────────────────
// Voto 👍/👎 de um comprador na reputação de um vendedor. Um voto por
// comprador — votar de novo com o mesmo sentido remove o voto (toggle),
// votar com o sentido oposto troca-o.
const sendThumb = async (req, res) => {
  try {
    const sellerId = req.params.id;
    const { thumb } = req.body;
    if (!['up', 'down'].includes(thumb)) return badRequest(res, 'Voto inválido.');
    if (sellerId === req.user.id) return badRequest(res, 'Não pode votar em si próprio.');

    // Só faz sentido votar em vendedores (com um Bazar) — antes disto
    // qualquer utilizador podia receber thumbs up/down (compradores,
    // admins, revendedores sem loja).
    const seller = await prisma.user.findUnique({
      where: { id: sellerId },
      select: { id: true, role: true, bazar: { select: { id: true } } }
    });
    if (!seller) return notFound(res, 'Utilizador não encontrado.');
    // Conta única: vota-se em qualquer pessoa que tenha loja, seja qual for o papel.
    if (!seller.bazar) {
      return badRequest(res, 'Só é possível votar em vendedores com loja activa.');
    }

    const vote = thumb === 'up' ? 'UP' : 'DOWN';
    let myVote = vote.toLowerCase();
    let result;

    // Voto + contadores agregados no User têm de mudar juntos — antes
    // corriam como chamadas separadas fora de transacção, o que podia
    // deixar SellerThumbVote e User.thumbsUp/thumbsDown dessincronizados
    // sob pedidos concorrentes.
    await prisma.$transaction(async (tx) => {
      const existing = await tx.sellerThumbVote.findUnique({
        where: { voterId_sellerId: { voterId: req.user.id, sellerId } }
      });

      const inc = { thumbsUp: 0, thumbsDown: 0 };

      if (!existing) {
        await tx.sellerThumbVote.create({ data: { voterId: req.user.id, sellerId, vote } });
        inc[vote === 'UP' ? 'thumbsUp' : 'thumbsDown'] = 1;
      } else if (existing.vote === vote) {
        await tx.sellerThumbVote.delete({ where: { id: existing.id } });
        inc[vote === 'UP' ? 'thumbsUp' : 'thumbsDown'] = -1;
        myVote = null;
      } else {
        await tx.sellerThumbVote.update({ where: { id: existing.id }, data: { vote } });
        inc[existing.vote === 'UP' ? 'thumbsUp' : 'thumbsDown'] = -1;
        inc[vote === 'UP' ? 'thumbsUp' : 'thumbsDown'] = 1;
      }

      result = await tx.user.update({
        where: { id: sellerId },
        data: { thumbsUp: { increment: inc.thumbsUp }, thumbsDown: { increment: inc.thumbsDown } },
        select: { thumbsUp: true, thumbsDown: true }
      });
    });

    return ok(res, { thumbsUp: result.thumbsUp, thumbsDown: result.thumbsDown, myVote });
  } catch (err) {
    logger.error(`[Users.sendThumb] ${err.message}`);
    return serverError(res);
  }
};

// ─── DELETE /api/users/me ─────────────────────────────────────────
const deleteAccount = async (req, res) => {
  const userId = req.user.id;
  try {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return notFound(res, 'Utilizador não encontrado.');
    if (user.role === 'ADMIN') return badRequest(res, 'Contas de administrador não podem ser eliminadas por aqui.');

    // Acção irreversível: um access token roubado (válido ~15 min) não deve bastar para apagar a
    // conta. Contas com palavra-passe têm de a confirmar; contas só de login social não têm
    // palavra-passe, por isso mantêm o comportamento anterior.
    if (user.passwordHash) {
      const confirmPw = req.body && req.body.password;
      if (typeof confirmPw !== 'string' || !confirmPw) {
        return res.status(400).json({ success: false, code: 'PASSWORD_REQUIRED', message: 'Confirme a sua palavra-passe para eliminar a conta.' });
      }
      if (!(await bcrypt.compare(confirmPw, user.passwordHash))) {
        return badRequest(res, 'Palavra-passe incorrecta.');
      }
    }

    // Dinheiro e compromissos com outras pessoas resolvem-se antes de sair.
    const falta = await impedimentos(prisma, userId);
    if (falta.length) {
      return res.status(409).json({ success: false, code: 'ACCOUNT_HAS_PENDING', message: `Antes de eliminar a conta: ${falta.map((x) => x.message).join(' ')}`, blockers: falta });
    }

    // Lógica de limpeza partilhada com o admin (adminController.deleteUser)
    // — ver accountDeletionService para o porquê.
    await prisma.$transaction((tx) => deleteUserData(tx, userId));

    logger.info(`[Account] Deleted by self: ${user.email} (${user.role})`);
    const isProd = process.env.NODE_ENV === 'production';
    res.clearCookie('refreshToken', { httpOnly: true, secure: isProd, sameSite: isProd ? 'none' : 'lax' });
    return ok(res, {}, 'Conta eliminada com sucesso.');
  } catch (err) {
    logger.error(`[Users.deleteAccount] ${err.message}`);
    return serverError(res, 'Não foi possível eliminar a conta. Tente novamente.');
  }
};

// ─── PUT /api/users/me/onboarding ──────────────────────────────────
// Guarda as respostas do formulário curto mostrado logo após o registo.
// Se a pessoa disser que quer vender, promovemos a conta de BUYER para
// SELLER aqui mesmo — é o único lugar hoje que faz essa promoção, já
// que o registo deixou de perguntar "tipo de conta" antecipadamente.
const onboarding = async (req, res) => {
  try {
    const { intent, hasPhysicalStore, referralSource, accountType, province } = req.body;
    if (intent && !['BUY', 'SELL'].includes(intent)) {
      return badRequest(res, 'Intenção inválida.');
    }

    const data = { onboardedAt: new Date() };
    if (accountType) data.accountType = sanitize(String(accountType)).slice(0, 60);
    if (province) data.province = sanitize(String(province)).slice(0, 40);
    if (typeof hasPhysicalStore === 'boolean') data.hasPhysicalStore = hasPhysicalStore;
    if (referralSource) data.referralSource = sanitize(String(referralSource)).slice(0, 60);

    // Só promove BUYER -> SELLER. Nunca reduz ou altera REVENDEDOR/ADMIN
    // (ex: se por algum motivo esta rota for chamada duas vezes, ou por
    // uma conta que já não é BUYER).
    // Conta única: contas antigas ainda como BUYER passam a SELLER aqui,
    // qualquer que seja a intenção declarada (comprar e vender nunca se excluem).
    if (req.user.role === 'BUYER') {
      data.role = 'SELLER';
    }

    const user = await prisma.user.update({
      where: { id: req.user.id },
      data,
      select: {
        id: true, name: true, email: true, role: true, avatarUrl: true,
        hasPhysicalStore: true, referralSource: true, onboardedAt: true
      }
    });

    return ok(res, { user }, 'Preferências guardadas.');
  } catch (err) {
    logger.error(`[Users.onboarding] ${err.message}`);
    return serverError(res);
  }
};

// ─── POST /api/users/me/request-verification ──────────────────────
// Pedido de verificação de vendedor. Não verifica automaticamente —
// só marca a data do pedido para entrar na fila do admin. Contas
// Premium aparecem primeiro nessa fila (ver adminController.listUsers).
const requestVerification = async (req, res) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!user) return notFound(res);
    if (user.verifiedSeller) return badRequest(res, 'A sua conta já está verificada.');
    if (user.verificationRequestedAt) {
      const daysSince = (Date.now() - new Date(user.verificationRequestedAt).getTime()) / 86400000;
      if (daysSince < 7) return badRequest(res, 'Já tem um pedido de verificação em análise. Aguarde a resposta da equipa Bazares.');
    }

    await prisma.user.update({ where: { id: user.id }, data: { verificationRequestedAt: new Date() } });
    logger.info(`[Users.requestVerification] ${user.email} pediu verificação${user.isPremium ? ' (Premium — prioridade)' : ''}.`);
    return ok(res, {}, 'Pedido enviado! A equipa Bazares vai rever a sua conta em breve.');
  } catch (err) {
    logger.error(`[Users.requestVerification] ${err.message}`);
    return serverError(res);
  }
};

// ─── GET /api/users/search/mentions?q= ────────────────────────────
// Autocomplete usado no editor de menções ("@") em comentários e
// publicações — devolve o mínimo necessário para a lista (avatar,
// nome, username), a começar por correspondências no início do
// username (mais relevantes) antes de correspondências no meio.
const searchMentionable = async (req, res) => {
  try {
    const q = String(req.query.q || '').trim().toLowerCase().replace(/^@/, '');
    if (q.length < 1) return ok(res, { users: [] });

    const users = await prisma.user.findMany({
      where: {
        active: true,
        username: { not: null, contains: q, mode: 'insensitive' }
      },
      select: { id: true, name: true, username: true, avatarUrl: true, isPremium: true, verifiedSeller: true },
      take: 20
    });

    users.sort((a, b) => {
      const aStarts = a.username.toLowerCase().startsWith(q) ? 0 : 1;
      const bStarts = b.username.toLowerCase().startsWith(q) ? 0 : 1;
      if (aStarts !== bStarts) return aStarts - bStarts;
      return a.username.length - b.username.length;
    });

    return ok(res, { users: users.slice(0, 8) });
  } catch (err) {
    logger.error(`[Users.searchMentionable] ${err.message}`);
    return serverError(res);
  }
};

// ─── GET /api/users/presence?ids=a,b,c ─────────────────────────────
// Estado "online agora" em lote — usado para o pontinho verde em
// listas (conversas, cartões de loja). Antes disto o pontinho era só
// decoração estática (sempre verde, para toda a gente, mesmo offline
// há dias) — não existia nenhuma leitura real do estado de presença
// guardado no socket.
const getPresence = async (req, res) => {
  try {
    const ids = String(req.query.ids || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 100);
    const { isOnline } = require('../sockets/chatSocket');
    const online = {};
    ids.forEach(id => { online[id] = isOnline(id); });
    return ok(res, { online });
  } catch (err) {
    logger.error(`[User.getPresence] ${err.message}`);
    return serverError(res);
  }
};

// ─── GET /api/users/username/:username ─────────────────────────────
// Resolve uma @menção: devolve o mínimo público (nome, foto, loja se tiver). 404 se não existir,
// estiver suspenso ou houver bloqueio entre os dois (não revela que a conta existe).
const byUsername = async (req, res) => {
  try {
    const username = String(req.params.username || '').replace(/^@/, '').trim().toLowerCase();
    if (!/^[a-z0-9_.]{2,30}$/.test(username)) return notFound(res, 'Utilizador não encontrado.');
    const user = await prisma.user.findFirst({
      where: { username, active: true },
      select: {
        id: true, name: true, username: true, avatarUrl: true, isPremium: true, verifiedSeller: true,
        bazar: { select: { id: true, name: true, slug: true, logoUrl: true, active: true } }
      }
    });
    if (!user) return notFound(res, 'Utilizador não encontrado.');
    if (req.user?.id && req.user.id !== user.id) {
      const hidden = await blockSvc.getHiddenUserIdsSafe(req.user.id);
      if (hidden.has(user.id)) return notFound(res, 'Utilizador não encontrado.');
    }
    const out = { ...user, bazar: user.bazar && user.bazar.active ? user.bazar : null };
    return ok(res, { user: out });
  } catch (err) {
    logger.error(`[Users.byUsername] ${err.message}`);
    return serverError(res);
  }
};

module.exports = {
  byUsername, myStats, updateProfile, updateCover, changePassword, publicProfile, sendThumb, deleteAccount, onboarding, requestVerification, searchMentionable, getPresence };

