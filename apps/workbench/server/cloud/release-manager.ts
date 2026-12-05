import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import type { SessionRelease } from './release-usage.js';

const execute = promisify(execFile);
const releaseName = /^[a-f0-9]{64}(?:-node\d+(?:-repair-\d+)?)?$/;
export interface ReleaseTask { id: number; session: string; title: string }
export interface ReleaseEntry {
  id: string; revision: string | null; version: string | null; bytes: number | null; installed_at: number;
  reasons: string[]; tasks: { id: number; title: string }[]; processes: number[]; can_delete: boolean;
}
export interface ReleaseManagerOptions {
  nodeHome: string; currentRoot: string; dataDir: string; tasks: () => ReleaseTask[];
  run?: (command: string, args: string[]) => Promise<string>;
  now?: () => number;
  serviceFile?: string;
}
export interface ReleaseCleanup {
  id:string; status:'running'|'complete'; total:number; processed:number; deleted:number; reclaimed_bytes:number;
  skipped:{id:string;reason:string}[]; started_at:number; finished_at?:number;
}
const inside = (parent: string, file: string) => file === parent || file.startsWith(parent + path.sep);
const runCommand = async (command: string, args: string[]) => (await execute(command,args,{ timeout:10000, maxBuffer:8*1024*1024 })).stdout;

export class ReleaseManager {
  private deleting = false;
  private cleanupJob:ReleaseCleanup|null = null;
  constructor(private readonly options: ReleaseManagerOptions) {}

  async list() { return {...await this.inspect(false),cleanup:this.cleanupStatus()}; }
  cleanupStatus() { return this.cleanupJob ? structuredClone(this.cleanupJob) : null; }
  startCleanup(ids:unknown) {
    if(!Array.isArray(ids) || !ids.length || ids.length>500 || ids.some(id=>typeof id!=='string' || !releaseName.test(id)))throw Error('请选择有效的待清理版本。');
    if(this.deleting || this.cleanupJob?.status==='running')throw Error('已有版本正在清理，请等待完成。');
    const selected=[...new Set(ids)] as string[];
    const job:ReleaseCleanup={id:randomUUID(),status:'running',total:selected.length,processed:0,deleted:0,reclaimed_bytes:0,
      skipped:[],started_at:Date.now()};
    this.cleanupJob=job;
    // The job lives on the node, so closing or refreshing the page does not
    // cancel or replay deletions. Only the explicitly confirmed IDs are used.
    void (async()=>{
      try {
        for(const id of selected) {
          try { const result=await this.removeRelease(id);job.deleted++;job.reclaimed_bytes+=result.bytes || 0; }
          catch(error:any) { job.skipped.push({id,reason:String(error?.message || error)}); }
          job.processed++;
        }
      } finally { job.status='complete';job.finished_at=Date.now(); }
    })();
    return this.cleanupStatus()!;
  }

  private async inspect(ownInstallLock: boolean): Promise<{ items: ReleaseEntry[]; checked_at: number; complete: boolean }> {
    const { nodeHome, currentRoot, dataDir } = this.options;
    const run = this.options.run || runCommand, now = this.options.now?.() ?? Date.now();
    const releases = await fs.realpath(path.join(nodeHome,'releases'));
    // Only manage the release collection which owns this running workbench.
    const current = await fs.realpath(path.resolve(currentRoot,'../..'));
    if (path.dirname(current) !== releases || !releaseName.test(path.basename(current))) throw Error('此节点不是通过版本包安装，请先使用云端安装引导。');
    const directories = (await fs.readdir(releases,{withFileTypes:true})).filter(p => p.isDirectory() && releaseName.test(p.name));
    const tasks = this.options.tasks(), taskBySession = new Map(tasks.map(t => [t.session,t]));
    const usage = new Map<string, { tasks:Set<number>; pids:Set<number>; reasons:Set<string> }>();
    const get = (id:string) => { if (!usage.has(id)) usage.set(id,{ tasks:new Set(), pids:new Set(), reasons:new Set() }); return usage.get(id)!; };
    get(path.basename(current)).reasons.add('current');
    const prefixes=[...new Set([releases,path.resolve(nodeHome,'releases')])];
    const idsIn = (value:string) => directories.filter(d => prefixes.some(prefix=>value.includes(path.join(prefix,d.name) + '/') || value.endsWith(path.join(prefix,d.name)))).map(d => d.name);
    let complete = true;
    const activeSessions = new Set<string>();
    const observations = await Promise.allSettled([
      run('ps',['-axo','pid=,command=']),
      run('tmux',['list-panes','-a','-F','#{session_name}|#{pane_pid}|#{pane_dead}|#{pane_start_command}']),
      run('du',['-sk',...directories.map(d => path.join(releases,d.name))]),
    ]);
    if (observations[0].status === 'fulfilled') {
      for (const line of observations[0].value.split('\n')) {
        const match = /^\s*(\d+)\s+(.*)$/.exec(line); if (!match) continue;
        for (const id of idsIn(match[2])) get(id).pids.add(Number(match[1]));
      }
    } else complete = false;
    if (observations[1].status === 'fulfilled') {
      for (const line of observations[1].value.split('\n').filter(Boolean)) {
        const match = /^(.*?)\|(\d+)\|([01])\|(.*)$/.exec(line);
        if (!match) { complete=false; continue; }
        if (match[3] === '1') continue;
        activeSessions.add(match[1]);
        for (const id of idsIn(match[4])) {
          get(id).pids.add(Number(match[2]));
          const task=taskBySession.get(match[1]); if(task)get(id).tasks.add(task.id);
        }
      }
    } else if (!/no server running|no sessions|error connecting to .*\(No such file or directory\)/i.test(String(observations[1].reason?.stderr || observations[1].reason))) complete=false;
    const sizes = new Map<string,number>();
    if (observations[2].status === 'fulfilled') for (const line of observations[2].value.split('\n')) {
      const match=/^(\d+)\s+(.+)$/.exec(line); if(match)sizes.set(path.basename(match[2]),Number(match[1])*1024);
    }
    try {
      const metadata = path.join(dataDir,'session-releases');
      for (const name of await fs.readdir(metadata)) {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
        const record = JSON.parse(await fs.readFile(path.join(metadata,name),'utf8')) as SessionRelease;
        if (activeSessions.has(record.session) && releaseName.test(record.release)) {
          const task=taskBySession.get(record.session);
          if(task)get(record.release).tasks.add(task.id);
          else get(record.release).reasons.add('session');
        }
      }
    } catch(error:any) { if(error.code!=='ENOENT')complete=false; }
    // The configured next start and last known-good version also stay available.
    let serviceId=path.basename(nodeHome);
    try { const server=JSON.parse(await fs.readFile(path.join(nodeHome,'node.json'),'utf8')).server;
      if(typeof server==='string')serviceId=createHash('sha256').update(server).digest('hex').slice(0,16);
    } catch {}
    const label='app.switchyard.node.'+serviceId;
    const serviceFile=this.options.serviceFile || (process.platform==='darwin'
      ? path.join(os.homedir(),'Library/LaunchAgents',label+'.plist')
      : path.join(os.homedir(),'.config/systemd/user',label+'.service'));
    for (const [file,reason] of [[path.join(nodeHome,'runtime.json'),'current'],[serviceFile,'configured'],[path.join(nodeHome,'rollback-release.json'),'rollback']]) {
      try { for(const id of idsIn(await fs.readFile(file,'utf8')))get(id).reasons.add(reason); }
      catch(error:any) { if(error.code!=='ENOENT')complete=false; }
    }
    let installing=false;
    try { await fs.access(path.join(nodeHome,'install/lock')); installing=!ownInstallLock; }
    catch(error:any) { if(error.code!=='ENOENT')complete=false; }
    for (const directory of directories) {
      // Some early/debug installs borrowed another release's dependencies.
      try {
        const modules=await fs.realpath(path.join(releases,directory.name,'node_modules'));
        for(const id of idsIn(modules))if(id!==directory.name)get(id).reasons.add('dependency');
      } catch(error:any) { if(error.code!=='ENOENT')complete=false; }
    }
    const items:ReleaseEntry[]=[];
    for (const dir of directories) {
      const full=path.join(releases,dir.name), stat=await fs.lstat(full);
      let revision:string|null=null, version:string|null=null;
      try {
        const sourceFile=await fs.access(path.join(full,'release-source.json')).then(()=> 'release-source.json',()=> 'release.json');
        const source=JSON.parse(await fs.readFile(path.join(full,sourceFile),'utf8'));
        if(/^[a-f0-9]{40}$/.test(source.revision))revision=source.revision;
        if(typeof source.version==='string' && source.version.length<65)version=source.version;
      } catch {}
      const refs=get(dir.name);
      if(refs.pids.size)refs.reasons.add('process');
      if(refs.tasks.size)refs.reasons.add('task');
      if(installing)refs.reasons.add('installing');
      // The shared lock protects active installs. An abandoned or legacy
      // directory without .installed can still be cleaned after this grace.
      if(now-stat.mtimeMs<3600000)refs.reasons.add('preparing');
      if(!complete)refs.reasons.add('unknown');
      items.push({id:dir.name,revision,version,bytes:sizes.get(dir.name) ?? null,installed_at:stat.mtimeMs,
        reasons:[...refs.reasons],tasks:tasks.filter(t=>refs.tasks.has(t.id)).map(t=>({id:t.id,title:t.title})),
        processes:[...refs.pids],can_delete:refs.reasons.size===0});
    }
    items.sort((a,b)=>b.installed_at-a.installed_at);
    return {items,checked_at:now,complete};
  }

  async remove(id: string) {
    if(this.cleanupJob?.status==='running')throw Error('批量清理正在进行，请等待完成。');
    return this.removeRelease(id);
  }

  private async removeRelease(id:string) {
    if (!releaseName.test(id)) throw Error('版本标识无效。');
    if (this.deleting) throw Error('另一个版本正在清理，请稍后重试。');
    this.deleting=true;
    const lock=path.join(this.options.nodeHome,'install/lock');
    let locked=false;
    try {
      await fs.mkdir(path.dirname(lock),{recursive:true,mode:0o700});
      try { await fs.mkdir(lock,{mode:0o700}); locked=true; }
      catch(error:any) { if(error.code==='EEXIST')throw Error('节点正在安装或升级，请稍后再清理。'); throw error; }
      await fs.writeFile(path.join(lock,'pid'),String(process.pid),{flag:'wx',mode:0o600});
      // Recheck at the moment of deletion, never trust the browser's old list.
      const entry=(await this.inspect(true)).items.find(item=>item.id===id);
      if(!entry?.can_delete)throw Error('此版本仍在使用、被保留或状态待核实，无法删除。');
      const root=await fs.realpath(path.join(this.options.nodeHome,'releases')), target=path.join(root,id);
      const stat=await fs.lstat(target);
      if(stat.isSymbolicLink() || !stat.isDirectory() || !inside(root,await fs.realpath(target)))throw Error('版本目录已变化，请重新检查。');
      await fs.rm(target,{recursive:true});
      return {deleted:id,bytes:entry.bytes};
    } finally {
      try { if(locked){await fs.rm(path.join(lock,'pid'),{force:true});await fs.rmdir(lock);} }
      finally { this.deleting=false; }
    }
  }
}
