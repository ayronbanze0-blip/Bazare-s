'use strict';
// Assistente do admin: rotas, erros e testes de carga com dados reais deste processo (zeram a cada deploy).
const ai = require('./aiService');
const prisma = require('../config/database');
const notif = require('./notificationService');

// Alerta: 10 erros 500 em 10 minutos avisam os admins (no máximo uma vez por 30 minutos).
let recentes = [], avisado = 0;
function alertar(rota) {
  const agora = Date.now();
  recentes = [...recentes.filter((x) => agora - x < 6e5), agora];
  if (recentes.length < 10 || agora - avisado < 18e5) return;
  avisado = agora;
  prisma.user.findMany({ where: { role: 'ADMIN' }, select: { id: true } })
    .then((l) => Promise.all(l.map((a) => notif.push(a.id, { type: 'INFO', title: 'Muitos erros no servidor', message: `${recentes.length} erros em 10 minutos, o último em ${rota}`, link: '/admin/assistente' }))))
    .catch(() => {});
}

async function resumo() {
  const gte = new Date(Date.now() - 864e5);
  const [u, o, j] = await Promise.all([prisma.user.count({ where: { createdAt: { gte } } }), prisma.order.count({ where: { createdAt: { gte } } }), prisma.job.count({ where: { createdAt: { gte } } })]);
  return `Últimas 24 horas: ${u} contas novas, ${o} encomendas, ${j} vagas.`;
}
async function pendentes() {
  const [a, e, r, s] = await Promise.all([prisma.adCampaign.count({ where: { status: 'PENDENTE' } }), prisma.event.count({ where: { status: 'PENDENTE' } }), prisma.report.count({ where: { status: 'PENDENTE' } }), prisma.supportTicket.count({ where: { status: 'OPEN' } })]);
  return `Por tratar: ${a} anúncios (/ads), ${e} eventos (/eventos), ${r} denúncias (/admin/denuncias), ${s} pedidos de suporte (/admin/suporte).`;
}
async function saude() {
  const t = Date.now();
  let bd;
  try { await prisma.$queryRaw`SELECT 1`; bd = `responde em ${Date.now() - t} ms`; } catch { bd = 'NÃO responde'; }
  return `Base de dados: ${bd}.\nMemória: ${Math.round(process.memoryUsage().rss / 1048576)} MB.\nLigado há ${Math.round(process.uptime() / 3600 * 10) / 10} horas.`;
}

const desde = new Date();
const rotas = new Map(); // "GET /jobs" -> { n, erros, ms, ultimo }

function medir(req, res, next) {
  if (req.headers['x-carga']) return next();
  const t = Date.now();
  res.on('finish', () => {
    if (!req.route) return;
    const k = `${req.method} ${(req.baseUrl.replace(/^\/api/, '') + req.route.path).replace(/(.)\/$/, '$1')}`;
    const r = rotas.get(k) || { n: 0, erros: 0, ms: 0, ultimo: null };
    r.n++; r.ms += Date.now() - t;
    if (res.statusCode >= 500) { r.erros++; r.ultimo = new Date().toISOString(); alertar(k); }
    rotas.set(k, r);
  });
  next();
}

function todas(router = require('../routes'), base = '') {
  return router.stack.flatMap((l) => {
    if (l.route) return Object.keys(l.route.methods).map((m) => `${m.toUpperCase()} ${(base + l.route.path).replace(/(.)\/$/, '$1')}`);
    if (!l.handle?.stack) return [];
    const p = l.regexp.source.replace('^\\', '').replace('\\/?(?=\\/|$)', '').replace(/\\\//g, '/');
    return todas(l.handle, base + (p === '^' ? '' : p));
  });
}

// Só leitura e com tecto: corre contra o próprio servidor, que é o de produção.
const SEGURAS = ['/jobs', '/products', '/products/featured', '/ads/serve'];
async function carga(caminho, total) {
  const url = `http://127.0.0.1:${process.env.PORT || 3000}/api${caminho}`;
  const tempos = [], estados = {};
  for (let i = 0; i < total; i += 10) {
    await Promise.all(Array.from({ length: Math.min(10, total - i) }, async () => {
      const t = Date.now();
      try {
        const r = await fetch(url, { headers: { 'x-carga': '1' }, signal: AbortSignal.timeout(10000) });
        await r.arrayBuffer(); estados[r.status] = (estados[r.status] || 0) + 1;
      } catch { estados.falhou = (estados.falhou || 0) + 1; }
      tempos.push(Date.now() - t);
    }));
  }
  tempos.sort((a, b) => a - b);
  const p = (q) => tempos[Math.min(tempos.length - 1, Math.floor(tempos.length * q))];
  return `Teste em ${caminho}: ${total} pedidos, 10 em simultâneo.\nMetade respondeu até ${p(0.5)} ms, 95% até ${p(0.95)} ms.\nEstados: ${Object.entries(estados).map(([k, v]) => `${k} × ${v}`).join(', ')}.${estados[429] ? '\nHouve 429: o limitador de pedidos travou o teste, por isso os tempos não medem a capacidade real.' : ''}`;
}

let ocupado = false;
async function responder(pergunta) {
  const t = String(pergunta || '').toLowerCase().slice(0, 800);
  if (/carga|stress/.test(t)) {
    const caminho = [...SEGURAS].sort((a, b) => b.length - a.length).find((c) => t.includes(c)) || '/jobs';
    const total = Math.min(100, Number(t.match(/\b(\d{1,4})\b/)?.[1]) || 50);
    if (ocupado) return 'Já há um teste a correr.';
    ocupado = true;
    try { return await carga(caminho, total); } finally { ocupado = false; }
  }
  if (/resumo|hoje/.test(t)) return resumo();
  if (/pendente|por tratar|aprovar/.test(t)) return pendentes();
  if (/sa[uú]de|base de dados|mem[oó]ria/.test(t)) return saude();
  if (/n[aã]o (s[aã]o )?cham|sem uso|nunca/.test(t)) {
    const sem = todas().filter((r) => !rotas.has(r));
    return `Desde ${desde.toISOString().slice(0, 16)} (UTC), ${sem.length} rotas não foram chamadas. Algumas podem só não ter tido uso ainda.\n${sem.slice(0, 40).join('\n')}${sem.length > 40 ? '\n…' : ''}`;
  }
  const lista = [...rotas].map(([k, r]) => ({ k, ...r, media: Math.round(r.ms / r.n) }));
  const topo = (f, fmt) => lista.sort(f).slice(0, 8).map(fmt).join('\n');
  if (/erro|falh|500/.test(t)) return topo((a, b) => b.erros - a.erros, (r) => (r.erros ? `${r.k}: ${r.erros} erros, o último em ${r.ultimo}` : '')).trim() || 'Sem erros 500 desde o último arranque.';
  if (/lent|demor/.test(t)) return topo((a, b) => b.media - a.media, (r) => `${r.k}: ${r.media} ms em média (${r.n} pedidos)`) || 'Ainda não há pedidos medidos.';
  const dados = topo((a, b) => b.n - a.n, (r) => `${r.k}: ${r.n} pedidos, ${r.erros} erros, ${r.media} ms`);
  const r = await ai.callGemini({ prompt: `És o assistente técnico do admin do Sokofy (Express, Prisma, Next.js). Responde em português, curto. Não inventes dados: usa só estes e diz quando não chegam.\nRotas mais usadas desde o arranque:\n${dados}\n\nPergunta: ${t}` });
  return r.ok ? r.text.trim() : 'A IA não respondeu. Posso mostrar: rotas não chamadas, erros, rotas lentas ou um teste de carga.';
}

// Últimos erros vistos nos telemóveis (só em memória).
const errosApp = [];
const erroApp = (e) => { errosApp.push({ mensagem: String(e.message || '').slice(0, 300), pagina: String(e.page || e.url || '').slice(0, 200), em: new Date() }); if (errosApp.length > 100) errosApp.shift(); };

module.exports = { medir, responder, erroApp };
