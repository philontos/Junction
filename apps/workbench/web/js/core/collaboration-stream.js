import { createAgentChannel } from './agent-channel.js';

// Observe the same native channel as a single-task view. Inputs and commands
// still go through the collaboration service and its durable delivery IDs.
export function createCollaborationStream({resolve,change=()=>{},socket=url=>new WebSocket(url),origin=location.href,visible=()=>!document.hidden}) {
  let enabled=false,ws=null,pending=false,epoch=0,retry=null,timeout=null,heartbeat=null,warm=null,probing=false;
  let path=null,delay=500,started=false,lastEvent=0;
  const channel=createAgentChannel({change:(_state,kind)=>{
    if(kind==='ready')started=true;
    if(kind==='history' && channel.state.error)channel.dismiss();
    change(kind);
    if(['history','loading'].includes(kind) && channel.state.recentPending && !warm && visible())
      warm=setTimeout(()=>{warm=null;if(enabled && visible())void channel.prefetch();},120);
  }});
  function disconnect() {
    epoch++;pending=false;probing=false;
    clearTimeout(timeout);clearTimeout(warm);clearInterval(heartbeat);timeout=warm=heartbeat=null;
    const previous=ws;ws=null;
    if(previous){previous.onopen=previous.onmessage=previous.onclose=previous.onerror=null;previous.close();}
    channel.close();
  }
  function later(ms) {
    if(!enabled || retry)return;
    retry=setTimeout(()=>{retry=null;void connect();},ms);
  }
  function reconnect() {
    disconnect();later(delay);delay=Math.min(15000,delay*2);
  }
  async function probe() {
    if(!enabled || !channel.state.connected || probing || !visible() || Date.now()-lastEvent<10000)return;
    probing=true;const generation=epoch,previous=channel.state.runtime?.status;
    try {
      await channel.request('status');
      if(generation!==epoch)return;
      if(!channel.state.loaded || channel.state.error || previous==='active' && channel.state.runtime?.status==='idle')
        await channel.history(false,{background:true});
    }catch{if(generation===epoch)reconnect();}
    finally{if(generation===epoch)probing=false;}
  }
  async function connect() {
    if(!enabled || ws || pending || retry)return;
    pending=true;const generation=epoch;
    try {
      if(!path){const result=await resolve();if(generation!==epoch || !enabled)return;path=result?.path || null;}
      if(!path){later(30000);return;} // Old/terminal-only nodes keep HTTP history.
      const target=new URL(path,origin),base=new URL(origin);
      if(target.origin!==base.origin || !/^\/nodes\/[^/]+\/pty$/.test(target.pathname)
        || target.searchParams.get('protocol')!=='junction-agent/1')throw Error('会话连接地址无效。');
      target.protocol=target.protocol==='https:'?'wss:':'ws:';
      const connection=ws=socket(target.href),current=()=>enabled && ws===connection;
      connection.onopen=()=>{
        if(!current())return;
        channel.open(data=>{if(!current() || connection.readyState!==1)throw Error('连接中断');connection.send(data);});
      };
      connection.onmessage=event=>{
        if(!current())return;
        let frame;try{frame=JSON.parse(event.data);}catch{reconnect();return;}
        if(['ready','state','item','delta','interaction','resolved'].includes(frame.type))lastEvent=Date.now();
        channel.receive(frame);
        if(frame.type==='ready'){
          clearTimeout(timeout);timeout=null;delay=500;
          clearInterval(heartbeat);heartbeat=setInterval(()=>void probe(),10000);
        }else if(frame.type==='offline' || frame.type==='unavailable'){
          path=null;reconnect();
        }
      };
      connection.onclose=event=>{
        if(!current())return;
        if(event.code===1008)path=null;
        reconnect();
      };
      connection.onerror=()=>{if(current())reconnect();};
      // An open WebSocket without a ready frame is still a stalled connection.
      timeout=setTimeout(()=>{if(current())reconnect();},15000);
    }catch{if(generation===epoch)later(15000);}
    finally{if(generation===epoch)pending=false;}
  }
  return {channel,get started(){return started;},
    start(){enabled=true;void connect();},
    stop(){if(!enabled)return;enabled=false;clearTimeout(retry);retry=null;disconnect();},
    resume(){if(enabled){void connect();void probe();if(channel.state.recentPending)void channel.prefetch();}},
  };
}
