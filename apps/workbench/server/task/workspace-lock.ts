// Serialize joining and deleting a registered workspace on this node. This is
// lifecycle coordination, not a filesystem sandbox for native agent processes.
const queues=new Map<number,Promise<unknown>>();
export async function withWorkspaceLock<T>(id:number,work:()=>Promise<T>):Promise<T> {
  const previous=queues.get(id) || Promise.resolve();
  const next=previous.catch(()=>{}).then(work);
  queues.set(id,next);
  try{return await next;}finally{if(queues.get(id)===next)queues.delete(id);}
}
