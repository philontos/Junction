import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const data = path.join(root, '.local/dev');
const workbenchPort = Number(process.env.WORKBENCH_PORT || 3100);
if (!Number.isInteger(workbenchPort) || workbenchPort < 1024 || workbenchPort > 65535) throw Error('Use a port between 1024 and 65535.');
const listener = net.createServer();
await new Promise((resolve, reject) => { listener.once('error', () => reject(Error('Workbench port is occupied. Set WORKBENCH_PORT.'))); listener.listen(workbenchPort, '127.0.0.1', resolve); });
await new Promise(resolve => listener.close(resolve));
fs.mkdirSync(data, { recursive: true, mode: 0o700 });
const children = [];
let stopping = false;
function stop(code = 0) {
  if (stopping) return; stopping = true; process.exitCode = code;
  for (const child of children) child.kill('SIGTERM');
  setTimeout(() => { for (const child of children) if (child.exitCode === null) child.kill('SIGKILL'); }, 5000).unref();
}
const start = (bin, args, env = {}) => {
  const child = spawn(bin, args, { cwd: root, stdio: 'inherit', env: { ...process.env, ...env } }); children.push(child);
  child.on('error', error => { console.error(error.message); stop(1); });
  child.on('exit', code => { if (!stopping) stop(code || 1); }); return child;
};
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => stop());
start(process.execPath, ['--import', 'tsx', 'apps/workbench/server/index.ts'], {
  HOST: '127.0.0.1', HOSTS: process.env.WORKBENCH_HOSTS || '127.0.0.1', PORT: String(workbenchPort),
  TASK_DISPATCHER_DATA_DIR: path.join(data, 'workbench'), SWITCHYARD_NODE_CONFIG: '', SWITCHYARD_CLOUD_MANAGED: '',
});
console.log(`Workbench: http://127.0.0.1:${workbenchPort}\nData: ${data}\nCtrl+C stops this server; existing tmux tasks are preserved.`);
