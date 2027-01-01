'use strict';
// Preços, limites e benefícios que o administrador pode mudar sem publicar nova versão.
// Sem linha na base de dados vale a omissão (variável de ambiente ou o valor de sempre).
// A base só é carregada quando é precisa: quem passa a sua (transacções, testes) não abre outra ligação.
const base = () => require('../config/database');
const logger = require('../utils/logger');

const env = (nome, omissao) => Number(process.env[nome]) || omissao;
const preco = (rotulo, omissao, min = 1) => ({ rotulo, omissao, min, max: 1000000 });
const DEFINICOES = {
  premium: preco('Conta Premium, 1 mês (MT; o ano custa 10 meses)', require('./premiumService').PREMIUM_PRICE_MT),
  pro: preco('Sokofy Pro, 30 dias (MT)', env('PRO_PRICE_MT', 500)),
  verificacao: preco('Verificação de conta (MT)', env('VERIFICATION_PRICE_MT', 1500)),
  selo: preco('Soko Verification, 30 dias (MT)', env('SOKO_VERIFICATION_PRICE_MT', 1500)),
  adsDia: preco('Anúncio por dia (MT)', env('ADS_PRICE_DAY_MT', 200)),
  adsClique: preco('Anúncio por clique (MT, 0 = desligado)', 0, 0),
  adsMil: preco('Anúncio por mil visualizações (MT, 0 = desligado)', 0, 0),
  promote1: preco('Promote produto, 1 dia (MT)', 50),
  promote3: preco('Promote produto, 3 dias (MT)', 120),
  promote7: preco('Promote produto, 7 dias (MT)', 250),
  promoteServico7: preco('Promote serviço, 7 dias (MT)', 300),
  promoteServico14: preco('Promote serviço, 14 dias (MT)', 600),
  promoteServico28: preco('Promote serviço, 28 dias (MT)', 1200),
  vaga3: preco('Vaga em destaque, 3 dias (MT)', 100),
  vaga7: preco('Vaga em destaque, 7 dias (MT)', 200),
  vaga15: preco('Vaga em destaque, 15 dias (MT)', 350),
  vagasGratis: { rotulo: 'Vagas activas sem Pro', omissao: 5, min: 1, max: 100, inteiro: true },
  vagasPro: { rotulo: 'Vagas activas com Pro', omissao: 20, min: 1, max: 500, inteiro: true },
  proDiasPromote: { rotulo: 'Dias de Promote incluídos no Pro', omissao: 7, min: 0, max: 30, inteiro: true },
  servicosPagamento: { rotulo: 'Pagamento de serviços na app (1 = ligado)', omissao: 0, min: 0, max: 1, inteiro: true },
  servicosTaxa: { rotulo: 'Comissão nos serviços (%)', omissao: 6, min: 0, max: 30 },
};

async function valor(chave, db) {
  const def = DEFINICOES[chave];
  if (!def) throw new Error(`Preço desconhecido: ${chave}`);
  try {
    const linha = await (db || base()).platformSetting.findUnique({ where: { key: chave } });
    if (linha) return linha.value;
  } catch (e) { logger.warn(`[Precos] ${e.message}`); }
  return def.omissao;
}

const varios = async (chaves, db) => Object.fromEntries(await Promise.all(chaves.map(async (k) => [k, await valor(k, db)])));

// Devolve o motivo da recusa, ou null depois de gravar.
async function definir(chave, bruto, db = base()) {
  const def = Object.prototype.hasOwnProperty.call(DEFINICOES, chave) ? DEFINICOES[chave] : null;
  const n = Number(bruto);
  if (!def) return 'Preço desconhecido.';
  if (bruto === '' || bruto === null || !Number.isFinite(n) || n < def.min || n > def.max || (def.inteiro && !Number.isInteger(n))) return `Valor entre ${def.min} e ${def.max}${def.inteiro ? ', sem casas decimais' : ''}.`;
  const value = Math.round(n * 100) / 100;
  await db.platformSetting.upsert({ where: { key: chave }, create: { key: chave, value }, update: { value } });
  return null;
}

// O ecrã envia o preço que mostrou: se entretanto mudou, não se cobra sem a pessoa voltar a ver.
const mudou = (visto, actual) => visto !== undefined && visto !== null && visto !== '' && Number(visto) !== actual;

module.exports = { DEFINICOES, valor, varios, definir, mudou };
