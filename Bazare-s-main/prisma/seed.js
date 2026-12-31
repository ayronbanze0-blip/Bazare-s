'use strict';

require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const bcrypt = require('bcryptjs');

const prisma = new PrismaClient();

async function main() {
  console.log('🌱 A semear a base de dados...\n');

  // ─── Create Admin Account ───────────────────────────────────────
  // Em produção NUNCA podemos cair para credenciais fixas no código-fonte
  // (mesmo como "default de desenvolvimento") — um repositório partilhado
  // ou um ZIP exportado passa a conter uma password de admin previsível.
  // Falhamos alto em vez de criar a conta com valores adivinháveis.
  const isProd = process.env.NODE_ENV === 'production';
  const adminEmail = process.env.ADMIN_EMAIL || (!isProd ? 'admin@bazares.local' : null);
  const adminPassword = process.env.ADMIN_PASSWORD || (!isProd ? null : null);
  const adminName = process.env.ADMIN_NAME || 'Administrador';

  if (isProd && (!process.env.ADMIN_EMAIL || !process.env.ADMIN_PASSWORD)) {
    console.error('❌ ADMIN_EMAIL e ADMIN_PASSWORD são obrigatórios em produção (NODE_ENV=production). Seed abortado.');
    process.exit(1);
  }
  if (!isProd && !process.env.ADMIN_PASSWORD) {
    // Gera uma password aleatória para ambientes de desenvolvimento em vez
    // de usar uma password fixa conhecida — evita que qualquer instalação
    // local/staging acabe com a mesma credencial previsível.
    console.warn('⚠️  ADMIN_PASSWORD não definida — a gerar password aleatória para desenvolvimento.');
  }
  const resolvedAdminPassword = process.env.ADMIN_PASSWORD || require('crypto').randomBytes(9).toString('base64url');

  const existingAdmin = await prisma.user.findUnique({ where: { email: adminEmail } });

  if (existingAdmin) {
    console.log(`✓ Conta de administrador já existe: ${adminEmail}`);
  } else {
    const passwordHash = await bcrypt.hash(resolvedAdminPassword, parseInt(process.env.BCRYPT_ROUNDS) || 12);
    const admin = await prisma.user.create({
      data: {
        name: adminName,
        email: adminEmail,
        passwordHash,
        role: 'ADMIN',
        verified: true,
        active: true,
        onboardedAt: new Date(),
        emailVerifiedAt: new Date()
      }
    });
    console.log(`✅ Conta de administrador criada com sucesso:`);
    console.log(`   Email: ${admin.email}`);
    console.log(`   Senha: ${resolvedAdminPassword}`);
    console.log(`   ID: ${admin.id}\n`);
    console.log('   ⚠️  Guarde esta password agora — não voltará a ser mostrada, e altere-a após o primeiro login.\n');
  }

  // ─── Create BazarBot system account ─────────────────────────────
  // Sem isto, getBazarBotUserId() (chatController.js / chatSocket.js)
  // nunca encontra nenhum utilizador com isBazarBot=true — o endpoint
  // GET /api/chat/bazarbot devolve sempre 404 "BazarBot ainda não está
  // configurado" e a funcionalidade fica permanentemente por activar,
  // porque não havia nenhum sítio no código que criasse esta conta.
  const botEmail = process.env.BAZARBOT_EMAIL || 'bazarbot@bazares.co.mz';

  const existingBot = await prisma.user.findFirst({ where: { isBazarBot: true } });

  if (existingBot) {
    console.log(`✓ Conta BazarBot já existe: ${existingBot.email}`);
  } else {
    // Password aleatória — esta conta nunca faz login, só existe como
    // remetente de mensagens (senderId em Message/Chat).
    const botPasswordHash = await bcrypt.hash(
      require('crypto').randomBytes(24).toString('hex'),
      parseInt(process.env.BCRYPT_ROUNDS) || 12
    );
    const bot = await prisma.user.create({
      data: {
        name: 'Mano Soko',
        email: botEmail,
        passwordHash: botPasswordHash,
        role: 'ADMIN',
        verified: true,
        active: true,
        isBazarBot: true,
        onboardedAt: new Date(),
        emailVerifiedAt: new Date(),
        bio: 'Assistente de suporte automático do Bazares.'
      }
    });
    console.log(`✅ Conta BazarBot criada com sucesso: ${bot.email} (id: ${bot.id})\n`);
  }

  console.log('🎉 Seed concluído com sucesso!\n');
  if (!existingAdmin) {
    console.log('Pode agora iniciar sessão no painel administrativo com:');
    console.log(`  Email: ${adminEmail}`);
    console.log(`  Senha: (mostrada acima — não é guardada em mais lado nenhum)\n`);
  }
}

main()
  .catch((e) => {
    console.error('❌ Erro ao semear a base de dados:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
