import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { build } from 'esbuild';

// Content-addressed browser modules eliminate the import waterfall on mobile.
// Source/development URLs stay available; only release HTML uses these entries.
export async function buildWeb(web, output = web) {
  const entries = { main: 'js/main.js', portal: 'cloud/app.js', workspace: 'cloud/workspace-entry.js', local: 'cloud/local-entry.js' };
  const result = await build({
    absWorkingDir: web, entryPoints: entries, outdir: path.join(output, 'built'),
    bundle: true, splitting: true, format: 'esm', target: 'es2022', minify: true,
    entryNames: '[name]-[hash]', chunkNames: 'chunk-[hash]', metafile: true,
  });
  const outputs = result.metafile.outputs;
  const url = file => '/' + path.relative(output, path.resolve(web, file)).split(path.sep).join('/');
  const entry = name => Object.keys(outputs).find(file => outputs[file].entryPoint === entries[name]);
  const names = Object.fromEntries(Object.keys(entries).map(name => [name, url(entry(name))]));
  const modules = new Set();
  function include(file) {
    if (modules.has(file)) return;
    modules.add(file);
    for (const imported of outputs[file].imports) if (!imported.external && imported.kind === 'import-statement') include(imported.path);
  }
  include(entry('main')); include(entry('workspace'));
  const scripts = [];
  for (const file of ['vendor/xterm.js', 'vendor/addon-fit.js', 'vendor/addon-canvas.js']) {
    const bytes = await fs.readFile(path.join(web, file));
    scripts.push('/' + file + '?v=' + crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16));
  }
  const manifest = { entries: names, modules: [...modules].map(url), scripts };
  await fs.mkdir(path.join(output, 'cloud'), { recursive: true });
  await fs.writeFile(path.join(output, 'cloud/workbench-assets.json'), JSON.stringify(manifest) + '\n');
  for (const file of ['index.html', 'cloud/index.html', 'cloud/local-entry.html']) {
    let html = await fs.readFile(path.join(web, file), 'utf8');
    for (const [name, source] of Object.entries(entries)) html = html.replaceAll('/' + source, names[name]);
    // main and workspace share the bundled data module; do not also request its
    // unused source version from the original development preload hint.
    html = html.replace('<link rel="modulepreload" href="/js/core/workbench-data.js" />', '');
    for (const script of scripts) html = html.replaceAll(script.split('?')[0], script);
    await fs.writeFile(path.join(output, file), html);
  }
  return manifest;
}
