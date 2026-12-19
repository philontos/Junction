import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { installReleaseDependencies, runtimeProbe } from './release-dependencies.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'junction-dependencies-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const runtime = { node: 'v24.15.0', abi: '137', platform: 'linux', arch: 'x64', os: 'fixture-os', libc: '2.34' };
  const commands = [], reports = [];
  let npmVersion = '11.9.0', installFailure = false;
  async function write(directory, file, text) {
    const target = path.join(directory, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, text);
  }
  async function source(name, code = 'new workspace code') {
    const directory = path.join(root, name);
    await write(directory, 'package.json', JSON.stringify({ workspaces: ['apps/workbench'], scripts: { postinstall: 'node deploy/postinstall.mjs' } }));
    await write(directory, 'apps/workbench/package.json', JSON.stringify({ name: '@fixture/workbench', version: '1.0.0' }));
    await write(directory, 'apps/workbench/index.js', code);
    await write(directory, 'package-lock.json', JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'apps/workbench': {}, 'node_modules/@fixture/workbench': { link: true, resolved: 'apps/workbench' } } }));
    await write(directory, 'deploy/postinstall.mjs', '// fixture install hook');
    return directory;
  }
  const run = async (command, args, settings = {}) => {
    commands.push({ command, args, cwd: settings.cwd });
    if (args[0] === '--print' && args[1] === runtimeProbe) return { stdout: JSON.stringify(runtime) };
    if (args[0] === '--version') return { stdout: npmVersion };
    if (args[0] === 'config') return { stdout: path.join(root, args[2] + '.npmrc') };
    if (args[0] === 'ci') {
      if (installFailure) throw Error('synthetic install failure');
      const directory = settings.cwd;
      await write(directory, 'node_modules/tool/index.js', 'verified binary');
      await write(directory, 'apps/workbench/node_modules/nested/index.js', 'verified nested binary');
      await fs.mkdir(path.join(directory, 'node_modules/@fixture'), { recursive: true });
      await fs.mkdir(path.join(directory, 'node_modules/.bin'), { recursive: true });
      await fs.symlink('../../apps/workbench', path.join(directory, 'node_modules/@fixture/workbench'));
      await fs.symlink('../tool/index.js', path.join(directory, 'node_modules/.bin/tool'));
    }
    return { stdout: '' };
  };
  const verify = async directory => {
    assert.equal(await fs.readFile(path.join(directory, 'node_modules/tool/index.js'), 'utf8'), 'verified binary');
    assert.equal(await fs.readFile(path.join(directory, 'apps/workbench/node_modules/nested/index.js'), 'utf8'), 'verified nested binary');
  };
  const install = async (directory, previous, overrides = {}) => installReleaseDependencies({
    directory, previous, node: 'node', npm: 'npm', run, verify, env: {}, report: event => reports.push(event), ...overrides,
  });
  const old = await source('old', 'old workspace code');
  assert.equal((await install(old)).mode, 'installed');
  await write(old, '.installed', '');
  return { root, old, source, write, install, runtime, commands, reports,
    setNpmVersion(value) { npmVersion = value; }, failInstall() { installFailure = true; },
    installs: () => commands.filter(command => command.args[0] === 'ci').length };
}

test('reuse relocates workspaces and binaries into an independent release without npm ci', async t => {
  const f = await fixture(t), next = await f.source('next');
  const result = await f.install(next, f.old);
  assert.equal(result.mode, 'reused'); assert.equal(f.installs(), 1);
  assert.ok(result.copy_ms >= 0 && result.verify_ms >= 0 && result.duration_ms >= 0);
  assert.ok(f.commands.some(command => command.cwd === next && command.args[0] === 'deploy/postinstall.mjs'));
  assert.equal(await fs.readFile(path.join(next, 'node_modules/@fixture/workbench/index.js'), 'utf8'), 'new workspace code');
  assert.equal(await fs.readlink(path.join(next, 'node_modules/@fixture/workbench')), '../../apps/workbench');
  const file = 'node_modules/tool/index.js';
  assert.notEqual((await fs.stat(path.join(f.old, file))).ino, (await fs.stat(path.join(next, file))).ino, 'copies are not hard links');
  await fs.writeFile(path.join(next, file), 'changed only in next');
  assert.equal(await fs.readFile(path.join(f.old, file), 'utf8'), 'verified binary');
  await fs.rm(f.old, { recursive: true });
  assert.equal(await fs.readFile(path.join(next, 'node_modules/.bin/tool'), 'utf8'), 'changed only in next');
  assert.equal(await fs.readFile(path.join(next, 'node_modules/@fixture/workbench/index.js'), 'utf8'), 'new workspace code');
});

test('dependency, install-script, configuration and runtime changes invalidate reuse', async t => {
  const cases = {
    lock: async (f, next) => { const file = path.join(next, 'package-lock.json'); const lock = JSON.parse(await fs.readFile(file)); lock.packages['node_modules/new'] = { version: '1.0.0' }; await fs.writeFile(file, JSON.stringify(lock)); },
    workspace: (f, next) => f.write(next, 'apps/workbench/package.json', '{"name":"@fixture/workbench","version":"2.0.0"}'),
    hook: (f, next) => f.write(next, 'deploy/postinstall.mjs', '// changed install behavior'),
    projectConfig: (f, next) => f.write(next, '.npmrc', 'legacy-peer-deps=true'),
    userConfig: f => f.write(f.root, 'userconfig.npmrc', 'registry=https://example.invalid'),
    node: f => { f.runtime.node = 'v24.16.0'; },
    abi: f => { f.runtime.abi = '999'; },
    architecture: f => { f.runtime.arch = 'arm64'; },
    platform: f => { f.runtime.platform = 'darwin'; },
    os: f => { f.runtime.os = 'updated-os'; },
    libc: f => { f.runtime.libc = '2.35'; },
    npm: f => f.setNpmVersion('12.0.0'),
  };
  for (const [name, mutate] of Object.entries(cases)) await t.test(name, async t => {
    const f = await fixture(t), next = await f.source('next');
    await mutate(f, next);
    assert.equal((await f.install(next, f.old)).mode, 'installed');
    assert.equal(f.installs(), 2);
  });
  await t.test('environment is fingerprinted without exposing values', async t => {
    const f = await fixture(t), next = await f.source('next');
    assert.equal((await f.install(next, f.old, { env: { NODE_ENV: 'production', npm_config_token: 'fixture-secret' } })).mode, 'installed');
    assert.ok(!JSON.stringify(f.reports).includes('fixture-secret'));
    assert.ok(!(await fs.readFile(path.join(next, '.release-dependencies.json'), 'utf8')).includes('fixture-secret'));
  });
});

test('incomplete, corrupt or non-relocatable dependencies fall back to fresh installation', async t => {
  const cases = {
    missingMarker: f => fs.rm(path.join(f.old, '.release-dependencies.json')),
    malformedMarker: f => f.write(f.old, '.release-dependencies.json', 'invalid'),
    unfinishedRelease: f => fs.rm(path.join(f.old, '.installed')),
    missingWorkspaceDependencies: f => fs.rm(path.join(f.old, 'apps/workbench/node_modules'), { recursive: true }),
    brokenBinary: f => f.write(f.old, 'node_modules/tool/index.js', 'broken'),
    absoluteLink: f => fs.symlink(path.join(f.old, 'node_modules/tool/index.js'), path.join(f.old, 'node_modules/absolute')),
    externalLink: async f => { await f.write(f.root, 'outside', 'outside'); await fs.symlink('../../outside', path.join(f.old, 'node_modules/external')); },
    partialCopy: async (f, next) => { await f.write(next, 'node_modules/tool/index.js', 'conflict'); await f.write(next, 'node_modules/stale', 'stale'); },
  };
  for (const [name, mutate] of Object.entries(cases)) await t.test(name, async t => {
    const f = await fixture(t), next = await f.source('next');
    await mutate(f, next);
    assert.equal((await f.install(next, f.old)).mode, 'installed');
    assert.equal(f.installs(), 2);
    await assert.rejects(fs.access(path.join(next, 'node_modules/stale')), { code: 'ENOENT' });
  });
});

test('unrecognized lifecycle hooks skip reuse and do not record a reusable install', async t => {
  const f = await fixture(t), next = await f.source('next');
  await f.write(next, 'apps/workbench/package.json', JSON.stringify({ scripts: { prepare: 'node build.js' } }));
  assert.equal((await f.install(next, f.old)).mode, 'installed');
  assert.equal(f.installs(), 2);
  await assert.rejects(fs.access(path.join(next, '.release-dependencies.json')), { code: 'ENOENT' });
});

test('failed fallback never changes the previous release or marks the new one verified', async t => {
  const f = await fixture(t), next = await f.source('next');
  const before = await fs.readFile(path.join(f.old, '.release-dependencies.json'), 'utf8');
  await f.write(f.old, 'node_modules/tool/index.js', 'broken');
  f.failInstall();
  await assert.rejects(f.install(next, f.old), /synthetic install failure/);
  assert.equal(await fs.readFile(path.join(f.old, '.release-dependencies.json'), 'utf8'), before);
  assert.equal(await fs.readFile(path.join(f.old, 'node_modules/tool/index.js'), 'utf8'), 'broken');
  await assert.rejects(fs.access(path.join(next, '.release-dependencies.json')), { code: 'ENOENT' });
});
