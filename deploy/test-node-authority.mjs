import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// No real Agent / tmux integration tests. Every database and native transcript
// in this list is synthetic, with a separate profile for module-level imports.
const data=fs.mkdtempSync(path.join(os.tmpdir(),'junction-authority-check-'));
try {
  const files=[
    'apps/workbench/server/http/node-authority.test.ts',
    'apps/workbench/server/cloud/legacy-workbench.test.ts',
    'apps/workbench/server/cloud/cloud.test.ts',
    'apps/workbench/server/cloud/registration.test.ts',
    'apps/workbench/server/mcp/context-server.test.ts',
    'packages/agent-adapters/node/mcp-registration.test.ts',
    'apps/workbench/server/session/context-share.test.ts',
    'apps/workbench/server/task/panels.test.ts',
    'apps/workbench/server/task/createtask.test.ts',
    'apps/workbench/server/task/directory.test.ts',
    'apps/workbench/server/task/taskmanifest.test.ts',
    'apps/workbench/server/task/references.test.ts',
    'apps/workbench/server/task/cli.test.ts',
    'apps/workbench/server/repo/git.test.ts',
    'apps/workbench/server/agents/pi.test.ts',
    'apps/workbench/web/cloud/local-entry.test.mjs',
    'apps/workbench/web/cloud/workspace-return.test.mjs',
    'apps/workbench/web/cloud/device-routing.test.mjs',
  ];
  const run=args=>{
    const result=spawnSync(process.execPath,['--import','tsx',...args],{stdio:'inherit',env:{...process.env,TASK_DISPATCHER_DATA_DIR:data,SWITCHYARD_NODE_CONFIG:'',INTERACTION_LATENCY_MS:'50'}});
    if(result.error)throw result.error;
    return result.status ?? 1;
  };
  process.exitCode=run(['--test',...files]);
  if(!process.exitCode)process.exitCode=run(['apps/workbench/scripts/interaction-check/node-authority.mjs']);
} finally {fs.rmSync(data,{recursive:true,force:true});}
