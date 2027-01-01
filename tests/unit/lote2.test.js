'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { criar, env, servidor, RAIZ } = require('./apoio/memoria');

let api;
const pedir = (...a) => api.pedir(...a);
const base = (extra = {}) => {
  env.avisos = []; env.auditoria = [];
  const pessoa = (id, role = 'USER') => ({ id, name: id, email: `${id}@x.mz`, role, createdAt: new Date(2020, 0, 1), verifiedSeller: false, verificationRequestedAt: null, verificationSuspendedAt: null, active: true });
  env.db = criar({
    user: [pessoa('admin', 'ADMIN'), pessoa('ana'), pessoa('beto'), pessoa('caio')],
    wallet: ['admin', 'ana', 'beto', 'caio'].map((u) => ({ id: `w-${u}`, userId: u, balance: u === 'admin' ? 0 : 5000 })),
    businessProfile: [{ ownerId: 'ana', nome: 'Ana Lda' }],
    ...extra,
  });
};
const saldo = (u) => env.db.t.wallet.find((w) => w.userId === u).balance;
const total = () => env.db.t.wallet.reduce((s, w) => s + w.balance, 0);
const ligar = (key, value) => env.db.platformSetting.upsert({ where: { key }, create: { key, value }, update: { value } });

test.before(async () => {
  api = await servidor({ '/service-requests': 'serviceRequestRoutes', '/ads': 'adRoutes', '/boosts': 'boostRoutes', '/jobs': 'jobRoutes', '/learn': 'learnRoutes', '/verification': 'verificationRoutes', '/soko-verification': 'sokoVerificationRoutes', '/prices': 'priceRoutes', '/pro': 'proRoutes', '/business': 'businessRoutes' });
});
test.after(() => api.fechar());

test('preços: só o admin muda, com limites, e o preço novo é o cobrado', async () => {
  base();
  assert.equal((await pedir('ana', 'PUT', '/prices/admin', { chave: 'pro', valor: 1 })).status, 403);
  assert.equal((await pedir('admin', 'PUT', '/prices/admin', { chave: 'pro', valor: 0 })).status, 400);
  assert.equal((await pedir('admin', 'PUT', '/prices/admin', { chave: '__proto__', valor: 5 })).status, 400);
  assert.equal((await pedir('admin', 'PUT', '/prices/admin', { chave: 'pro', valor: 700 })).status, 200);
  assert.equal((await pedir('ana', 'GET', '/pro/me')).data.price, 700);
  assert.equal((await pedir('ana', 'POST', '/pro/subscribe', { pedidoId: 'a', preco: 500 })).status, 409);
  assert.equal(saldo('ana'), 5000);
  assert.equal((await pedir('ana', 'POST', '/pro/subscribe', { pedidoId: 'a', preco: 700 })).status, 200);
  assert.equal(saldo('ana'), 4300);
  assert.equal(env.auditoria.filter((a) => a.action === 'PRICE_UPDATE').length, 1);
  const h = (await pedir('ana', 'GET', '/prices/history')).data.pagamentos;
  assert.deepEqual(h.map((x) => [x.type, x.amount]), [['DEBITO_PRO', 700]]);
  assert.deepEqual((await pedir('beto', 'GET', '/prices/history')).data.pagamentos, []);
});

test('verificação: suspender retira o selo, impede nova compra e repor devolve-o', async () => {
  base();
  env.db.t.user.find((u) => u.id === 'ana').verifiedSeller = true;
  assert.equal((await pedir('beto', 'POST', '/verification/ana/suspend', { reason: 'abuso' })).status, 403);
  assert.equal((await pedir('admin', 'POST', '/verification/ana/suspend', { reason: '' })).status, 400);
  assert.equal((await pedir('admin', 'POST', '/verification/ana/suspend', { reason: 'Documento falso' })).status, 200);
  const me = (await pedir('ana', 'GET', '/verification/me')).data;
  assert.equal(me.estado, 'SUSPENSA'); assert.equal(me.motivo, 'Documento falso'); assert.equal(me.verified, false);
  assert.equal((await pedir('ana', 'POST', '/verification', {})).status, 400);
  assert.equal(saldo('ana'), 5000);
  assert.equal((await pedir('ana', 'GET', '/soko-verification/me')).data.estado, 'SUSPENSO');
  assert.equal((await pedir('admin', 'POST', '/verification/ana/restore')).status, 200);
  assert.equal((await pedir('ana', 'GET', '/verification/me')).data.estado, 'VERIFICADA');
  assert.deepEqual(env.auditoria.map((a) => a.action), ['VERIFICATION_SUSPEND', 'VERIFICATION_RESTORE']);
});

test('selo: estados de validade', async () => {
  base();
  const u = env.db.t.user.find((x) => x.id === 'ana'); u.verifiedSeller = true;
  const estado = async (d) => { u.sokoVerifiedUntil = d; return (await pedir('ana', 'GET', '/soko-verification/me')).data.estado; };
  assert.equal(await estado(null), 'SEM_SELO');
  assert.equal(await estado(new Date(Date.now() + 20 * 864e5)), 'ACTIVO');
  assert.equal(await estado(new Date(Date.now() + 2 * 864e5)), 'A_EXPIRAR');
  assert.equal(await estado(new Date(Date.now() - 864e5)), 'EXPIRADO');
});

const pedidoServico = () => base({
  service: [{ id: 's1', sellerId: 'ana', price: 1000, name: 'Pintura', active: true }],
  serviceRequest: [{ id: 'r1', serviceId: 's1', clientId: 'beto', providerId: 'ana', kind: 'RESERVA', status: 'PENDENTE', date: new Date(Date.now() + 864e5), note: 'sala', price: null, payStatus: null, paidAmount: 0, feeAmount: 0 }],
});
const confirmado = async () => { pedidoServico(); await ligar('servicosPagamento', 1); await pedir('ana', 'PATCH', '/service-requests/r1', { action: 'confirmar' }); };

test('serviços: pagamento desligado por omissão', async () => {
  pedidoServico();
  await pedir('ana', 'PATCH', '/service-requests/r1', { action: 'confirmar' });
  const r = await pedir('beto', 'POST', '/service-requests/r1/pay', {});
  assert.equal(r.status, 409); assert.equal(saldo('beto'), 5000);
});

test('serviços: paga, fica retido, não paga duas vezes e o cliente liberta', async () => {
  await confirmado();
  assert.equal((await pedir('caio', 'POST', '/service-requests/r1/pay', {})).status, 409);
  assert.equal((await pedir('beto', 'POST', '/service-requests/r1/pay', { preco: 900 })).status, 409);
  assert.equal((await pedir('beto', 'POST', '/service-requests/r1/pay', { preco: 1000 })).status, 200);
  assert.equal((await pedir('beto', 'POST', '/service-requests/r1/pay', {})).status, 409);
  assert.deepEqual([saldo('beto'), saldo('admin'), saldo('ana')], [4000, 1000, 5000]);
  assert.equal((await pedir('ana', 'POST', '/service-requests/r1/release')).status, 409, 'o prestador não liberta');
  assert.equal((await pedir('beto', 'POST', '/service-requests/r1/release')).status, 200);
  assert.equal((await pedir('beto', 'POST', '/service-requests/r1/release')).status, 409);
  assert.deepEqual([saldo('beto'), saldo('admin'), saldo('ana')], [4000, 60, 5940]);
  assert.equal(total(), 15000);
  const meu = (await pedir('ana', 'GET', '/service-requests/mine')).data;
  assert.deepEqual(meu.rendimentos, { recebido: 940, retido: 0 });
});

test('serviços: cancelar antes da hora devolve tudo; depois da hora só contestando', async () => {
  await confirmado(); await pedir('beto', 'POST', '/service-requests/r1/pay', {});
  assert.equal((await pedir('beto', 'PATCH', '/service-requests/r1', { action: 'cancelar' })).status, 200);
  assert.deepEqual([saldo('beto'), saldo('admin')], [5000, 0]);

  await confirmado(); await pedir('beto', 'POST', '/service-requests/r1/pay', {});
  env.db.t.serviceRequest[0].date = new Date(Date.now() - 1000);
  assert.equal((await pedir('beto', 'PATCH', '/service-requests/r1', { action: 'cancelar' })).status, 409);
  assert.equal((await pedir('beto', 'POST', '/service-requests/r1/dispute', { reason: 'O prestador não apareceu' })).status, 200);
  assert.equal((await pedir('beto', 'POST', '/service-requests/r1/release')).status, 409);
  assert.equal((await pedir('ana', 'POST', '/service-requests/r1/resolve', { toProvider: true })).status, 403);
  assert.equal((await pedir('admin', 'POST', '/service-requests/r1/resolve', { toProvider: false })).status, 200);
  assert.deepEqual([saldo('beto'), saldo('admin'), saldo('ana')], [5000, 0, 5000]);
});

test('serviços: sem resposta do cliente, o prestador recebe depois do prazo', async () => {
  await confirmado(); await pedir('beto', 'POST', '/service-requests/r1/pay', {});
  await pedir('ana', 'PATCH', '/service-requests/r1', { action: 'concluir' });
  const pay = require(`${RAIZ}/services/servicePayService`);
  await pay.libertarVencidos(); assert.equal(saldo('ana'), 5000);
  env.db.t.serviceRequest[0].concludedAt = new Date(Date.now() - 8 * 864e5);
  await pay.libertarVencidos(); await pay.libertarVencidos();
  assert.deepEqual([saldo('ana'), saldo('admin')], [5940, 60]);
});

const anuncio = (extra) => ({ pedidoId: 'p1', title: 'T', text: 'Texto', link: 'https://x.mz', days: 3, ...extra });
const aprovar = async () => { const c = env.db.t.adCampaign.at(-1); await pedir('admin', 'POST', `/ads/${c.id}/review`, { approve: true }); return c.id; };
const campanha = () => env.db.t.adCampaign[0];

test('ads: CPC desligado sem preço; com preço cobra só cliques válidos e devolve o resto', async () => {
  base();
  assert.equal((await pedir('ana', 'POST', '/ads', anuncio({ billing: 'CPC', budget: 100 }))).status, 400);
  await ligar('adsClique', 20);
  assert.equal((await pedir('ana', 'POST', '/ads', anuncio({ billing: 'CPC', budget: 100, dailyBudget: 40 }))).status, 201);
  assert.equal(saldo('ana'), 4900);
  const id = await aprovar();
  const { ad } = (await pedir('beto', 'GET', '/ads/serve')).data;
  assert.equal(ad.id, id);
  await pedir('beto', 'POST', `/ads/${id}/click`, {});                     // sem prova
  await pedir('ana', 'POST', `/ads/${id}/click`, { token: ad.token });      // dono
  await pedir('beto', 'POST', `/ads/${id}/click`, { token: ad.token }, 'curl/8'); // robô
  assert.equal(campanha().spent, 0); assert.equal(campanha().invalidClicks, 3);
  await pedir('beto', 'POST', `/ads/${id}/click`, { token: ad.token });
  await pedir('beto', 'POST', `/ads/${id}/click`, { token: ad.token });     // repetido
  assert.equal(campanha().spent, 20); assert.equal(campanha().clicks, 1);
  assert.equal((await pedir('ana', 'POST', `/ads/${id}/stop`)).data.devolvido, 80);
  assert.equal((await pedir('ana', 'POST', `/ads/${id}/stop`)).status, 400);
  assert.deepEqual([saldo('ana'), saldo('admin')], [4980, 20]);
  const recibo = (await pedir('ana', 'GET', `/ads/${id}/receipt`)).data.recibo;
  assert.equal(recibo.cliques, 1);
  assert.equal((await pedir('beto', 'GET', `/ads/${id}/receipt`)).status, 400);
});

test('ads: CPM gasta até ao orçamento e termina; o diário trava o dia', async () => {
  base(); await ligar('adsMil', 10000); // 10 MT por visualização, para o teste
  await pedir('ana', 'POST', '/ads', anuncio({ billing: 'CPM', budget: 50, dailyBudget: 20 }));
  await aprovar();
  const ads = require(`${RAIZ}/services/adService`);
  assert.equal(await ads.cobrar({ ...campanha() }, 10), true); await ads.contarDia(campanha().id, 'views', 10);
  assert.equal(await ads.cobrar({ ...campanha() }, 10), true); await ads.contarDia(campanha().id, 'views', 10);
  assert.equal(await ads.cobrar({ ...campanha() }, 10), false, 'orçamento do dia esgotado');
  env.db.t.adDaily = [];
  for (let i = 0; i < 3; i++) assert.equal(await ads.cobrar({ ...campanha() }, 10), true);
  assert.equal(campanha().status, 'TERMINADA');
  assert.equal(await ads.cobrar({ ...campanha() }, 10), false);
  assert.deepEqual([saldo('ana'), saldo('admin')], [4950, 50]);
});

test('ads: campanha no fim do prazo devolve o que sobrou; limite mensal trava a compra', async () => {
  base(); await ligar('adsClique', 20);
  await pedir('ana', 'POST', '/ads', anuncio({ billing: 'CPC', budget: 100 }));
  await aprovar();
  campanha().endsAt = new Date(Date.now() - 1000);
  await pedir('ana', 'GET', '/ads');
  assert.deepEqual([campanha().status, saldo('ana'), saldo('admin')], ['TERMINADA', 5000, 0]);
  assert.equal((await pedir('ana', 'PUT', '/ads/account', { monthlyLimit: 500 })).status, 200);
  assert.equal((await pedir('ana', 'POST', '/ads', anuncio({ pedidoId: 'p2', days: 3 }))).status, 400);
  assert.equal(saldo('ana'), 5000);
  assert.equal((await pedir('ana', 'POST', '/ads', anuncio({ pedidoId: 'p3', days: 1 }))).status, 201);
  assert.equal(saldo('ana'), 4800);
});

test('promote: preço da tabela, objectivo e métricas reais', async () => {
  base({ product: [{ id: 'p1', sellerId: 'ana', name: 'Sapato', active: true, moderationStatus: 'APPROVED', views: 10 }], orderItem: [], order: [] });
  await ligar('promote3', 90);
  assert.equal((await pedir('ana', 'POST', '/boosts', { productId: 'p1', days: 3, pedidoId: 'x', preco: 90, objective: 'ENCOMENDAS' })).status, 201);
  assert.equal(saldo('ana'), 4910);
  assert.deepEqual(env.avisos.filter((a) => a.userId === 'ana').map((a) => [a.title, a.email]), [['Promoção activa', true]], 'aviso de activação, com e-mail');
  env.db.t.product[0].views = 25;
  env.db.t.order.push({ id: 'o1', status: 'PENDENTE', createdAt: new Date() });
  env.db.t.orderItem.push({ id: 'i1', orderId: 'o1', productId: 'p1' });
  const r = (await pedir('ana', 'GET', '/boosts')).data;
  assert.equal(r.precos.produto[3], 90);
  assert.deepEqual([r.boosts[0].views, r.boosts[0].orders, r.boosts[0].objective], [15, 1, 'ENCOMENDAS']);
});

test('vagas: rascunho não aparece, publica-se depois e conta visitas', async () => {
  base();
  const r = await pedir('ana', 'POST', '/jobs', { draft: true, pedidoId: 'd1', title: 'Caixa' });
  assert.equal(r.status, 201);
  const id = r.data.id;
  assert.equal((await pedir('beto', 'GET', '/jobs')).data.jobs.length, 0);
  assert.equal((await pedir('beto', 'PUT', `/jobs/drafts/${id}`, { publish: true })).status, 404);
  assert.equal((await pedir('ana', 'PUT', `/jobs/drafts/${id}`, { publish: true, title: 'Caixa' })).status, 400);
  const completa = { publish: true, title: 'Caixa', description: 'Atendimento', zone: 'Maputo', contract: 'Efectivo', publishAs: 'empresa:ana' };
  assert.equal((await pedir('ana', 'PUT', `/jobs/drafts/${id}`, completa)).status, 200);
  const job = env.db.t.job[0];
  assert.deepEqual([job.status, job.company, job.companyId], ['ACTIVA', 'Ana Lda', 'ana']);
  await pedir('ana', 'POST', `/jobs/${id}/view`);
  await pedir('beto', 'POST', `/jobs/${id}/view`);
  await pedir('beto', 'POST', `/jobs/${id}/view`);
  assert.equal(env.db.t.job[0].views, 1);
});

test('empresa: mudar o nome actualiza o que foi publicado com o id dela', async () => {
  base({ service: [{ id: 's1', companyId: 'ana', publisherName: 'Ana Lda' }], job: [{ id: 'j1', companyId: 'ana', company: 'Ana Lda' }] });
  assert.equal((await pedir('ana', 'PUT', '/business/me', { nome: 'Nova Ana' })).status, 200);
  assert.equal(env.db.t.service[0].publisherName, 'Nova Ana');
  assert.equal(env.db.t.job[0].company, 'Nova Ana');
});

test('learn: análise só dos meus itens', async () => {
  base({ learnItem: [{ id: 'l1', sellerId: 'ana', title: 'Excel', active: true }], learnPurchase: [
    { id: 'c1', itemId: 'l1', price: 100, fee: 6, progress: 100, createdAt: new Date() },
    { id: 'c2', itemId: 'l1', price: 100, fee: 6, progress: 0, createdAt: new Date(Date.now() - 60 * 864e5) },
  ] });
  const [x] = (await pedir('ana', 'GET', '/learn/analytics')).data.items;
  assert.deepEqual([x.sales, x.sales30, x.gross, x.fees, x.net, x.avgProgress, x.completed], [2, 1, 200, 12, 188, 50, 1]);
  assert.deepEqual((await pedir('beto', 'GET', '/learn/analytics')).data.items, []);
});

test('comunidades: publicar como empresa grava nome e id; identidade alheia é recusada; pendente mantém', async () => {
  base({ community: [{ id: 'g', slug: 'g', ownerId: 'admin', requirePostApproval: false, privacy: 'PUBLIC' }], communityMember: ['ana', 'beto'].map((u) => ({ id: u, communityId: 'g', userId: u, role: 'MEMBER' })) });
  const ctrl = require(`${RAIZ}/controllers/communityController`);
  const chamar = async (fn, user, body, params = {}) => {
    const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    await ctrl[fn]({ user: { id: user, name: user, role: user === 'admin' ? 'ADMIN' : 'USER' }, params: { idOrSlug: 'g', ...params }, body, query: {} }, res);
    return res;
  };
  assert.equal((await chamar('createPost', 'beto', { text: 'olá', publishAs: 'empresa:ana' })).code, 400);
  assert.equal((env.db.t.communityPost || []).length, 0);
  assert.equal((await chamar('createPost', 'ana', { text: 'olá', publishAs: 'empresa:ana' })).code, 201);
  assert.deepEqual([env.db.t.communityPost[0].publisherName, env.db.t.communityPost[0].companyId, env.db.t.communityPost[0].authorId], ['Ana Lda', 'ana', 'ana']);
  env.db.t.community[0].requirePostApproval = true;
  assert.equal((await chamar('createPost', 'ana', { text: 'dois', publishAs: 'empresa:ana' })).body.data.pending, true);
  await chamar('reviewPending', 'admin', {}, { pendingId: env.db.t.communityPendingPost[0].id, accao: 'approve' });
  assert.equal(env.db.t.communityPost[1].publisherName, 'Ana Lda');
  const mw = require(`${RAIZ}/middleware/publisher`);
  let saida; const res = { json: (b) => { saida = b; } };
  mw({}, res, () => {});
  res.json({ post: { communityId: 'g', publisherName: 'Ana Lda', authorId: 'ana', author: { id: 'ana', name: 'ana', avatarUrl: 'x' } } });
  assert.deepEqual(saida.post.author, { id: null, name: 'Ana Lda', avatarUrl: null });
});

test('premium: o preço do admin é o cobrado e o plano pedido fica gravado', async () => {
  base();
  const ctl = require(require('path').join(RAIZ, 'controllers/premiumController'));
  const chamar = async (fn, body) => {
    const r = { status: 200 };
    const res = { status(s) { r.status = s; return res; }, json(j) { Object.assign(r, { corpo: j }); return res; } };
    await ctl[fn]({ body, user: { id: 'ana' } }, res);
    return r;
  };
  await ligar('premium', 300);
  const me = (await chamar('myStatus', {})).corpo.data;
  assert.deepEqual([me.price, me.annualPrice], [300, 3000]);
  assert.equal((await chamar('subscribe', { plan: 'anual', msisdn: '841234567', preco: 5000 })).status, 409);
  assert.equal((await chamar('subscribe', { plan: 'anual', msisdn: '841234567', preco: 3000 })).status, 200);
  const [s] = env.db.t.premiumSubscription;
  assert.deepEqual([s.amount, s.periodDays], [3000, 365]);
  Object.assign(s, { status: 'PAGA', paidAt: new Date() });
  assert.deepEqual((await pedir('ana', 'GET', '/prices/history')).data.pagamentos.map((p) => [p.type, p.amount]), [['PREMIUM', 3000]]);
});
