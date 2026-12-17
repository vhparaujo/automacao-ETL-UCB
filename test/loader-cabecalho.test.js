'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: esperar } = require('node:timers/promises');
const { lerCabecalhoCSV } = require('../src/loader/mysql-loader');

const TEM_PROC_FD = fs.existsSync('/proc/self/fd');
const contarFds = () => fs.readdirSync('/proc/self/fd').length;

function criarCsvTemp(conteudo) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'etl-cabecalho-'));
  const arquivo = path.join(dir, 'teste.csv');
  fs.writeFileSync(arquivo, conteudo);
  return { dir, arquivo };
}

// CSV maior que o buffer do stream (64 KB), para a leitura NÃO chegar ao fim sozinha
const CSV_GRANDE = 'UserId,"Nome, completo",IsActive\n' + '1,"Silva, Ana",TRUE\n'.repeat(20000);

test('lerCabecalhoCSV devolve as colunas do cabeçalho', async () => {
  const { dir, arquivo } = criarCsvTemp(CSV_GRANDE);
  try {
    assert.deepEqual(await lerCabecalhoCSV(arquivo), ['UserId', 'Nome, completo', 'IsActive']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('lerCabecalhoCSV libera o descritor do arquivo (e o arquivo pode ser apagado)', async () => {
  const { dir, arquivo } = criarCsvTemp(CSV_GRANDE);
  try {
    const antes = TEM_PROC_FD ? contarFds() : 0;
    for (let i = 0; i < 20; i++) await lerCabecalhoCSV(arquivo);
    await esperar(50); // o fechamento do descritor é assíncrono

    if (TEM_PROC_FD) {
      assert.ok(contarFds() <= antes, `descritores abertos: antes=${antes}, depois=${contarFds()}`);
    }
    fs.unlinkSync(arquivo); // no Windows falharia (EBUSY/EPERM) se algum handle seguisse aberto
    assert.ok(!fs.existsSync(arquivo));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('lerCabecalhoCSV rejeita arquivo vazio e não deixa descritor aberto', async () => {
  const { dir, arquivo } = criarCsvTemp('');
  try {
    const antes = TEM_PROC_FD ? contarFds() : 0;
    await assert.rejects(lerCabecalhoCSV(arquivo), /CSV vazio/);
    await esperar(50);
    if (TEM_PROC_FD) assert.ok(contarFds() <= antes);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('lerCabecalhoCSV rejeita arquivo inexistente', async () => {
  await assert.rejects(lerCabecalhoCSV(path.join(os.tmpdir(), 'nao-existe-etl.csv')), { code: 'ENOENT' });
});
