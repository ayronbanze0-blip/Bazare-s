'use strict';

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const compression = require('compression');
const cookieParser = require('cookie-parser');
const morgan = require('morgan');

const routes = require('./routes');
const { notFoundHandler, errorHandler } = require('./middleware/errorHandler');
const { apiLimiter } = require('./middleware/rateLimiter');
const requestId = require('./middleware/requestId');
const { redactUrl } = require('./utils/redact');
const logger = require('./utils/logger');
const Sentry = require('./config/sentry');

const app = express();

// ─── Request ID (tem de ser o 1º middleware — tudo o resto usa req.id) ──
app.use(requestId);

// ─── Security Headers (Helmet + CSP) ─────────────────────────────
const frontendOrigins = (process.env.FRONTEND_URL || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      imgSrc: ["'self'", 'data:', 'https://res.cloudinary.com', 'https://via.placeholder.com'],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      connectSrc: ["'self'", ...frontendOrigins]
    }
  },
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  hsts: { maxAge: 31536000, includeSubDomains: true },
  referrerPolicy: { policy: 'no-referrer' }
}));

// ─── CORS ─────────────────────────────────────────────────────────
// IMPORTANT: credentials:true cannot be combined with origin:'*' — browsers
// reject that combination outright, which would silently break the
// httpOnly refresh-token cookie (and therefore login) in production.
// We build an explicit allow-list instead, falling back to permissive
// CORS WITHOUT credentials only when no FRONTEND_URL is configured
// (e.g. quick local testing), so misconfiguration fails safely rather
// than fails open.
// ─── CORS ─────────────────────────────────────────────────────────
const allowedOrigins = (process.env.FRONTEND_URL || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

app.use(cors({
  origin: (origin, callback) => {
    // 1. Sempre permite requisições sem origem (curl, postman, robô do Railway)
    if (!origin) return callback(null, true);
    
    // 2. Se não houver FRONTEND_URL definida, abre para testes locais
    if (allowedOrigins.length === 0) return callback(null, true);
    
    // 3. Se a origem do navegador estiver na lista autorizada
    if (allowedOrigins.includes(origin)) return callback(null, true);
    
    // 4. Só em development/test EXPLÍCITOS. Antes, qualquer NODE_ENV diferente de 'production'
    //    (incluindo esquecido/errado no painel) aceitava QUALQUER origem com credenciais.
    if (['development', 'test'].includes(process.env.NODE_ENV)) return callback(null, true);

    logger.warn(`[CORS] Blocked request from unauthorized origin: ${origin}`);
    return callback(new Error('Não autorizado pela política de CORS.'));
  },
  credentials: allowedOrigins.length > 0 ? true : false,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
  // 'sentry-trace' e 'baggage' são injetados automaticamente pelo
  // browserTracingIntegration() do Sentry no frontend (ver js/config.js,
  // tracePropagationTargets) em toda chamada feita para esta API. Sem
  // os autorizar aqui, o preflight CORS rejeita-os e o browser bloqueia
  // a chamada real (aparece como "falha de conexão" no frontend, mesmo
  // com o backend saudável) — foi exactamente isto que causou o bug
  // reportado na fusão do frontend.
  // SEM lista fixa de cabeçalhos: o `cors` devolve exactamente os que o browser pediu no preflight
  // (Access-Control-Request-Headers). Com a lista fixa, qualquer cabeçalho novo do frontend
  // (Idempotency-Key, X-Request-Id, X-Requested-With…) fazia o browser cortar o pedido ANTES de
  // chegar ao servidor — a app mostrava "Sem ligação ao servidor" e o Render não registava nada.
  // A origem continua validada acima e a autenticação é por Bearer token, por isso não perde segurança.
  exposedHeaders: ['X-Request-Id'],
  maxAge: 600
}));

// ─── Webhooks (ANTES do express.json — precisam do corpo em bruto) ─
// Montado aqui, antes do body parser global, porque a verificação de
// assinatura HMAC dos webhooks (ex: ZumboPay) exige o Buffer original
// dos bytes recebidos. Se passasse pelo express.json() primeiro, o
// corpo já estaria serializado/re-formatado e a assinatura nunca
// coincidiria byte-a-byte com o cabeçalho enviado pela operadora.
app.use('/webhooks', require('./routes/webhookRoutes'));

// ─── Body Parsing & Compression ──────────────────────────────────
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb', parameterLimit: 200 }));
app.use(cookieParser());
app.use(compression());

// ─── Request Logging ─────────────────────────────────────────────
morgan.token('id', (req) => req.id);
// Nunca escrever tokens/códigos/segredos que venham na query string para os logs de acesso.
morgan.token('safe-url', (req) => redactUrl(req.originalUrl || req.url));
app.use(morgan(
  process.env.NODE_ENV === 'production'
    ? ':id :method :safe-url :status :res[content-length] - :response-time ms'
    : ':id :method :safe-url :status :response-time ms',
  { stream: { write: (msg) => logger.info(msg.trim()) } }
));

// ─── Trust proxy (for correct req.ip behind load balancers) ──────
app.set('trust proxy', 1);

// ─── Rate Limiting (general) ─────────────────────────────────────
// ─── SEO (sitemap.xml, robots.txt) ────────────────────────────────
// Montado na raiz (não em /api) porque são ficheiros que os motores
// de busca esperam encontrar em /sitemap.xml e /robots.txt. O
// domínio da API é diferente do domínio do site — o frontend faz
// proxy destes dois caminhos para aqui via _redirects (ver repo do
// frontend), para que apareçam sob o domínio público correcto.
app.use('/', require('./routes/seoRoutes'));

// Respostas da API nunca ficam em cache de browser/proxy por omissão (dados pessoais, saldos, tokens).
// Um handler que queira cache (ex.: listas públicas) define o seu próprio Cache-Control e prevalece.
app.use('/api', (req, res, next) => {
  if (!res.getHeader('Cache-Control')) res.setHeader('Cache-Control', 'no-store');
  next();
});

app.use('/api', require('./services/adminBot').medir);
app.use('/api', apiLimiter);

// ─── Routes ────────────────────────────────────────────────────────
app.use('/api', routes);

app.get('/', (req, res) => {
  res.json({
    name: 'Bazares API',
    version: '2.0.0',
    status: 'online',
    docs: '/api/health'
  });
});

// ─── Teste manual do Sentry ───────────────────────────────────────
// Visita /sentry-test uma vez para confirmar que o backend está a
// reportar erros. Não precisa de autenticação de propósito — é só
// para verificação rápida, não expõe nenhum dado.
// Só funciona se SENTRY_TEST_TOKEN estiver definido E o pedido o enviar (?token=...). Antes era
// público: qualquer pessoa podia disparar erros em ciclo e esgotar a quota do Sentry.
app.get('/sentry-test', (req, res) => {
  const expected = process.env.SENTRY_TEST_TOKEN;
  const given = String(req.query.token || '');
  const a = Buffer.from(given);
  const b = Buffer.from(expected || '');
  if (!expected || a.length !== b.length || !require('crypto').timingSafeEqual(a, b)) {
    return res.status(404).json({ success: false, message: 'Não encontrado.' });
  }
  throw new Error('Bazares — teste manual do Sentry (backend)');
});

// ─── Sentry — captura automática de erros não tratados nas rotas ──
// Tem de vir DEPOIS de todas as rotas e ANTES do notFoundHandler/
// errorHandler próprios (Sentry SDK v8, API nova — substitui o antigo
// Sentry.Handlers.errorHandler()). O errorHandler.js abaixo continua a
// correr a seguir e continua a ser quem decide a resposta ao cliente;
// isto só garante que o Sentry também vê o erro, mesmo em rotas que
// não passem explicitamente por errorHandler.js.
Sentry.setupExpressErrorHandler(app);

// ─── 404 & Error Handling ─────────────────────────────────────────
app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;
