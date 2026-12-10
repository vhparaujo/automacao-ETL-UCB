'use strict';

// Baixa os agendamentos de prova do sistema de agendamento pela API de integração (X-API-Key) e
// grava CSVs em csvs/, que o loader carrega como qualquer outro (truncate + insert). Os CSVs são
// só o intermediário: a fonte é a API, nenhum arquivo é baixado ou manipulado à mão.
//
// Rotas (sistema de agendamento): GET {AGENDAMENTO_API_URL}/integracao/etl/{agendamentos,
// disciplinas,historico}, paginadas por cursor (aposId → proximoCursor). Snapshot completo: o
// "atualizadoEm" do agendamento não anda quando só a faixa/oferta/disciplina mudam.

require('dotenv').config();
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const { montarCsv, dataHoraMySQL } = require('../utils/csv-escrita');
const { comRetentativa, erroDefinitivo } = require('../utils/retentativa');

const CSVS_DIR = process.env.CSVS_DIR || './csvs';
const LIMITE = 2000;
// Trava contra cursor que não avança (bug do outro lado): ~ LIMITE * MAX_PAGINAS linhas.
const MAX_PAGINAS = 500;

// Nome do arquivo = chave em config/schemas.json (que define tabela, tipos e índices).
const DATASETS = [
  {
    rota: 'agendamentos',
    arquivo: 'agendamento_provas',
    colunas: [
      'id', 'alunoId', 'matricula', 'nome', 'email', 'curso', 'statusCurso', 'vinculoAtivo',
      'userIdD2L', 'periodoLetivoId', 'rodada', 'rodadaDescricao',
      'periodoId', 'periodoDescricao', 'periodoAberturaEm', 'periodoFechamentoEm', 'status', 'alocadoManual',
      'formatoCodigo', 'formatoNome', 'poloId', 'poloNome', 'faixaId', 'faixaAtiva',
      'data', 'horaInicio', 'horaFim', 'salaFaixaId', 'salaId', 'salaNome', 'salaCapacidade',
      'vagasDaOferta', 'ordemDaOferta', 'poloDaProvaId', 'poloDaProvaNome',
      'criadoEm', 'atualizadoEm', 'canceladoEm',
    ],
    datas: ['periodoAberturaEm', 'periodoFechamentoEm', 'criadoEm', 'atualizadoEm', 'canceladoEm'],
  },
  {
    rota: 'disciplinas',
    arquivo: 'agendamento_disciplinas',
    colunas: ['id', 'agendamentoId', 'orgUnitId', 'nomeDisciplina', 'codigoTurma', 'codigoDisciplina', 'idTurmaDisc'],
    datas: [],
  },
  {
    rota: 'historico',
    arquivo: 'agendamento_historico',
    colunas: ['id', 'agendamentoId', 'evento', 'autorTipo', 'autor', 'de', 'para', 'justificativa', 'criadoEm'],
    datas: ['criadoEm'],
  },
];

function configuracao() {
  const url = (process.env.AGENDAMENTO_API_URL || '').trim().replace(/\/+$/, '');
  const chave = (process.env.AGENDAMENTO_API_KEY || '').trim();
  if (!url || !chave) {
    throw erroDefinitivo('AGENDAMENTO_API_URL e AGENDAMENTO_API_KEY precisam estar no .env para baixar os agendamentos');
  }
  return { url, chave };
}

function pedir(url, chave) {
  return new Promise((resolve, reject) => {
    const alvo = new URL(url);
    const cliente = alvo.protocol === 'http:' ? http : https;
    const req = cliente.request(
      {
        hostname: alvo.hostname,
        port: alvo.port || undefined,
        path: alvo.pathname + alvo.search,
        method: 'GET',
        // Sem User-Agent o Node chega ao Cloudflare como bot e leva 403 em HTML (o curl passa porque manda o dele).
        headers: { 'X-API-Key': chave, Accept: 'application/json', 'User-Agent': 'etl-ucb/1.0' },
        timeout: 60_000,
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          if (res.statusCode >= 400) {
            const erro = new Error(`HTTP ${res.statusCode}: ${data.substring(0, 300)}`);
            erro.status = res.statusCode;
            return reject(erro);
          }
          try { resolve(JSON.parse(data)); }
          catch { reject(new Error(`Resposta inválida: ${data.substring(0, 200)}`)); }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('Tempo esgotado ao consultar a API de agendamentos')));
    req.on('error', reject);
    req.end();
  });
}

// Percorre todas as páginas de uma rota e devolve as linhas (em memória: ~dezenas de milhares).
async function lerTudo(base, chave, rota) {
  const linhas = [];
  let cursor = 0;
  for (let pagina = 0; pagina < MAX_PAGINAS; pagina++) {
    const corpo = await pedir(`${base}/integracao/etl/${rota}?aposId=${cursor}&limite=${LIMITE}`, chave);
    linhas.push(...corpo.itens);
    if (corpo.proximoCursor === null || corpo.proximoCursor === undefined) return linhas;
    if (corpo.proximoCursor <= cursor) throw erroDefinitivo(`Cursor não avançou em ${rota} (${cursor} → ${corpo.proximoCursor})`);
    cursor = corpo.proximoCursor;
  }
  throw erroDefinitivo(`Mais de ${MAX_PAGINAS} páginas em ${rota}: interrompido por segurança`);
}

function paraCsv(dataset, itens) {
  const linhas = itens.map((item) => {
    const copia = { ...item };
    for (const c of dataset.datas) copia[c] = dataHoraMySQL(copia[c]);
    return copia;
  });
  return montarCsv(dataset.colunas, linhas);
}

// Baixa as 3 listas e grava os CSVs. Só grava depois de ler TUDO de uma rota: uma falha no meio
// nunca deixa um CSV pela metade (que o loader carregaria como se fosse o snapshot inteiro).
async function download({ log = () => {} } = {}) {
  const resumo = { baixados: 0, erros: 0, falhas: [] };
  const { url, chave } = configuracao();

  fs.mkdirSync(CSVS_DIR, { recursive: true });

  for (const dataset of DATASETS) {
    try {
      const { valor: itens } = await comRetentativa(
        () => lerTudo(url, chave, dataset.rota),
        {
          aoFalhar: ({ tentativa, tentativas, erro, vaiRepetir }) =>
            log('AVISO', `Agendamentos "${dataset.rota}" falhou (${tentativa}/${tentativas}): ${erro.message}${vaiRepetir ? ' — nova tentativa' : ''}`),
        }
      );
      const destino = path.join(CSVS_DIR, `${dataset.arquivo}.csv`);
      fs.writeFileSync(destino, paraCsv(dataset, itens), 'utf8');
      log('INFO', `Agendamentos "${dataset.rota}": ${itens.length} linha(s) → ${destino}`);
      resumo.baixados++;
    } catch (e) {
      resumo.erros++;
      resumo.falhas.push({ nome: dataset.rota, tentativas: e.tentativas || 1, mensagem: e.message });
    }
  }

  return resumo;
}

module.exports = { download, DATASETS, paraCsv };
