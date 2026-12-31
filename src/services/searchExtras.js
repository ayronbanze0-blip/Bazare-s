'use strict';
// Pesquisa dos módulos que não são produtos, lojas nem pessoas. Uma fonte que falhe não derruba as outras.
const prisma = require('../config/database');
const logger = require('../utils/logger');
const { semSuspensos } = require('../utils/suspensos');

const TIPOS = ['services', 'jobs', 'events', 'communities', 'businesses'];
const contem = (term, campos) => campos.map((c) => ({ [c]: { contains: term, mode: 'insensitive' } }));

const FONTES = {
  services: async (term, take) => semSuspensos(prisma, await prisma.service.findMany({
    where: { active: true, OR: contem(term, ['name', 'description', 'category', 'zone']) }, orderBy: { createdAt: 'desc' }, take,
    select: { id: true, sellerId: true, name: true, price: true, category: true, zone: true }
  }), 'sellerId'),
  jobs: async (term, take) => semSuspensos(prisma, await prisma.job.findMany({
    where: { status: 'ACTIVA', expiresAt: { gt: new Date() }, OR: contem(term, ['title', 'company', 'description', 'zone']) }, orderBy: { createdAt: 'desc' }, take,
    select: { id: true, employerId: true, title: true, company: true, zone: true }
  }), 'employerId'),
  // Os eventos só se vêem com sessão, como na própria página de eventos.
  events: async (term, take, userId) => !userId ? [] : semSuspensos(prisma, await prisma.event.findMany({
    where: { status: 'APROVADO', startsAt: { gt: new Date() }, OR: contem(term, ['title', 'description', 'place', 'category']) }, orderBy: { startsAt: 'asc' }, take,
    select: { id: true, organizerId: true, title: true, place: true, startsAt: true, price: true }
  }), 'organizerId'),
  communities: (term, take) => prisma.community.findMany({
    where: { privacy: 'PUBLIC', OR: contem(term, ['name', 'description', 'category']) }, orderBy: { createdAt: 'desc' }, take,
    select: { id: true, slug: true, name: true, category: true, coverUrl: true }
  }),
  businesses: async (term, take) => semSuspensos(prisma, await prisma.businessProfile.findMany({
    where: { publico: true, OR: contem(term, ['nome', 'descricao', 'categoria', 'provincia']) }, orderBy: { updatedAt: 'desc' }, take,
    select: { ownerId: true, nome: true, categoria: true, provincia: true, logoUrl: true }
  }), 'ownerId'),
};

// `type`: all | outros (só estes módulos) | um dos TIPOS.
async function extras(term, type, take, userId) {
  const quais = ['all', 'outros'].includes(type) ? TIPOS : TIPOS.filter((t) => t === type);
  const listas = await Promise.all(quais.map((t) => Promise.resolve()
    .then(() => FONTES[t](term, quais.length > 1 ? 5 : take, userId))
    .catch((e) => { logger.warn(`[Search.${t}] ${e.message}`); return []; })));
  return Object.fromEntries(TIPOS.map((t) => [t, listas[quais.indexOf(t)] || []]));
}
module.exports = { extras, TIPOS };
