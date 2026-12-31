'use strict';
const prisma = require('../config/database');
const blockSvc = require('../services/blockService');
const notifSvc = require('../services/notificationService');
const logger = require('../utils/logger');
const { ok, badRequest, notFound, forbidden, serverError } = require('../utils/response');

const seguro = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (err) { logger.error(`[UserFollow] ${err.message}`); serverError(res); }
};
const estado = async (eu, id) => {
  const [followers, meu] = await Promise.all([
    prisma.userFollow.count({ where: { followingId: id, follower: { active: true } } }),
    eu ? prisma.userFollow.findUnique({ where: { followerId_followingId: { followerId: eu, followingId: id } } }) : null,
  ]);
  return { following: !!meu, followers };
};

const status = seguro(async (req, res) => ok(res, await estado(req.user?.id, req.params.id)));

const follow = seguro(async (req, res) => {
  const eu = req.user.id, id = req.params.id;
  if (eu === id) return badRequest(res, 'Não pode seguir a sua própria conta.');
  if (!(await prisma.user.findFirst({ where: { id, active: true }, select: { id: true } }))) return notFound(res, 'Utilizador não encontrado.');
  if (await blockSvc.isBlockedEither(eu, id)) return forbidden(res, 'Não é possível seguir este utilizador.');
  const r = await prisma.userFollow.createMany({ data: [{ followerId: eu, followingId: id }], skipDuplicates: true });
  if (r.count) Promise.resolve(notifSvc.newPersonFollower(id, req.user.name, eu)).catch(() => {});
  return ok(res, await estado(eu, id));
});

const unfollow = seguro(async (req, res) => {
  await prisma.userFollow.deleteMany({ where: { followerId: req.user.id, followingId: req.params.id } });
  return ok(res, await estado(req.user.id, req.params.id));
});

module.exports = { status, follow, unfollow };
