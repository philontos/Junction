import { test } from 'node:test';
import assert from 'node:assert/strict';
import { protectMath, MAX_MATH_LENGTH } from './markdown-math.js';
import { tableHeader, tableRow } from './markdown-table.js';

const expressions = text => [...protectMath(text).expressions.values()];
test('model inline and block delimiters preserve the exact TeX source', () => {
  const source = String.raw`概率 \(p\)，那么：
\[ \ell_t=-\ln p_\theta(y_t\mid x,y_{<t}) \]
每条回复有 \(T_i\) 个 token。
\[
L_i=\frac{1}{T_i}\sum_{t=1}^{T_i}\ell_{i,t}
\]
行内 $x_i^2$ 和独立 $$\sum_i x_i$$。`;
  const found = expressions(source);
  assert.deepEqual(found.map(e=>e.display), [false,true,false,true,false,true]);
  assert.equal(found[1].tex, String.raw` \ell_t=-\ln p_\theta(y_t\mid x,y_{<t}) `);
  assert.match(found[3].tex, /\nL_i=/);
  for (const entry of found) assert.ok(source.includes(entry.raw));
});
test('fenced code, inline code, escaped delimiters and URL destinations stay literal', () => {
  const source = '```latex\n\\[x\\]\n```\n`$x$` and ``\\(x\\)``\n~~~\n$$y$$\n~~~\n\\$5 and \\\\(literal)\n[link](https://example.com/$x$)';
  assert.equal(expressions(source).length, 0);
  assert.equal(protectMath(source).text, source);
  assert.equal(expressions('```latex\n\\[x\\]').length, 0, 'an unfinished code fence protects the rest');
});
test('currency, incomplete streaming delimiters and oversized expressions remain readable', () => {
  for (const source of ['$5 and $10', '价格 $100，优惠 $20。', '$ x $', String.raw`\(x`, String.raw`\[\frac{1}{`, '$$x', '\\[x\\']) {
    assert.equal(expressions(source).length, 0, source);
    assert.equal(protectMath(source).text, source);
  }
  const huge = '\\[' + 'x'.repeat(MAX_MATH_LENGTH+1) + '\\]';
  assert.equal(expressions(huge).length, 0);
  assert.equal(expressions(huge+' \\(y\\)').length, 1);
  assert.equal(expressions('$x$ then $10')[0].tex, 'x');
  assert.deepEqual(expressions('$10 USD and $20 EUR, then $z$').map(e=>e.tex), ['z']);
});
test('formula contents are protected from table and emphasis tokenization', () => {
  const result = protectMath(String.raw`| 数学 | 说明 |
| --- | --- |
| $|x|$ | **\(x_i\)** |`);
  const lines = result.text.split('\n');
  assert.equal(tableHeader(lines[0],lines[1]).cells.length,2);
  assert.equal(tableRow(lines[2]).length,2);
  assert.deepEqual([...result.expressions.values()].map(e=>e.tex), ['|x|','x_i']);
});
test('braced and escaped closing symbols do not end a formula early', () => {
  const found = expressions(String.raw`\(\text{close \) symbol} + x\) and $x+\$5$`);
  assert.equal(found.length,2);
  assert.equal(found[0].tex, String.raw`\text{close \) symbol} + x`);
  assert.equal(found[1].tex, String.raw`x+\$5`);
});
test('placeholder-like source text cannot collide with protected formulas', () => {
  const source = '\uE000math0\uE001 followed by \\(x\\)', result = protectMath(source);
  assert.ok(result.text.startsWith('\uE000math0\uE001'));
  assert.equal(result.expressions.size,1);
  assert.notEqual([...result.expressions.keys()][0], '\uE000math0\uE001');
});
test('delimiter-heavy messages have a bounded parsing budget and retain the rest as text', () => {
  const result = protectMath('\\(x\\) '.repeat(300));
  assert.equal(result.expressions.size,256);
  assert.ok(result.text.endsWith('\\(x\\) '.repeat(44)));
});
