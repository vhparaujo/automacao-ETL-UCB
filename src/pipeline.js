'use strict';

// Orquestra: autenticação → arquiva csvs/ → BDS (completo ou diferencial) → ADS → carga no MySQL →
// inventário → resumo no console e em logs/pipeline-YYYY-MM-DD.log. Com --watch, agenda pelo
// config/schedule.json (node-cron).

require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');
const cron = require('node-cron');

const { getAccessToken } = require('./auth/oauth');
const { download: downloadBDS } = require('./extractors/bds');
const { download: downloadADS } = require('./extractors/ads');
const { download: downloadAgendamentos } = require('./extractors/agendamento');
const { load, listarTabelas } = require('./loader/mysql-loader');
const {
  ARQUIVO_ALERTA,
  MENSAGEM_REAUTENTICAR,
  ehErroDeAutenticacao,
  registrarFalhaAuth,
  limparFalhaAuth,
} = require('./utils/falha-auth');
const { gerarInventario } = require('./utils/inventario');
const { lerArgsPeriodo } = require('./utils/datas');
const { arquivarCsvsAnteriores, tabelasNaoAtualizadas, PASTA_ANTERIOR } = require('./utils/pasta-csvs');
const { lerAgendamentos, descreverEtapas } = require('./utils/agendamentos');

const LOGS_DIR = process.env.LOGS_DIR || './logs';
const CSVS_DIR = process.env.CSVS_DIR || './csvs';

function timestamp() {
  return new Date().toLocaleTimeString('pt-BR', { hour12: false });
}

function dataHoje() {
  return new Date().toISOString().slice(0, 10);
}

function criarLogger() {
  fs.mkdirSync(LOGS_DIR, { recursive: true });
  const logFile = path.join(LOGS_DIR, `pipeline-${dataHoje()}.log`);
  const stream = fs.createWriteStream(logFile, { flags: 'a' });

  const log = (nivel, msg) => {
    const linha = `[${timestamp()}] [${nivel.padEnd(5)}] ${msg}`;
    console.log(linha);
    stream.write(linha + '\n');
  };

  const fechar = () => stream.end();
  return { log, fechar, logFile };
}

async function executarPipeline(opcoes = {}) {
  const { log, fechar, logFile } = criarLogger();
  const inicio = Date.now();

  const config = JSON.parse(fs.readFileSync('config/schedule.json', 'utf8'));
  const pipe = config.pipeline || {};

  const flags = {
    bds: opcoes.bds ?? pipe.baixar_bds ?? true,
    ads: opcoes.ads ?? pipe.baixar_ads ?? true,
    // Agendamentos de prova (API do sistema de agendamento). Desligado por padrão: precisa de AGENDAMENTO_API_*
    agendamentos: opcoes.agendamentos ?? pipe.baixar_agendamentos ?? false,
    load: opcoes.load ?? pipe.carregar_mysql ?? true,
  };
  // BDS completo (padrão) ou diferencial (--diferencial / agendamento com "bds": "diferencial")
  const tipoBDS = opcoes.bdsTipo || 'completo';

  console.log('\n🚀 Iniciando download Brightspace —', new Date().toLocaleString('pt-BR'));
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  log('INFO', `Pipeline iniciado. Log: ${logFile}`);
  if (opcoes.agendamento) log('INFO', `Agendamento: ${opcoes.agendamento}`);

  const resumo = { bds: null, ads: null, load: null, erros: 0, falhaAuth: false };

  try {
    // Validar autenticação
    console.log('\n📡 Autenticação: validando token...');
    try {
      await getAccessToken();
    } catch (e) {
      if (!ehErroDeAutenticacao(e)) throw e; // erro de rede etc. → tratado como falha crítica genérica

      // Refresh token inválido/expirado: só volta a funcionar após "npm run setup".
      // Registra alerta e encerra sem tentar as etapas seguintes.
      resumo.falhaAuth = true;
      resumo.erros++;
      console.error('\n' + '█'.repeat(70));
      console.error(`  ${MENSAGEM_REAUTENTICAR}`);
      console.error('█'.repeat(70) + '\n');
      log('ERRO', MENSAGEM_REAUTENTICAR);
      log('ERRO', `Detalhe: ${e.message}`);
      try {
        registrarFalhaAuth(LOGS_DIR, e);
        log('ERRO', `Alerta gravado em ${path.join(LOGS_DIR, ARQUIVO_ALERTA)}`);
      } catch (erroAlerta) {
        log('ERRO', `Não foi possível gravar o alerta de autenticação: ${erroAlerta.message}`);
      }
      log('INFO', 'Pipeline encerrado: etapas seguintes não executadas.');
      fechar();
      return resumo;
    }
    console.log('   ✅ Token válido\n');
    log('INFO', 'Autenticação OK');
    limparFalhaAuth(LOGS_DIR);

    // Pipeline completo: a execução anterior vai para csvs/_anterior/ (csvs/ fica só com o que veio agora e não é recarregado).
    // Execuções parciais (--apenas-*) e downloads sob demanda pela CLI não mexem na pasta.
    if (opcoes.completo && (flags.bds || flags.ads || flags.agendamentos)) {
      const movidos = arquivarCsvsAnteriores(CSVS_DIR);
      console.log(`🗂️  ${movidos.length} item(ns) da execução anterior movido(s) para ${CSVS_DIR}/${PASTA_ANTERIOR}/\n`);
      log('INFO', `csvs/: ${movidos.length} item(ns) movido(s) para ${PASTA_ANTERIOR}/`);
    }

    // BDS
    if (flags.bds) {
      log('INFO', `Iniciando download BDS ${tipoBDS}`);
      resumo.bds = await downloadBDS({ tipo: tipoBDS, log });
      const difs = tipoBDS === 'diferencial' ? ` (${resumo.bds.arquivos || 0} diferencial(is))` : '';
      log('INFO', `BDS ${tipoBDS}: ${resumo.bds.baixados} baixados${difs}, ${resumo.bds.erros} erros`);
      for (const f of resumo.bds.falhas || []) {
        log('ERRO', `DOWNLOAD FALHOU — BDS ${tipoBDS} "${f.nome}" não baixado após ${f.tentativas} tentativa(s): ${f.mensagem}`);
      }
      resumo.erros += resumo.bds.erros;
    }

    // ADS
    if (flags.ads) {
      log('INFO', 'Iniciando download ADS');
      resumo.ads = await downloadADS({ periodo: opcoes.periodoADS, log });
      log('INFO', `ADS: ${resumo.ads.processados} processados, ${resumo.ads.erros} erros`);
      for (const f of resumo.ads.falhas || []) {
        log('ERRO', `DOWNLOAD FALHOU — ADS "${f.nome}" não baixado após ${f.tentativas} tentativa(s): ${f.mensagem}`);
      }
      resumo.erros += resumo.ads.erros;
    }

    // Agendamentos de prova: snapshot completo pela API de integração → CSVs em csvs/ (truncate + insert)
    if (flags.agendamentos) {
      log('INFO', 'Iniciando download dos agendamentos');
      resumo.agendamentos = await downloadAgendamentos({ log });
      log('INFO', `Agendamentos: ${resumo.agendamentos.baixados} lista(s) baixada(s), ${resumo.agendamentos.erros} erro(s)`);
      for (const f of resumo.agendamentos.falhas || []) {
        log('ERRO', `DOWNLOAD FALHOU — agendamentos "${f.nome}" não baixado após ${f.tentativas} tentativa(s): ${f.mensagem}`);
      }
      resumo.erros += resumo.agendamentos.erros;
    }

    // Carga MySQL (CSVs de csvs/ + diferenciais de csvs/diferencial/ como upsert)
    if (flags.load) {
      log('INFO', 'Iniciando carga MySQL');
      resumo.load = await load();
      log('INFO', `MySQL: ${resumo.load.carregados} tabelas, ${resumo.load.totalLinhas} linhas`);
      const dif = resumo.load.diferencial;
      if (dif && (dif.aplicados || dif.pulados || dif.erros)) {
        log('INFO', `Diferencial: ${dif.aplicados} aplicado(s) em ${dif.tabelas.join(', ') || '—'}, ${dif.pulados} pulado(s), ${dif.erros} erro(s)`);
      }
      resumo.erros += resumo.load.erros;

      // Tabelas do banco cujo CSV não veio nesta execução (dados possivelmente defasados)
      try {
        resumo.naoAtualizadas = tabelasNaoAtualizadas(await listarTabelas(), resumo.load.tabelas);
        if (resumo.naoAtualizadas.length > 0) {
          log('AVISO', `Tabelas NÃO atualizadas nesta execução (CSV não baixado): ${resumo.naoAtualizadas.join(', ')}`);
        }
      } catch (e) {
        log('AVISO', `Não foi possível listar as tabelas do MySQL: ${e.message}`);
      }
    }

    // Inventário dos CSVs desta execução (só no pipeline completo) → exports/_inventario_csvs.md
    if (opcoes.completo) {
      try {
        resumo.inventario = await gerarInventario();
        log('INFO', `Inventário: ${resumo.inventario.total} CSV(s) → ${resumo.inventario.arquivo}`);
        resumo.erros += resumo.inventario.erros;
      } catch (e) {
        log('ERRO', `Inventário falhou: ${e.message}`);
        resumo.erros++;
      }
    }

  } catch (e) {
    log('ERRO', `Falha crítica: ${e.message}`);
    console.error('\n❌ Falha crítica:', e.message);
    resumo.erros++;
  }

  const duracaoMs = Date.now() - inicio;
  const min = Math.floor(duracaoMs / 60000);
  const seg = Math.floor((duracaoMs % 60000) / 1000);

  console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(`✅ Pipeline concluído em ${min}m ${seg}s`);
  if (resumo.bds) {
    const difs = resumo.bds.tipo === 'diferencial' ? ` (${resumo.bds.arquivos || 0} diferencial(is))` : '';
    console.log(`   📦 BDS ${resumo.bds.tipo || 'completo'}: ${resumo.bds.baixados} datasets${difs}`);
  }
  if (resumo.ads) console.log(`   📊 ADS: ${resumo.ads.processados} relatórios`);
  if (resumo.load) console.log(`   🗄️  MySQL: ${resumo.load.carregados} tabelas — ${(resumo.load.totalLinhas || 0).toLocaleString('pt-BR')} linhas`);
  if (resumo.load?.diferencial?.aplicados) {
    console.log(`   🔁 Diferencial: ${resumo.load.diferencial.aplicados} aplicado(s) → ${resumo.load.diferencial.tabelas.join(', ')}`);
  }
  if (resumo.inventario) console.log(`   📒 Inventário: ${resumo.inventario.arquivo}`);
  // Downloads que falharam mesmo após a nova tentativa: resumo no console E no arquivo de log
  const naoBaixados = [
    ...(resumo.bds?.falhas || []).map((f) => `BDS "${f.nome}"`),
    ...(resumo.ads?.falhas || []).map((f) => `ADS "${f.nome}"`),
  ];
  if (resumo.naoAtualizadas?.length > 0) {
    console.log(`   ⚠️  ${resumo.naoAtualizadas.length} tabela(s) NÃO atualizada(s) nesta execução: ${resumo.naoAtualizadas.join(', ')}`);
  }
  if (naoBaixados.length > 0) {
    console.log(`   ❌ ${naoBaixados.length} download(s) com falha após as tentativas: ${naoBaixados.join(', ')}`);
  }
  if (resumo.erros > 0) console.log(`   ⚠️  ${resumo.erros} erro(s) — ver ${logFile}`);
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

  if (naoBaixados.length > 0) {
    log('ERRO', `RESUMO — ${naoBaixados.length} download(s) NÃO concluído(s) (dados desatualizados): ${naoBaixados.join(', ')}`);
  }
  log('INFO', `Pipeline concluído em ${min}m ${seg}s. Erros: ${resumo.erros}`);
  fechar();

  return resumo;
}

// Agendamentos de config/schedule.json → "agendamentos" (ver src/utils/agendamentos.js).
// As execuções entram numa fila: se uma ainda estiver rodando (ex.: ADS das 6h às 9h de segunda),
// a próxima espera ela terminar em vez de rodar junto e disputar csvs/ e o MySQL.
function iniciarAgendamento() {
  const config = JSON.parse(fs.readFileSync('config/schedule.json', 'utf8'));
  let lidos;
  try {
    lidos = lerAgendamentos(config);
  } catch (e) {
    console.error(`❌ config/schedule.json: ${e.message}`);
    process.exitCode = 1;
    return;
  }
  const { fuso, agendamentos } = lidos;
  const ativos = agendamentos.filter((ag) => ag.ativo);
  if (ativos.length === 0) {
    console.log('ℹ️  Nenhum agendamento ativo em config/schedule.json');
    return;
  }

  for (const ag of ativos) {
    if (!cron.validate(ag.cron)) {
      console.error(`❌ Agendamento "${ag.nome}": cron inválido "${ag.cron}"`);
      process.exitCode = 1;
      return;
    }
  }

  const pipe = config.pipeline || {};
  let fila = Promise.resolve();
  let emExecucao = null;

  console.log(`\n⏰ ${ativos.length} agendamento(s) ativo(s) — fuso: ${fuso}`);
  for (const ag of ativos) {
    console.log(`   • ${ag.nome.padEnd(24)} ${ag.cron.padEnd(16)} → ${descreverEtapas(ag)}${ag.descricao ? ` — ${ag.descricao}` : ''}`);

    cron.schedule(ag.cron, () => {
      console.log(`\n⏰ Agendamento "${ag.nome}" disparado: ${new Date().toLocaleString('pt-BR')}`);
      if (emExecucao) console.log(`   ⏳ Aguardando "${emExecucao}" terminar...`);
      fila = fila.then(async () => {
        emExecucao = ag.nome;
        try {
          await executarPipeline({
            completo: true,
            agendamento: ag.nome,
            // As flags de config/schedule.json → pipeline continuam valendo como chave geral
            bds: Boolean(ag.bds) && (pipe.baixar_bds ?? true),
            bdsTipo: ag.bds || 'completo',
            ads: ag.ads && (pipe.baixar_ads ?? true),
            agendamentos: ag.agendamentos && (pipe.baixar_agendamentos ?? false),
          });
        } catch (e) {
          console.error(`❌ Erro no agendamento "${ag.nome}":`, e.message);
        } finally {
          emExecucao = null;
        }
      });
    }, { timezone: fuso });
  }
  console.log('\n   Pressione Ctrl+C para encerrar.\n');
}

if (require.main === module) {
  const args = process.argv.slice(2);

  let periodoADS = null;
  try {
    // --inicio/--fim: sobrescrevem startDate/endDate de todos os ADS só nesta execução
    periodoADS = lerArgsPeriodo(args);
    if (periodoADS && args.includes('--watch')) {
      throw new Error('--inicio/--fim não valem com --watch (o agendamento usa config/ads-filters.json)');
    }
  } catch (e) {
    console.error('❌', e.message);
    process.exit(1);
  }

  if (args.includes('--watch')) {
    iniciarAgendamento();
  } else {
    const parcial = args.some((a) => a.startsWith('--apenas'));
    const opcoes = {
      bds: !parcial || args.includes('--apenas-bds'),
      ads: !parcial || args.includes('--apenas-ads'),
      // Sem --apenas-*, vale o que está em config/schedule.json (pipeline.baixar_agendamentos)
      agendamentos: parcial ? args.includes('--apenas-agendamentos') : undefined,
      load: !parcial || args.includes('--apenas-load'),
    };

    // Sem --apenas-* = pipeline completo (arquiva csvs/ antes de baixar e roda o inventário no fim)
    opcoes.completo = !parcial;
    opcoes.periodoADS = periodoADS;
    // --diferencial: baixa o BDS diferencial do dia em vez do completo
    opcoes.bdsTipo = args.includes('--diferencial') ? 'diferencial' : 'completo';
    if (periodoADS && !opcoes.ads) {
      console.log('⚠️  --inicio/--fim ignorados: esta execução não baixa ADS');
    }

    executarPipeline(opcoes)
      .then((resumo) => { if (resumo.falhaAuth) process.exitCode = 1; })
      .catch((e) => { console.error('❌', e.message); process.exit(1); });
  }
}

module.exports = { executarPipeline };
