import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tableCells, tableHeader, tableRow } from './markdown-table.js';

test('table headers support optional edge pipes, alignment and whitespace', () => {
  for (const header of ['| 名称 | 成本 | 状态 |', '名称 | 成本 | 状态']) {
    assert.deepEqual(tableHeader(header, ' | :--- | ---: | :---: | '), {
      cells: ['名称', '成本', '状态'], align: ['left', 'right', 'center'],
    });
  }
  assert.deepEqual(tableHeader('| 一列 |', '| --- |')?.cells, ['一列']);
});
test('escaped pipes do not split cells, including inline code', () => {
  assert.deepEqual(tableCells('| `a\\|b` | text \\| pipe |').cells, ['`a|b`', 'text | pipe']);
  assert.deepEqual(tableCells('| x\\\\ | y |').cells, ['x\\\\', 'y']);
  assert.deepEqual(tableCells('x | y\\|').cells, ['x', 'y|']);
});
test('empty cells retain their position', () => {
  assert.deepEqual(tableCells('| a || c |').cells, ['a', '', 'c']);
  assert.deepEqual(tableCells('|| value |').cells, ['', 'value']);
  assert.deepEqual(tableRow('| short |'), ['short']);
});
test('prose, shell pipelines, malformed and incomplete delimiters remain text', () => {
  for (const [line, next] of [['a | b', 'ordinary text'], ['a | b', '---'],
    ['a | b', '| --- | : |'], ['a | b', '| --- | -- nope -- |'], ['title', '---']]) {
    assert.equal(tableHeader(line, next), null);
  }
  assert.equal(tableHeader('| a | b |', undefined), null);
  assert.equal(tableHeader(Array(66).fill('a').join('|'), Array(66).fill('---').join('|')), null);
});
test('new Markdown blocks and blank lines end the table', () => {
  for (const line of ['', '  ', '# Heading', '> Quote', '- Item', '1. Item', '```js', '~~~', '---']) {
    assert.equal(tableRow(line), null, line);
  }
  assert.deepEqual(tableRow('a | b'), ['a', 'b']);
});
