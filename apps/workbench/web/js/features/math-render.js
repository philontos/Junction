let pending = null, engine = null;
const stylesheet = '/vendor/katex-0.19.1/katex.min.css';
function loadStyles() {
  if (document.getElementById('junction-math-style')?.sheet) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const link = document.createElement('link');
    link.id = 'junction-math-style'; link.rel = 'stylesheet'; link.href = stylesheet;
    const timer = setTimeout(() => { link.remove(); reject(new Error('math stylesheet timeout')); }, 15000);
    link.onload = () => { clearTimeout(timer); resolve(); };
    link.onerror = () => { clearTimeout(timer); link.remove(); reject(new Error('math stylesheet unavailable')); };
    document.head.append(link);
  });
}
function load() {
  if (!pending) pending = Promise.all([import('../../vendor/katex-0.19.1/katex.mjs'), loadStyles()])
    .then(([module]) => { engine = module.default; })
    .catch(error => { pending = null; throw error; });
  return pending;
}
function render(node, expression) {
  try {
    // Render only math; commands that create links, HTML or remote images are
    // untrusted. Fresh macros prevent one message from changing another.
    engine.render(expression.tex, node, { displayMode:expression.display, output:'htmlAndMathml',
      throwOnError:true, trust:false, strict:'ignore', maxExpand:500, maxSize:20, macros:{} });
    node.dataset.mathState = 'ready';
  } catch {
    node.textContent = expression.raw; node.dataset.mathState = 'invalid';
    node.title = '公式暂无法排版，已保留原文。';
  }
}
export function mathNode(expression) {
  const node = document.createElement(expression.display ? 'div' : 'span');
  node.className = expression.display ? 'jx-math jx-math-block' : 'jx-math jx-math-inline';
  node.textContent = expression.raw; node.dataset.mathState = 'loading';
  if (expression.display) { node.tabIndex = 0; node.setAttribute('role', 'region'); node.setAttribute('aria-label', '公式'); }
  if (engine) render(node, expression);
  else void load().then(() => {
    // A streamed revision may have replaced this fragment while assets loaded.
    if (node.isConnected) render(node, expression);
  }).catch(() => { node.dataset.mathState = 'unavailable'; node.title = '公式组件暂未加载，已保留原文。'; });
  return node;
}
