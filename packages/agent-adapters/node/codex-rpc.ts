import { spawn } from "node:child_process";
import { Duplex } from "node:stream";
import WebSocket from "ws";

export class RpcError extends Error {
  constructor(message: string, public uncertain = false) { super(message); }
}

// `app-server proxy` is a byte tunnel to the local control socket, not JSONL.
// WebSocket performs its HTTP upgrade over that tunnel. Killing this owned
// proxy only disconnects our client; it never stops the shared Codex daemon.
export class CodexRpc {
  private nextId = 0;
  private pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private child;
  private ws: WebSocket;
  private ready: Promise<void>;
  private rejectReady: (error: Error) => void = () => {};
  private closed = false;
  constructor(private receive: (message: any) => void, private offline: () => void,
    options: { binary?: string; socket?: string; env?: NodeJS.ProcessEnv; cwd?: string; connectTimeoutMs?: number } = {}) {
    this.child = spawn(options.binary || "codex", ["app-server", "proxy", ...(options.socket ? ["--sock", options.socket] : [])], {
      env: options.env || process.env, cwd: options.cwd, stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stderr.resume(); // Never expose daemon diagnostics or credentials to a browser.
    this.ws = new WebSocket("ws://localhost/", {
      createConnection: () => Duplex.from({ readable: this.child.stdout, writable: this.child.stdin }),
      maxPayload: 64 * 1024 * 1024, handshakeTimeout: 10000,
    });
    this.ready = new Promise((resolve, reject) => {
      this.rejectReady = reject;
      this.ws.once("open", resolve);
      this.ws.once("error", () => reject(new RpcError("无法连接 Codex 会话服务，请确认 Codex 正在运行且支持 App Server。")));
      this.ws.once("close", () => reject(new RpcError("Codex 会话服务已断开。")));
    });
    // A proxy can accept stdin without ever upgrading (e.g. an older daemon).
    // Bound readiness as well as requests; ws's timeout alone misses that case.
    const connecting = setTimeout(() => this.close(), options.connectTimeoutMs ?? 10000);
    void this.ready.then(() => clearTimeout(connecting), () => clearTimeout(connecting));
    // A failure can precede the first request; always consume that rejection.
    void this.ready.catch(() => {});
    this.ws.on("message", raw => {
      let message: any;
      try { message = JSON.parse(raw.toString()); } catch { this.close(); return; }
      if (!message || typeof message !== "object" || Array.isArray(message)) { this.close(); return; }
      if (message.method) { this.receive(message); return; }
      const pending = this.pending.get(message.id);
      if (!pending) return;
      clearTimeout(pending.timer); this.pending.delete(message.id);
      if (message.error) pending.reject(new RpcError(String(message.error.message || "Codex 操作失败")));
      else pending.resolve(message.result);
    });
    this.ws.on("close", () => this.close());
    this.child.on("error", () => this.close());
    this.child.on("exit", () => this.close());
  }
  async request(method: string, params: unknown = {}): Promise<any> {
    await this.ready;
    if (this.closed || this.pending.size >= 64) throw new RpcError("Codex 连接不可用或请求过多。", true);
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.pending.delete(id); reject(new RpcError("Codex 操作超时，结果尚未确认。", true));
      }, 30000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }), error => {
        if (error) this.close();
      });
    });
  }
  send(message: object) {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) throw new RpcError("Codex 连接已断开。", true);
    this.ws.send(JSON.stringify(message));
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.rejectReady(new RpcError("Codex 会话服务连接失败，请稍后重试。"));
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer); pending.reject(new RpcError("连接中断，操作结果尚未确认。", true));
    }
    this.pending.clear(); this.ws.terminate(); this.child.kill(); this.offline();
  }
}
