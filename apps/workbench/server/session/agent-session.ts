import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import type { AgentEvent, AgentItem, AgentModel, AgentSession } from "@junction/agent-adapters/session";
import { interactiveBinding } from "@junction/agent-adapters/interactive";
import { AgentOperationError, historyPageSize } from "@junction/agent-adapters/session";
import { itemWithText, previewContext } from "@junction/agent-adapters/content";
import { asAgentKind } from "@junction/agent-adapters";
import type { Runner } from "../fleet/runner.js";
import type { Task } from "../core/db.js";
import { taskCwd } from "../task/workspace.js";
import { pastedDest, pasteTargetBase } from "../task/paste.js";

export const AGENT_PROTOCOL = "junction-agent/1";
type Selection = { model: string; effort: string | null };
type Receipt = { type: "receipt"; id: string; state: "pending" | "delivered" | "failed" | "unknown"; error?: string; result?: unknown };
export const previewItem = (item: AgentItem) => ({ ...item, text: item.text.slice(0, 16000), detail: item.detail?.slice(0, 16000),
  context: previewContext(item, item.text.slice(0, 16000), (item.detail || '').slice(0, 16000)),
  textLength: item.text.length, detailLength: item.detail?.length || 0,
  images: item.images?.map(() => ({})) }); // Owner-local paths and data URLs stay on the node.

// One session per owned task, shared by browser tabs. The adapter connection
// survives a browser disconnect, so approvals and operation receipts remain
// queryable. No browser can select a daemon, thread, cwd or RPC method.
export class AgentTaskSession {
  adapter: AgentSession;
  selection: Selection | null = null;
  catalog: AgentModel[] = [];
  private catalogPending: Promise<AgentModel[]> | null = null;
  private catalogLoaded = false;
  private catalogError = "";
  private listeners = new Set<(event: object) => void>();
  private records = new Map<string, { signature: string; operation: string; receipt: Receipt; at: number }>();
  private acknowledgedInputs = new Set<string>();
  private content = new Map<string, AgentItem>();
  private contentBytes = 0;
  private queue = Promise.resolve();
  private closed = false;
  private side: { id: string; session: AgentTaskSession } | null = null;
  touched = Date.now();
  get retained(): boolean { return this.listeners.size > 0 || [...this.records.values()].some(r => r.receipt.state === "pending")
    || !!this.side && (this.side.session.retained || this.side.session.adapter.state.status === "active"); }
  private settingsFile: string;
  constructor(readonly task: Task, private runner: Runner, threadId: string,
    factory: (emit: (event: AgentEvent) => void) => AgentSession, private isSide = false) {
    this.settingsFile = path.join(runner.dataDir, "tasks", String(task.id), "agent-selection.json");
    this.adapter = factory(event => this.event(event));
  }
  async open() {
    await this.adapter.open();
    try {
      const saved = JSON.parse(await fs.readFile(this.settingsFile, "utf8"));
      if (saved.threadId === this.adapter.state.threadId && typeof saved.model === "string") this.selection = { model: saved.model, effort: saved.effort || null };
    } catch { /* No selection for this exact thread. */ }
    // Reading the conversation must not wait for optional model discovery.
    // A restored selection is still validated before any submission uses it.
    void this.models().catch(() => {});
  }
  models(refresh = false): Promise<AgentModel[]> {
    if (this.catalogPending) return this.catalogPending;
    if (this.catalogLoaded && !refresh) return Promise.resolve(this.catalog);
    this.catalogError = "";
    this.catalogPending = this.adapter.models().then(catalog => {
      if (this.closed) throw new Error("会话已断开。");
      this.catalog = catalog; this.catalogLoaded = true;
      if (this.selection && !catalog.some(m => m.id === this.selection!.model && (!this.selection!.effort || m.efforts.includes(this.selection!.effort)))) this.selection = null;
      return catalog;
    }).catch(error => {
      this.catalogLoaded = false; this.catalogError = error instanceof Error ? error.message : "模型列表读取失败。";
      throw error;
    }).finally(() => {
      this.catalogPending = null;
      if (!this.closed) this.emit({ type: "selection", selection: this.selection, models: this.catalog, modelsLoading: false, modelsError: this.catalogError });
    });
    return this.catalogPending;
  }
  get online() { return !this.closed; }
  sideSession(id: string) {
    if (!this.side || this.side.id !== id || !this.side.session.online) throw new Error("此临时旁支已结束，请从主对话重新开启。");
    return this.side.session;
  }
  snapshot() { return { state: this.adapter.state, selection: this.selection, models: this.catalog,
    modelsLoading: !!this.catalogPending, modelsError: this.catalogError,
    interactions: [...this.adapter.interactions.values()], commands: this.adapter.commands.filter(command => !this.isSide || command.kind !== "side"),
    capabilities: this.adapter.capabilities || {}, sideId: this.side?.id || null }; }
  listen(fn: (event: object) => void) { this.touched = Date.now(); this.listeners.add(fn); return () => { this.touched = Date.now(); this.listeners.delete(fn); }; }
  close() { this.closed = true; this.side?.session.close(); this.side = null; this.adapter.close(); this.listeners.clear(); this.content.clear(); this.contentBytes = 0; }
  private emit(event: object) { for (const listener of this.listeners) listener(event); }
  private confirmInput(item: AgentItem) {
    if (item.kind !== "user" || !item.clientId) return;
    this.confirmInputId(item.clientId);
  }
  private confirmInputId(id: string) {
    const entry = this.records.get(id);
    if (entry && entry.operation !== "submit") return;
    if (this.acknowledgedInputs.has(id)) return;
    this.acknowledgedInputs.add(id);
    while (this.acknowledgedInputs.size > 1000) this.acknowledgedInputs.delete(this.acknowledgedInputs.values().next().value!);
    const receipt: Receipt = { type: "receipt", id, state: "delivered" };
    if (entry) entry.receipt = receipt;
    this.emit(receipt);
  }
  private remember(item: AgentItem) {
    this.confirmInput(item);
    const old = this.content.get(item.id);
    if (old) this.contentBytes -= old.text.length + (old.detail?.length || 0);
    this.content.set(item.id, item); this.contentBytes += item.text.length + (item.detail?.length || 0);
    while ((this.content.size > 1000 || this.contentBytes > 32 * 1024 * 1024) && this.content.size > 1) {
      const [key, row] = this.content.entries().next().value!;
      this.content.delete(key); this.contentBytes -= row.text.length + (row.detail?.length || 0);
    }
  }
  private event(event: AgentEvent) {
    if (this.closed) return;
    if (event.type === "input-ack") this.confirmInputId(event.id);
    else if (event.type === "item") { this.remember(event.item); this.emit({ type: "item", item: previewItem(event.item) }); }
    else if (event.type === "delta") {
      const item = this.content.get(event.id) || { id: event.id, turnId: event.turnId, nativeType: "stream", kind: event.kind, text: "" };
      const previous = item[event.field] || "";
      // Keep the full content; only the preview is bounded. Final item events
      // replace streaming aggregates with the provider's authoritative value.
      this.remember(itemWithText(item, event.field, previous + event.text));
      this.emit({ ...event, text: event.text.slice(0, Math.max(0, 16000 - previous.length)), length: previous.length + event.text.length });
    } else {
      if (event.type === "offline") this.closed = true;
      this.emit(event);
    }
  }
  async history(cursor?: string | null, limit?: number) {
    const page = await this.adapter.history(cursor, historyPageSize(limit));
    for (const item of page.items) {
      this.confirmInput(item);
      if (!this.content.has(item.id)) this.remember(item);
    }
    return { items: page.items.map(previewItem), cursor: page.cursor };
  }
  async item(id: string, turnId: string) {
    const cached = this.content.get(id);
    if (cached?.turnId === turnId) return cached;
    const item = await this.adapter.item(id, turnId); this.remember(item); return item;
  }
  async detail(id: string, turnId: string, field: "text" | "detail", offset: number) {
    const item = await this.item(id, turnId), text = item[field] || "";
    return { text: text.slice(offset, offset + 64000), total: text.length, offset };
  }
  async status(options?: { quota?: boolean }) { return { ...await this.adapter.status(options), nextModel: this.selection }; }
  receipt(id: string): Receipt {
    const existing = this.records.get(id)?.receipt;
    if (existing) return existing;
    // A restarted workbench may have history from the still-running host but
    // no in-memory operation ledger. Exact provider acknowledgements and native
    // user IDs are evidence; unrelated output or matching text never is.
    const confirmed = this.acknowledgedInputs.has(id) || [...this.content.values()].some(item => item.kind === "user" && item.clientId === id);
    return { type: "receipt", id, state: confirmed ? "delivered" : "unknown" };
  }
  execute(id: string, operation: string, args: any, alive: () => boolean) {
    const signature = createHash("sha256").update(JSON.stringify([operation, args])).digest("hex");
    const old = this.records.get(id);
    if (old) return old.signature === signature ? old.receipt : { type: "receipt", id, state: "failed", error: "操作编号已被使用。" };
    for (const [key, entry] of this.records) if (entry.receipt.state !== "pending" && (Date.now() - entry.at > 600000 || this.records.size >= 1000)) this.records.delete(key);
    if (this.records.size >= 1000 || [...this.records.values()].filter(r => r.receipt.state === "pending").length >= 32) {
      return { type: "receipt", id, state: "failed", error: "待处理操作过多，请稍后重试。" };
    }
    const entry = { signature, operation, receipt: { type: "receipt", id, state: "pending" } as Receipt, at: Date.now() };
    this.records.set(id, entry);
    const run = async () => {
      try {
        if (!alive() || this.closed) throw new Error("连接已断开，操作未发送。");
        const result = await this.perform(id, operation, args, alive);
        entry.receipt = { type: "receipt", id, state: "delivered", ...(result ? { result } : {}) };
      } catch (error) {
        if (entry.receipt.state !== "delivered") entry.receipt = { type: "receipt", id, state: error instanceof AgentOperationError && error.uncertain ? "unknown" : "failed", error: error instanceof Error ? error.message : "操作失败" };
      }
      this.emit(entry.receipt);
    };
    // Stop/answers must never wait behind an operation that itself needs an answer.
    if (operation === "interrupt" || operation === "answer") void run();
    else this.queue = this.queue.then(run);
    return entry.receipt;
  }
  private async perform(id: string, operation: string, args: any, alive: () => boolean) {
    const capability = ({ submit: "send", side: "fork", model: "models", interrupt: "interrupt", compact: "compact", review: "review", answer: "approvals" } as const)[operation as "submit"];
    if (capability && this.adapter.capabilities?.[capability] === false) throw new Error("此 Agent 尚未提供该能力。输入 /help 查看可用指令。");
    if (operation === "submit" || operation === "side") {
      if (typeof args?.text !== "string" || args.text.length > 256000 || !Array.isArray(args.images) || args.images.length > 8) throw new Error("提交内容无效。");
      const images: string[] = [];
      for (const name of args.images) {
        if (typeof name !== "string" || !/^paste-[\w-]+\.(png|jpe?g|webp|gif)$/.test(name)) throw new Error("图片附件无效。");
        const base = pasteTargetBase(this.task);
        if (!base) throw new Error("任务没有附件目录。");
        const file = pastedDest(base, name, asAgentKind(this.task.agent));
        const stat = await fs.lstat(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 25 * 1024 * 1024) throw new Error("图片附件不可用。");
        images.push(file);
      }
      if (operation === "side") {
        if (this.isSide || !this.adapter.forkSide) throw new Error("此会话尚不支持旁支对话。");
        if (!this.side?.session.online) {
          let child: AgentTaskSession | null = null; const buffered: AgentEvent[] = [];
          const adapter = await this.adapter.forkSide(event => child ? child.event(event) : buffered.push(event));
          child = new AgentTaskSession(this.task, this.runner, adapter.state.threadId, () => adapter, true);
          child.catalog = this.catalog; child.catalogLoaded = this.catalogLoaded;
          if (!child.catalogLoaded) void child.models().catch(() => {});
          for (const event of buffered) child.event(event);
          this.side = { id, session: child };
        }
        if (args.text.trim() || images.length) await this.side.session.adapter.submit(id, args.text, images, this.side.session.selection || undefined);
        this.emit({ type: "side", id, sideId: this.side.id });
        return { sideId: this.side.id };
      }
      if (this.selection) await this.models();
      if (this.closed || !alive()) throw new Error("连接已断开，操作未发送。");
      await this.adapter.submit(id, args.text, images, this.selection || undefined);
    } else if (operation === "model") {
      const catalog = await this.models(true);
      const model = catalog.find(m => m.id === args?.model);
      if (!model || (args.effort != null && !model.efforts.includes(args.effort))) throw new Error("当前账号不支持此模型或推理强度。");
      const selection = { model: model.id, effort: args.effort || model.defaultEffort || null };
      if (!this.isSide) {
        await fs.mkdir(path.dirname(this.settingsFile), { recursive: true, mode: 0o700 });
        await fs.writeFile(this.settingsFile + ".next", JSON.stringify({ threadId: this.adapter.state.threadId, ...selection }), { mode: 0o600 });
        await fs.rename(this.settingsFile + ".next", this.settingsFile);
      }
      this.catalog = catalog; this.selection = selection;
      this.emit({ type: "selection", selection, models: catalog });
    } else if (operation === "interrupt") await this.adapter.interrupt();
    else if (operation === "compact") await this.adapter.compact();
    else if (operation === "review") await this.adapter.review();
    else if (operation === "answer") await this.adapter.answer(args?.id, args?.answer);
    else throw new Error("此命令尚未支持。");
  }
}

export function createAgentSessions(runner: Runner) {
  const sessions = new Map<string, Promise<AgentTaskSession>>();
  const prune = setInterval(() => {
    for (const [key, pending] of sessions) void pending.then(session => {
      if (!session.retained && Date.now() - session.touched > 600000 && sessions.get(key) === pending) {
        session.close(); sessions.delete(key);
      }
    }).catch(() => {});
  }, 60000);
  prune.unref();
  return async (task: Task): Promise<AgentTaskSession> => {
    if (runner.kind !== "local" || task.kind === "local") throw new Error("此任务尚未接入统一会话界面。");
    const key = `${task.id}:${task.session}:${task.created_at}`;
    const existing = sessions.get(key);
    if (existing) { const session = await existing; if (session.online) return session; session.close(); sessions.delete(key); }
    if (sessions.size >= 32) throw new Error("打开的会话过多，请关闭不用的任务后重试。");
    const opening = (async () => {
      const binding = await interactiveBinding(task.agent, runner.dataDir, task.session, taskCwd(task));
      if (!binding) throw new Error("此旧任务仍使用原终端；新建或恢复任务后可使用统一交互。");
      const threadId = binding.threadId;
      const session = new AgentTaskSession(task, runner, threadId, emit => binding.create(emit));
      try { await session.open(); return session; } catch (error) { session.close(); throw error; }
    })();
    sessions.set(key, opening);
    try { return await opening; } catch (error) { if (sessions.get(key) === opening) sessions.delete(key); throw error; }
  };
}
