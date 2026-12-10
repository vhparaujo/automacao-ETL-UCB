'use strict';

// Escrita de CSV no formato que o loader lê (mysql-loader.js executarLoadData):
// separador ',', campos entre aspas, \r\n, cabeçalho na 1ª linha, UTF-8.
//
// Dois cuidados que o LOAD DATA exige:
//   - A barra invertida é o caractere de escape padrão do MySQL: "a\b" viraria "a" + backspace.
//     Por isso ela é dobrada.
//   - Vazio vira NULL (NULLIF(@x,'')), então null/undefined saem como campo vazio.
// Booleanos saem TRUE/FALSE, o que a conversão de colunas TINYINT(1) do loader entende.

function escapar(valor) {
  if (valor === null || valor === undefined) return '';
  if (typeof valor === 'boolean') return valor ? 'TRUE' : 'FALSE';
  const texto = String(valor).replace(/\\/g, '\\\\').replace(/"/g, '""');
  return `"${texto}"`;
}

// Cabeçalho SEM aspas desnecessárias: o loader casa os nomes do cabeçalho com o schema.
function linha(campos) {
  return campos.map(escapar).join(',');
}

// ISO 8601 (UTC) → "AAAA-MM-DD HH:MM:SS", o formato de DATETIME do MySQL (nulo continua nulo).
function dataHoraMySQL(iso) {
  if (!iso) return null;
  return String(iso).replace('T', ' ').replace(/\.\d+Z?$/, '').replace(/Z$/, '');
}

// Monta o conteúdo do CSV: colunas = nomes na ordem; linhas = objetos.
function montarCsv(colunas, linhas) {
  const corpo = linhas.map((l) => linha(colunas.map((c) => l[c])));
  return [colunas.join(','), ...corpo].join('\r\n') + '\r\n';
}

module.exports = { montarCsv, dataHoraMySQL, escapar };
