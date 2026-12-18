export const MAX_MATH_LENGTH = 8192;

function endOfMath(source, start, close) {
  let braces = 0;
  const limit = Math.min(source.length, start + MAX_MATH_LENGTH + close.length);
  for (let i = start; i < limit; i++) {
    if (close === '$' && source[i] === '\n') return -1;
    if (!braces && source.startsWith(close, i)) {
      if (close !== '$' || (!/\s/.test(source[i - 1]) && !/[\d$]/.test(source[i + 1] || ''))) return i;
      return -1; // Do not bridge currency amounts to a later, unrelated formula.
    }
    if (source[i] === '\\') { i++; continue; }
    if (source[i] === '{') braces++;
    if (source[i] === '}') braces = Math.max(0, braces - 1);
  }
  return -1;
}

// Protect formulas before Markdown interprets emphasis, pipes or line breaks.
// The replacements exist only in this rendering pass; source history is intact.
export function protectMath(source) {
  source = String(source || '').replaceAll('\r\n', '\n');
  let prefix = '\uE000math';
  while (source.includes(prefix)) prefix += 'x';
  const expressions = new Map();
  let text = '', i = 0, attempts = 0;
  while (i < source.length) {
    if (!i || source[i - 1] === '\n') {
      const fence = source.slice(i).match(/^[ \t]*(`{3,}|~{3,})[^\n]*(?:\n|$)/);
      if (fence) {
        const closing = new RegExp('^[ \\t]*' + fence[1][0] + '{' + fence[1].length + ',}[^\\n]*(?:\\n|$)', 'gm');
        closing.lastIndex = i + fence[0].length;
        const match = closing.exec(source), end = match ? match.index + match[0].length : source.length;
        text += source.slice(i, end); i = end; continue;
      }
    }
    // Inline code (including multiple-backtick spans) and link destinations
    // remain literal. Math in a link's visible label can still be rendered.
    if (source[i] === '`') {
      const marker = source.slice(i).match(/^`+/)[0];
      const end = source.indexOf(marker, i + marker.length);
      if (end >= 0) { text += source.slice(i, end + marker.length); i = end + marker.length; continue; }
    }
    if (source.startsWith('](', i)) {
      const end = source.indexOf(')', i + 2);
      if (end >= 0) { text += source.slice(i, end + 1); i = end + 1; continue; }
    }
    const open = source.startsWith('\\[', i) ? '\\[' : source.startsWith('\\(', i) ? '\\('
      : source.startsWith('$$', i) ? '$$' : source[i] === '$' && !/\s/.test(source[i + 1] || ' ') ? '$' : null;
    if (open && attempts++ < 256) {
      const close = ({ '\\[':'\\]', '\\(':'\\)', '$$':'$$', '$':'$' })[open];
      const end = endOfMath(source, i + open.length, close);
      if (end >= 0) {
        const raw = source.slice(i, end + close.length), tex = source.slice(i + open.length, end);
        if (tex.trim() && tex.length <= MAX_MATH_LENGTH) {
          const token = prefix + expressions.size + '\uE001', display = open === '\\[' || open === '$$';
          expressions.set(token, { tex, raw, display });
          text += display ? '\n\n' + token + '\n\n' : token;
          i = end + close.length; continue;
        }
      }
    }
    // An escaped delimiter (e.g. \\$5 or \\\\(literal)) is never an opener.
    if (source[i] === '\\' && i + 1 < source.length) { text += source.slice(i, i + 2); i += 2; }
    else text += source[i++];
  }
  return { text, expressions, tokenPattern: prefix + '\\d+\uE001' };
}
