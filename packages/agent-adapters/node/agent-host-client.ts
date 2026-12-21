import net from 'node:net';
import { AgentOperationError, type AgentCapabilities, type AgentEvent, type AgentInteraction, type AgentItem, type AgentModel, type AgentSession, type AgentState } from './session.js';
export type HostBinding = { threadId: string; cwd: string; socket: string; token: string };

// A private owner-local transport; no browser chooses the socket or credentials.
export class AgentHostClient implements AgentSession {
  commands: AgentSession['commands'] = [];
  capabilities: AgentCapabilities = {};
  state: AgentState;
  interactions = new Map<string, AgentInteraction>();
  private catalog: AgentModel[] = [];
  private connection?: net.Socket;
  private pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>; write: boolean }>();
  private nextId = 0;
  private closed = false;
  constructor(private binding: HostBinding, private emit: (event: AgentEvent) => void) {
    this.state = { threadId: binding.threadId, model: '', effort: null, status: 'connecting', turnId: null };
  }
  async open() {
    for (let attempt = 0; ; attempt++) {
      try {
        this.connection = await new Promise<net.Socket>((resolve, reject) => {
          const socket = net.createConnection(this.binding.socket);
          socket.once('error', reject); socket.once('connect', () => { socket.removeListener('error', reject); resolve(socket); });
        }); break;
      } catch (error) {
        if (attempt >= 40 || this.closed) throw new AgentOperationError('无法连接此任务的 Agent 进程，请确认任务仍在运行。');
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    }
    let buffer = '';
    this.connection.setEncoding('utf8');
    this.connection.on('data', chunk => {
      buffer += chunk;
      if (buffer.length > 64 * 1024 * 1024) { this.connection?.destroy(); return; }
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        try { this.receive(JSON.parse(line)); } catch { this.connection?.destroy(); return; }
      }
    });
    this.connection.on('error', () => this.disconnected());
    this.connection.on('close', () => this.disconnected());
    const ready = await this.request('open', {});
    if (ready.state.threadId !== this.binding.threadId || ready.cwd !== this.binding.cwd) { this.close(); throw Error('会话绑定与此任务不匹配。'); }
    this.state = ready.state; this.commands = ready.commands; this.capabilities = ready.capabilities;
    this.catalog = ready.models;
    this.interactions = new Map(ready.interactions.map((i: AgentInteraction) => [i.id, i]));
    // A node reconnect can miss live acknowledgements from the task-owned host.
    // Older hosts omit this additive field; never replay an input to recover it.
    if (Array.isArray(ready.acknowledgedInputs)) for (const id of ready.acknowledgedInputs.slice(-1000)) {
      if (typeof id === 'string' && id.length <= 128) this.emit({ type: 'input-ack', id });
    }
  }
  private receive(frame: any) {
    if (frame.type === 'response') {
      const pending = this.pending.get(frame.id); if (!pending) return;
      this.pending.delete(frame.id); clearTimeout(pending.timer);
      frame.error ? pending.reject(new AgentOperationError(frame.error, !!frame.uncertain)) : pending.resolve(frame.result);
    } else if (frame.type === 'event') {
      const event = frame.event as AgentEvent;
      if (event.type === 'state') this.state = event.state;
      if (event.type === 'interaction') this.interactions.set(event.interaction.id, event.interaction);
      if (event.type === 'resolved') this.interactions.delete(event.id);
      this.emit(event);
    }
  }
  private disconnected() {
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new AgentOperationError('Agent 连接已断开。', pending.write)); }
    this.pending.clear();
    if (!this.closed) { this.closed = true; this.emit({ type: 'offline', message: 'Agent 连接已断开，正在重新连接。' }); }
  }
  request(operation: string, args: unknown, write = false): Promise<any> {
    if (this.closed || !this.connection || this.connection.destroyed) return Promise.reject(new AgentOperationError('Agent 尚未连接。'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new AgentOperationError('Agent 响应超时。', write)); }, 30000);
      this.pending.set(id, { resolve, reject, timer, write });
      this.connection!.write(JSON.stringify({ id, token: this.binding.token, operation, args }) + '\n');
    });
  }
  async models() { return this.catalog; }
  history(cursor?: string | null, limit?: number): Promise<{ items: AgentItem[]; cursor: string | null }> { return this.request('history', { cursor, limit }); }
  item(id: string, turnId: string): Promise<AgentItem> { return this.request('item', { id, turnId }); }
  submit(id: string, text: string, images: string[], selection?: { model: string; effort?: string | null }): Promise<void> { return this.request('submit', { id, text, images, selection }, true); }
  interrupt(): Promise<void> { return this.request('interrupt', {}, true); }
  compact(): Promise<void> { return this.request('compact', {}, true); }
  review(): Promise<void> { return this.request('review', {}, true); }
  status(options?: { quota?: boolean }): Promise<Record<string, unknown>> { return this.request('status', { quota: options?.quota === true }); }
  answer(id: string, answer: unknown): Promise<void> { return this.request('answer', { id, answer }, true); }
  close() { this.closed = true; this.connection?.destroy(); this.disconnected(); }
}
