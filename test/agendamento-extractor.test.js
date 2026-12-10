'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { montarCsv, dataHoraMySQL } = require('../src/utils/csv-escrita');
const { parseLinhaCSV } = require('../src/utils/csv');

test('csv: aspas dobradas, barra invertida dobrada, vazio e booleanos', () => {
  const csv = montarCsv(['a', 'b', 'c', 'd'], [{ a: 'x "y"', b: 'C:\\pasta', c: null, d: true }]);
  const [cab, linha] = csv.split('\r\n');
  assert.equal(cab, 'a,b,c,d');
  assert.equal(linha, '"x ""y""","C:\\\\pasta",,TRUE');
  assert.deepEqual(parseLinhaCSV(linha), ['x "y"', 'C:\\\\pasta', '', 'TRUE']);
});

test('csv: vírgula e quebra de linha dentro do campo ficam entre aspas', () => {
  const csv = montarCsv(['a'], [{ a: 'um, dois\ntrês' }]);
  assert.ok(csv.includes('"um, dois\ntrês"'));
});

test('dataHoraMySQL converte ISO UTC e preserva nulo', () => {
  assert.equal(dataHoraMySQL('2026-11-20T14:03:00.000Z'), '2026-11-20 14:03:00');
  assert.equal(dataHoraMySQL(null), null);
});

test('extractor: percorre o cursor, grava os 3 CSVs e não grava nada se uma rota falha', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'etl-agend-'));
  const pedidos = [];

  const servidor = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    pedidos.push({ caminho: url.pathname, chave: req.headers['x-api-key'], apos: url.searchParams.get('aposId') });
    const rota = url.pathname.split('/').pop();
    const apos = Number(url.searchParams.get('aposId'));
    res.setHeader('Content-Type', 'application/json');

    if (rota === 'historico') { res.statusCode = 403; return res.end('{"message":"negado"}'); }

    if (rota === 'agendamentos') {
      const item = (id) => ({ id, matricula: `M${id}`, nome: 'A, "B"', status: 'CONFIRMADO', canceladoEm: null, criadoEm: '2026-11-20T14:03:00.000Z', vinculoAtivo: true });
      return res.end(JSON.stringify(apos === 0
        ? { itens: [item(1), item(2)], proximoCursor: 2 }
        : { itens: [item(3)], proximoCursor: null }));
    }
    res.end(JSON.stringify({ itens: [{ id: 10, agendamentoId: 1, orgUnitId: 'ou1' }], proximoCursor: null }));
  });
  await new Promise((r) => servidor.listen(0, r));

  process.env.AGENDAMENTO_API_URL = `http://127.0.0.1:${servidor.address().port}/api`;
  process.env.AGENDAMENTO_API_KEY = 'k'.repeat(40);
  process.env.CSVS_DIR = dir;
  process.env.DOWNLOAD_TENTATIVAS = '1';
  delete require.cache[require.resolve('../src/extractors/agendamento')];
  delete require.cache[require.resolve('../src/utils/retentativa')];
  const { download } = require('../src/extractors/agendamento');

  try {
    const resumo = await download({});

    assert.equal(resumo.baixados, 2);
    assert.equal(resumo.erros, 1);
    assert.equal(resumo.falhas[0].nome, 'historico');
    assert.ok(pedidos.every((p) => p.chave === 'k'.repeat(40)));
    assert.deepEqual(pedidos.filter((p) => p.caminho.endsWith('/agendamentos')).map((p) => p.apos), ['0', '2']);

    const csv = fs.readFileSync(path.join(dir, 'agendamento_provas.csv'), 'utf8').split('\r\n');
    assert.equal(csv.length, 5); // cabeçalho + 3 linhas + final vazio
    assert.ok(csv[1].includes('"2026-11-20 14:03:00"'));
    assert.ok(fs.existsSync(path.join(dir, 'agendamento_disciplinas.csv')));
    // Rota que falhou: nenhum arquivo parcial para o loader carregar
    assert.equal(fs.existsSync(path.join(dir, 'agendamento_historico.csv')), false);
  } finally {
    servidor.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('schemas.json: as colunas do extractor batem com as do schema', () => {
  const schemas = require('../config/schemas.json');
  const { DATASETS } = require('../src/extractors/agendamento');
  for (const d of DATASETS) {
    assert.ok(schemas[d.arquivo], `sem schema para ${d.arquivo}`);
    assert.deepEqual(Object.keys(schemas[d.arquivo].colunas), d.colunas, d.arquivo);
  }
});
