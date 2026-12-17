let pending;
export const terminalAssetsReady = () => !!(globalThis.Terminal && globalThis.FitAddon);

// The release builder fingerprints these inert URLs along with the HTML.
// Ordinary Agent conversations never download or compile the terminal runtime.
export function loadTerminalAssets() {
  if (terminalAssetsReady()) return Promise.resolve();
  if (pending) return pending;
  const assets = document.getElementById('terminal-assets').content;
  const load = source => new Promise((resolve, reject) => {
    const node = source.cloneNode(true);
    const timer = setTimeout(() => { node.remove(); reject(new Error('终端组件加载超时，请重试。')); }, 15000);
    node.onload = () => { clearTimeout(timer); resolve(); };
    node.onerror = () => { clearTimeout(timer); node.remove(); reject(new Error('终端组件加载失败，请重试。')); };
    document.head.append(node);
  });
  pending = (async () => {
    await load(assets.querySelector('link'));
    for (const source of assets.querySelectorAll('script')) await load(source);
    if (!terminalAssetsReady()) throw new Error('终端组件不可用，请重试。');
  })().catch(error => { pending = null; throw error; });
  return pending;
}
