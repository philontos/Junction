import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export class ActivationError extends Error {
  constructor(message: string, readonly rolledBack: boolean) { super(message); }
}

async function write(file:string, content:string) {
  await fs.mkdir(path.dirname(file),{recursive:true});
  const temporary=file+'.'+randomUUID();
  try { await fs.writeFile(temporary,content,{mode:0o600,flag:'wx'});await fs.rename(temporary,file); }
  finally { await fs.rm(temporary,{force:true}); }
}

/** The installer owns this one service. Agent/tmux processes are never stopped. */
export async function activateService(options: {
  file:string; content:string; restart:()=>Promise<void>;
  verify:(since:number)=>Promise<void>; verifyPrevious:(since:number)=>Promise<void>;
}) {
  let previous:string|null=null;
  try { previous=await fs.readFile(options.file,'utf8'); } catch(error:any) { if(error.code!=='ENOENT')throw error; }
  try {
    await write(options.file,options.content);
    const since=Date.now();await options.restart();await options.verify(since);
  } catch(error:any) {
    let rolledBack=false;
    if(previous!==null)try {
      await write(options.file,previous);
      const since=Date.now();await options.restart();await options.verifyPrevious(since);rolledBack=true;
    } catch { /* The previous file remains available even if startup needs manual repair. */ }
    throw new ActivationError((rolledBack ? '新版本未能通过验证，已恢复原节点版本。' : '节点未完成上线验证，请查看本机安装日志后重试。')+' '+String(error?.message || error),rolledBack);
  }
}
