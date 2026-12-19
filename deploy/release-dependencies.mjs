import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const marker = '.release-dependencies.json';
const schema = 'junction.dependencies/1';
const lifecycle = ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare'];
const inside = (root, file) => { const relative = path.relative(root, file); return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative); };
const optionalRead = async file => { try { return await fs.readFile(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };

// Only these selected runtime fields leave the child process; a full diagnostic
// report would include environment variables and credentials.
export const runtimeProbe = `JSON.stringify({node:process.version,abi:process.versions.modules,platform:process.platform,arch:process.arch,os:require('node:os').release(),libc:process.report.getReport().header.glibcVersionRuntime||null})`;
export async function dependencyContext({ node, npm, run, directory, env = process.env }) {
  const runtime = JSON.parse((await run(node, ['--print', runtimeProbe])).stdout);
  const npmVersion = (await run(npm, ['--version'])).stdout.trim();
  if (!runtime.node || !runtime.abi || !runtime.platform || !runtime.arch || !/^\d+\.\d+\.\d+/.test(npmVersion)) throw Error('Unknown dependency runtime.');
  const config = [];
  for (const kind of ['userconfig', 'globalconfig']) {
    const file = (await run(npm, ['config', 'get', kind], { cwd: directory })).stdout.trim();
    config.push(await optionalRead(file));
  }
  const environment = Object.entries(env).filter(([key]) => /^npm_config_/i.test(key) ||
    ['NODE_ENV', 'NODE_OPTIONS', 'NODE_PATH', 'PATH', 'CC', 'CXX', 'AR', 'MAKE', 'CFLAGS', 'CXXFLAGS', 'CPPFLAGS', 'LDFLAGS',
      'PYTHON', 'GYP_DEFINES', 'LD_LIBRARY_PATH', 'DYLD_LIBRARY_PATH', 'LIBRARY_PATH', 'CPATH', 'PKG_CONFIG_PATH'].includes(key)).sort(([a], [b]) => a.localeCompare(b));
  // Configuration can contain registry credentials. Persist only its digest.
  return { runtime, npmVersion, configuration: createHash('sha256').update(JSON.stringify({ config, environment })).digest('hex') };
}

export async function dependencyProfile(root, context) {
  const manifest = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  const lock = JSON.parse(await fs.readFile(path.join(root, 'package-lock.json'), 'utf8'));
  const workspaces = manifest.workspaces;
  if (lock.lockfileVersion !== 3 || !Array.isArray(workspaces) || workspaces.some(workspace =>
    typeof workspace !== 'string' || !/^[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)*$/.test(workspace) ||
    workspace.split('/').some(part => part === '.' || part === '..' || part === 'node_modules'))) return null;
  const packages = ['', ...new Set(workspaces)].sort();
  // Linked workspace code belongs to the NEW release. Arbitrary local packages
  // or install hooks may compile application sources, so they use a fresh install.
  if (Object.entries(lock.packages || {}).some(([name, item]) =>
    (!name.split('/').includes('node_modules') && !packages.includes(name)) ||
    (item.link && !packages.includes(item.resolved)) ||
    (!item.link && item.resolved && !/^https?:\/\//.test(item.resolved)))) return null;
  const inputs = [];
  for (const directory of packages) {
    const name = path.join(directory, 'package.json');
    const bytes = await fs.readFile(path.join(root, name), 'utf8');
    const pkg = JSON.parse(bytes);
    if (lifecycle.some(hook => pkg.scripts?.[hook] &&
      !(directory === '' && hook === 'postinstall' && pkg.scripts[hook] === 'node deploy/postinstall.mjs'))) return null;
    inputs.push([name, bytes], [path.join(directory, '.npmrc'), await optionalRead(path.join(root, directory, '.npmrc'))]);
  }
  for (const name of ['package-lock.json', 'npm-shrinkwrap.json', 'deploy/postinstall.mjs']) inputs.push([name, await optionalRead(path.join(root, name))]);
  if (inputs.find(([name]) => name === 'npm-shrinkwrap.json')[1] !== null) return null;
  return {
    key: createHash('sha256').update(JSON.stringify({ schema, context, inputs })).digest('hex'),
    directories: packages.map(directory => path.join(directory, 'node_modules')),
  };
}

async function moduleDirectories(root, profile) {
  const directories = [];
  for (const directory of profile.directories) {
    try {
      const stat = await fs.lstat(path.join(root, directory));
      if (!stat.isDirectory()) throw Error('Dependency roots must be independent directories.');
      directories.push(directory);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  if (!directories.includes('node_modules')) throw Error('Missing installed dependencies.');
  return directories;
}

async function checkLinks(root, directories) {
  root = await fs.realpath(root);
  async function visit(directory) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        const target = await fs.readlink(file);
        if (path.isAbsolute(target) || !inside(root, path.resolve(directory, target)) || !inside(root, await fs.realpath(file))) {
          throw Error('Dependencies must not refer to another release.');
        }
      } else if (entry.isDirectory()) await visit(file);
    }
  }
  for (const directory of directories) await visit(path.join(root, directory));
}

/** Copy a compatible, verified install into an owned, freshly unpacked release.
 * No hard links or cross-release module symlinks: either release may be removed.
 * The caller holds the deployment lock and verifies before switching current.
 */
export async function installReleaseDependencies({ directory, previous, node, npm, run, verify, env, report = () => {} }) {
  const started = performance.now();
  let profile, context, reason = 'no-compatible-install';
  try {
    context = await dependencyContext({ node, npm, run, directory, env });
    profile = await dependencyProfile(directory, context);
    if (!profile) reason = 'unsupported-install-hooks-or-layout';
  } catch { reason = 'install-identity-unavailable'; }
  const finish = (mode, timing) => {
    const result = { mode, reason: mode === 'reused' ? 'compatible-install' : reason, ...timing, duration_ms: Math.round(performance.now() - started) };
    report({ phase: 'dependencies', ...result });
    return result;
  };
  const record = async () => {
    if (!profile) return;
    const directories = await moduleDirectories(directory, profile);
    await checkLinks(directory, directories);
    await fs.writeFile(path.join(directory, marker), JSON.stringify({ schema, key: profile.key, directories }) + '\n');
  };
  if (profile && previous) {
    let compatible = false;
    try {
      await fs.access(path.join(previous, '.installed'));
      const installed = JSON.parse(await fs.readFile(path.join(previous, marker), 'utf8'));
      const oldProfile = await dependencyProfile(previous, context);
      const directories = await moduleDirectories(previous, profile);
      compatible = installed.schema === schema && installed.key === profile.key && oldProfile?.key === profile.key &&
        JSON.stringify(installed.directories) === JSON.stringify(directories);
      if (compatible) {
        report({ phase: 'dependencies', step: 'copy-compatible-install' });
        const copied = performance.now();
        await checkLinks(previous, directories);
        for (const modules of directories) {
          await fs.mkdir(path.dirname(path.join(directory, modules)), { recursive: true });
          await fs.cp(path.join(previous, modules), path.join(directory, modules), {
            recursive: true, dereference: false, verbatimSymlinks: true, force: false, errorOnExist: true, mode: constants.COPYFILE_FICLONE,
          });
        }
        // Check relocation before executing any script from the copied tree.
        await checkLinks(directory, directories);
        await run(node, ['deploy/postinstall.mjs'], { cwd: directory });
        const copy_ms = Math.round(performance.now() - copied), checked = performance.now();
        await verify(directory);
        await record();
        return finish('reused', { copy_ms, verify_ms: Math.round(performance.now() - checked) });
      }
    } catch { reason = compatible ? 'reuse-verification-failed' : 'no-compatible-install'; }
    if (compatible) {
      // Only remove dependencies in this invocation's unpublished work directory.
      for (const modules of profile.directories) await fs.rm(path.join(directory, modules), { recursive: true, force: true });
      await fs.rm(path.join(directory, marker), { force: true });
    }
  }
  report({ phase: 'dependencies', step: 'npm-ci', reason });
  const installed = performance.now();
  await run(npm, ['ci', '--no-audit', '--no-fund', '--fetch-timeout=60000', '--fetch-retries=2'], { cwd: directory });
  const install_ms = Math.round(performance.now() - installed), checked = performance.now();
  await verify(directory);
  await record();
  return finish('installed', { install_ms, verify_ms: Math.round(performance.now() - checked) });
}
