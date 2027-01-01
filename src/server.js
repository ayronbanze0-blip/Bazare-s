'use strict';

require('dotenv').config();

// ─── Sentry (TEM de ser o 1º require depois do dotenv — antes de
// './app' e de tudo o resto, para conseguir capturar erros de
// qualquer módulo carregado a seguir) ──────────────────────────────
const Sentry = require('./config/sentry');

const http = require('http');
const { Server } = require('socket.io');
const app = require('./app');
const logger = require('./utils/logger');
const { setupSocket } = require('./sockets/chatSocket');
const notifSvc = require('./services/notificationService');
const auditMw = require('./middleware/audit');
const { scheduleStoryCleanup } = require('./jobs/cleanupExpiredStories');
const { schedulePremiumDowngrade } = require('./jobs/downgradeExpiredPremium');
const { scheduleVideoJobRecovery } = require('./jobs/recoverStuckVideoJobs');
const { scheduleCommerceJobs } = require('./jobs/commerceJobs');
const { scheduleOrderJobs } = require('./jobs/orderJobs');
const { scheduleVerificationJob } = require('./jobs/verificacaoJob');
const { schedulePlanosAFim } = require('./jobs/planosAFimJob');
const { scheduleTempSweeper } = require('./jobs/tempSweeper');
const { scheduleAlertas } = require('./services/extrasService');
const { scheduleLearnRelease } = require('./services/learnService');

const PORT = Number(process.env.PORT) || 3001;
const prisma = require('./config/database');

// ─── Fail fast on missing critical configuration ──────────────────
const REQUIRED_ENV = ['DATABASE_URL', 'JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET'];
const missingEnv = REQUIRED_ENV.filter((key) => !process.env[key]);
if (missingEnv.length > 0) {
  logger.error(`❌ Variáveis de ambiente obrigatórias em falta: ${missingEnv.join(', ')}`);
  logger.error('Configure o ficheiro .env a partir de .env.example antes de arrancar o servidor.');
  process.exit(1);
}
if (process.env.NODE_ENV === 'production' && !process.env.FRONTEND_URL) {
  // Fatal: FRONTEND_URL define as origens permitidas em CORS e Socket.IO. Sem ela o servidor
  // arrancava aberto a qualquer origem (Socket.IO com "*").
  logger.error('❌ FRONTEND_URL não definida em produção — recuso arrancar com CORS/Socket.IO abertos.');
  process.exit(1);
}
if (process.env.NODE_ENV === 'production' && !process.env.ZUMBOPAY_WEBHOOK_SECRET) {
  // O webhook da ZumboPay agora falha-fechado sem este secret (ver
  // zumboPayService.verifyWebhookSignature) — sem ele, NENHUM pagamento
  // por webhook será aceite em produção. Melhor falhar no arranque do
  // que descobrir isto quando um cliente pagar e o Premium/comissão
  // nunca activar.
  logger.error('❌ ZUMBOPAY_WEBHOOK_SECRET não definido em produção — os webhooks de pagamento serão sempre rejeitados.');
  process.exit(1);
}
if (process.env.NODE_ENV === 'production' && (!process.env.ZUMBOPAY_API_KEY || !process.env.ZUMBOPAY_MERCHANT_ID)) {
  // Não é fatal (o resto da plataforma funciona), mas sem estas chaves nenhum carregamento STK push é possível.
  logger.warn('⚠ ZUMBOPAY_API_KEY / ZUMBOPAY_MERCHANT_ID não definidos — carregamentos M-Pesa/e-Mola vão falhar.');
}
if (
  process.env.NODE_ENV === 'production' &&
  (process.env.JWT_ACCESS_SECRET.length < 32 || process.env.JWT_REFRESH_SECRET.length < 32)
) {
  logger.warn('⚠ JWT_ACCESS_SECRET/JWT_REFRESH_SECRET parecem demasiado curtos (<32 chars) para produção.');
}

const server = http.createServer(app);
// O proxy do Render mantém ligações ociosas ~60 s; se o Node fechar antes, o proxy reutiliza uma
// ligação já fechada e devolve 502 esporádicos. keepAlive > proxy e headersTimeout > keepAlive.
server.keepAliveTimeout = 65 * 1000;
server.headersTimeout = 66 * 1000;

// ─── Socket.IO Setup ──────────────────────────────────────────────
const socketAllowedOrigins = (process.env.FRONTEND_URL || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

const getSocketOrigin = () => {
  if (socketAllowedOrigins.length > 0) {
    return socketAllowedOrigins;
  }
  // Sem FRONTEND_URL só se aceita fora de produção (em produção o arranque já foi recusado acima).
  // Nunca "*" — em qualquer outro caso, apenas mesma origem.
  if (['development', 'test'].includes(process.env.NODE_ENV)) return true;
  return false;
};

const io = new Server(server, {
  maxHttpBufferSize: 100 * 1024, // 100 KB por evento (mensagens de chat são texto; antes 1 MB)
  cors: {
    origin: getSocketOrigin(),
    credentials: socketAllowedOrigins.length > 0 ? true : false,
    methods: ["GET", "POST"]
  }
});

setupSocket(io);
app.set('io', io); // Allow controllers to access io via req.app.get('io')
require('./services/realtimeSubscribers').init(io); // eventos do domínio → Socket.IO (order:updated, stock:updated, app:command…)
require('./services/webhookDispatchService').init(); // webhooks dos utilizadores (+ job de reenvio)

// ─── Initialize services that need Prisma/Socket.IO ──────────────
notifSvc.init(prisma, io);
auditMw.init(prisma);
scheduleAlertas(prisma, notifSvc.push); // descida de preço e pesquisas guardadas (de hora a hora)
scheduleLearnRelease(prisma); // repasse do dinheiro das aulas, na data
scheduleStoryCleanup(prisma);
schedulePremiumDowngrade(prisma);
scheduleVideoJobRecovery(prisma);
scheduleCommerceJobs(); // parcelas (avisos/débito automático/multas), promoções terminadas, limpeza de visualizações
scheduleTempSweeper(); // apaga uploads/ficheiros temporários esquecidos (>2 h)
scheduleOrderJobs(); // cancela PENDENTE sem resposta (48h) e confirma EM_ENTREGA parada (3 dias)
schedulePlanosAFim();
scheduleVerificationJob(); // selo de conta verificada, 10 min depois de pago

// ─── Database connection check ────────────────────────────────────
const startServer = async () => {
  try {
    await prisma.$connect();
    logger.info('✅ Conexão com a base de dados estabelecida.');

    server.listen(PORT, '0.0.0.0', () => {
      logger.info(`🚀 Bazares API a correr na porta ${PORT}`);
      logger.info(`🌍 Ambiente: ${process.env.NODE_ENV || 'development'}`);
      logger.info(`🔌 Socket.IO activo para chat em tempo real`);
    });
  } catch (err) {
    logger.error(`❌ Falha ao conectar à base de dados: ${err.message}`);
    logger.error('Verifique a variável DATABASE_URL no ficheiro .env');
    process.exit(1);
  }
};

// ─── Graceful Shutdown ─────────────────────────────────────────────
let shuttingDown = false;
app.set('isShuttingDown', () => shuttingDown); // /api/health/ready passa a 503 → o balanceador deixa de enviar tráfego

const shutdown = async (signal) => {
  if (shuttingDown) return; // segundo SIGTERM/SIGINT não reinicia o processo de encerramento
  shuttingDown = true;
  logger.info(`${signal} recebido. Encerrando graciosamente...`);
  // io.close() fecha as ligações Socket.IO E o servidor HTTP; sem isto, as ligações WebSocket
  // abertas impediam server.close() de terminar e o processo só saía pelo "force exit" (código 1).
  io.close(async () => {
    try { await prisma.$disconnect(); } catch (e) { logger.warn(`Falha ao fechar a BD: ${e.message}`); }
    logger.info('Servidor encerrado.');
    process.exit(0);
  });
  if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
  // Force exit after 10s if not closed
  setTimeout(() => process.exit(1), 10000).unref();
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', (reason) => {
  logger.error(`Unhandled Rejection: ${reason}`);
  Sentry.captureException(reason instanceof Error ? reason : new Error(String(reason)));
});
process.on('uncaughtException', (err) => {
  logger.error(`Uncaught Exception: ${err.message}`);
  Sentry.captureException(err);
  // Dá até 2 s ao Sentry para enviar o erro antes de sair (sem isto, o evento perdia-se).
  Promise.resolve(Sentry.flush ? Sentry.flush(2000) : null).catch(() => {}).finally(() => process.exit(1));
  setTimeout(() => process.exit(1), 3000).unref();
});

startServer();
