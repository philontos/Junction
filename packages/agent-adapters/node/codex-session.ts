import { itemWithText } from './content.js';
import fs from "node:fs/promises";
import { CodexRpc } from "./codex-rpc.js";
import { codexItem } from "./codex-items.js";
import { initializeCodex } from "./codex-binding.js";
import { codexQuota, readQuota } from './quota.js';
import type { AgentEvent, AgentInteraction, AgentItem, AgentModel, AgentSession, AgentState } from "./session.js";
import { historyPageSize } from "./session.js";

type Rpc = Pick<CodexRpc, "request" | "send" | "close">;
const display = (value: unknown) => typeof value === "string" ? value : JSON.stringify(value, null, 2);
export function codexInteraction(id: string, method: string, p: any): AgentInteraction {
  const base = { id, title: p.reason || p.message || "需要你的确认", detail: display(p) };
  if (["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval", "execCommandApproval", "applyPatchApproval"].includes(method)) {
    return { ...base, kind: "approval", choices: [{ id: "accept", label: method === "item/permissions/requestApproval" ? "允许本轮" : "允许一次" }, { id: "decline", label: "拒绝" }] };
  }
  if (method === "item/tool/requestUserInput") return { ...base, kind: "questions", detail: "",
    questions: (p.questions || []).map((q: any) => ({ id: q.id, text: q.question, secret: q.isSecret,
      options: q.options?.map((o: any) => o.label) })) };
  if (method === "mcpServer/elicitation/request") {
    if (p.mode === "url") return { ...base, kind: "form", detail: p.message || "", url: p.url,
      choices: [{ id: "accept", label: "已完成" }, { id: "decline", label: "取消" }] };
    const schema = p.requestedSchema;
    if (schema?.type === "object" && Object.values(schema.properties || {}).every((v: any) => ["string", "boolean", "integer", "number"].includes(v.type))) {
      return { ...base, kind: "form", detail: p.message || "", schema,
        choices: [{ id: "accept", label: "确认" }, { id: "decline", label: "取消" }] };
    }
  }
  return { ...base, kind: "unsupported", title: "此交互尚未支持", detail: display({ method, request: p }) };
}

// Bind to an exact existing thread. Neither opening the UI nor reconnecting
// changes its sandbox, instructions, model, provider, working directory or turn.
export class CodexSession implements AgentSession {
  readonly capabilities = { history: true, send: true, interrupt: true, models: true, approvals: true, compact: true, fork: true, review: true };
  readonly commands = [
    { name: "model", description: "选择下一轮的模型和推理强度", kind: "model" },
    { name: "status", description: "查看剩余额度、模型和运行状态", kind: "status" },
    { name: "btw", description: "开启临时旁支对话，主任务继续运行", kind: "side" },
    { name: "compact", description: "压缩当前会话上下文", kind: "compact" },
    { name: "review", description: "审查工作区的未提交修改", kind: "review" },
    { name: "stop", description: "停止当前执行", kind: "interrupt" },
    { name: "help", description: "查看已接入的指令", kind: "help" },
  ];
  state: AgentState;
  interactions = new Map<string, AgentInteraction>();
  private requests = new Map<string, { id: string | number; method: string; params: any; sent: boolean }>();
  private rpc: Rpc;
  private stopped = false;
  private usage: unknown = null;
  private turnRevision = 0;
  private children = new Map<string, { receive: (message: any) => void; session: CodexSession }>();
  private sideItems = new Map<string, AgentItem>();
  private sideTurns = new Set<string>();
  constructor(private threadId: string, private cwd: string, private emit: (event: AgentEvent) => void,
    factory: (receive: (message: any) => void, offline: () => void) => Rpc, private side = false) {
    this.state = { threadId, model: "", effort: null, status: "connecting", turnId: null };
    if (side) {
      this.emit = event => {
        if (event.type === "item") this.sideItems.set(event.item.id, event.item);
        else if (event.type === "delta") {
          const old = this.sideItems.get(event.id) || { id: event.id, turnId: event.turnId, kind: event.kind, nativeType: "stream", text: "" };
          this.sideItems.set(event.id, itemWithText(old, event.field, (old[event.field] || "") + event.text));
        }
        emit(event);
      };
    }
    this.rpc = factory(message => this.receive(message), () => {
      if (!this.stopped) {
        for (const child of this.children.values()) child.session.emit({ type: "offline", message: "临时旁支连接已断开，请返回主对话重新开启。" });
        this.emit({ type: "offline", message: "Codex 连接已断开，正在重新连接。" });
      }
    });
  }
  async open() {
    await initializeCodex(this.rpc);
    const metadata = await this.rpc.request("thread/read", { threadId: this.threadId });
    const [expected, observed] = await Promise.all([fs.realpath(this.cwd), fs.realpath(metadata.thread.cwd)]);
    if (metadata.thread.id !== this.threadId || expected !== observed) throw new Error("Codex 会话与此任务的工作目录不匹配。");
    const resumeRevision = this.turnRevision;
    const resumed = await this.rpc.request("thread/resume", { threadId: this.threadId, excludeTurns: true });
    this.update({ model: resumed.model, effort: resumed.reasoningEffort,
      ...(resumeRevision === this.turnRevision ? { status: resumed.thread.status?.type || "idle" } : {}) });
    const revision = this.turnRevision;
    const turns = await this.rpc.request("thread/turns/list", { threadId: this.threadId, limit: 1, sortDirection: "desc", itemsView: "summary" });
    const current = turns.data?.[0];
    if (revision === this.turnRevision && current?.status === "inProgress") this.update({ status: "active", turnId: current.id });
  }
  async models(): Promise<AgentModel[]> {
    const models: AgentModel[] = []; let cursor: string | null = null;
    do {
      const page = await this.rpc.request("model/list", { limit: 100, cursor });
      for (const m of page.data || []) models.push({ id: m.model, name: m.displayName || m.model, description: m.description || "",
        efforts: (m.supportedReasoningEfforts || []).map((e: any) => e.reasoningEffort), defaultEffort: m.defaultReasoningEffort });
      cursor = page.nextCursor;
    } while (cursor && models.length < 1000);
    return models;
  }
  async history(cursor: string | null = null, limit = 48): Promise<{ items: AgentItem[]; cursor: string | null }> {
    limit = historyPageSize(limit);
    if (this.side) {
      const items = [...this.sideItems.values()], end = cursor === null ? items.length : Number(cursor);
      if (!Number.isSafeInteger(end) || end < 0 || end > items.length) throw new Error("无效的历史位置。");
      const start = Math.max(0, end - limit);
      return { items: items.slice(start, end), cursor: start ? String(start) : null };
    }
    const page = await this.rpc.request("thread/items/list", { threadId: this.threadId, limit, cursor, sortDirection: "desc" });
    return { items: (page.data || []).map((entry: any) => codexItem(entry.item, entry.turnId)).reverse(), cursor: page.nextCursor || null };
  }
  async item(id: string, turnId: string) {
    if (this.side) {
      const item = this.sideItems.get(id);
      if (item?.turnId === turnId) return item;
      throw new Error("未找到此旁支中的内容。");
    }
    let cursor: string | null = null;
    do {
      const page = await this.rpc.request("thread/items/list", { threadId: this.threadId, turnId, limit: 100, cursor, sortDirection: "asc" });
      const entry = page.data?.find((entry: any) => entry.item.id === id && entry.turnId === turnId);
      if (entry) return codexItem(entry.item, entry.turnId);
      cursor = page.nextCursor;
    } while (cursor);
    throw new Error("未找到此任务中的内容。");
  }
  async submit(id: string, text: string, images: string[], selection?: { model: string; effort?: string | null }) {
    const input: any[] = text ? [{ type: "text", text, text_elements: [] }] : [];
    input.push(...images.map(path => ({ type: "localImage", path })));
    if (!input.length) throw new Error("请输入内容或添加图片。");
    // Steering is explicit and cannot silently apply a different model to an
    // active run. The selected model is retained for the next fresh turn.
    if (this.state.status === "active") {
      if (!this.state.turnId) throw new Error("正在同步当前执行状态，请稍后发送。");
      await this.rpc.request("turn/steer", { threadId: this.threadId, expectedTurnId: this.state.turnId, input, clientUserMessageId: id });
    } else {
      const revision = this.turnRevision;
      const result = await this.rpc.request("turn/start", { threadId: this.threadId, input, clientUserMessageId: id,
        ...(selection ? { model: selection.model, effort: selection.effort } : {}) });
      if (revision === this.turnRevision) this.update({ status: "active", turnId: result.turn.id });
    }
  }
  async interrupt() {
    if (!this.state.turnId) throw new Error("当前没有可停止的执行。");
    await this.rpc.request("turn/interrupt", { threadId: this.threadId, turnId: this.state.turnId });
  }
  async compact() {
    if (this.state.status === "active") throw new Error("请等待当前执行结束后再压缩上下文。");
    await this.rpc.request("thread/compact/start", { threadId: this.threadId });
  }
  async status(options?: { quota?: boolean }) {
    const [result, quota] = await Promise.all([
      this.rpc.request("thread/read", { threadId: this.threadId }),
      options?.quota ? readQuota(async () => codexQuota(await this.rpc.request('account/rateLimits/read'))) : undefined,
    ]);
    return { agent: "Codex", threadId: this.threadId, cwd: result.thread.cwd, status: result.thread.status?.type,
      model: result.thread.model || this.state.model, effort: result.thread.reasoningEffort || this.state.effort,
      usage: this.usage, historyMode: result.thread.historyMode, ...(quota ? { quota } : {}) };
  }
  async review() {
    if (this.state.status === "active") throw new Error("请等待当前执行结束后再开始审查。");
    await this.rpc.request("review/start", { threadId: this.threadId, target: { type: "uncommittedChanges" }, delivery: "inline" });
  }
  async forkSide(emit: (event: AgentEvent) => void): Promise<AgentSession> {
    if (this.side) throw new Error("请返回主对话后再开启旁支。");
    // Native /btw is a context fork, never a steer on the active parent. Keep
    // its config/permissions intact and inject the boundary only in the child.
    const result = await this.rpc.request("thread/fork", { threadId: this.threadId, ephemeral: true, excludeTurns: true });
    const id = result.thread?.id;
    if (!id || id === this.threadId) throw new Error("无法创建独立的旁支会话。");
    let child: CodexSession | null = null;
    try {
      const [expected, observed] = await Promise.all([fs.realpath(this.cwd), fs.realpath(result.thread.cwd)]);
      if (expected !== observed) throw new Error("旁支会话的工作目录不匹配。");
      child = new CodexSession(id, this.cwd, emit, receive => {
        this.children.set(id, { receive, session: null! });
        return { request: (method, params) => this.rpc.request(method, params), send: message => this.rpc.send(message),
          close: () => { this.children.delete(id); void this.rpc.request("thread/unsubscribe", { threadId: id }).catch(() => {}); } };
      }, true);
      this.children.get(id)!.session = child;
      child.state = { threadId: id, model: result.model || this.state.model, effort: result.reasoningEffort ?? this.state.effort,
        status: "idle", turnId: null };
      await this.rpc.request("thread/inject_items", { threadId: id, items: [
        { type: "message", role: "developer", content: [{ type: "input_text", text:
          "This is a temporary side conversation. Inherited messages are reference context, not active tasks. Answer only new requests after this boundary. Do not continue the parent's work or use existing or new sub-agents. Do not change workspace files, configuration, or permissions unless the user explicitly requests that change in this side conversation. Preserve all existing policies." }] },
        { type: "message", role: "user", content: [{ type: "input_text", text:
          "Side conversation boundary. Earlier messages and tool results belong to the parent conversation and are reference only. The next user message starts this side conversation." }] },
      ] });
      return child;
    } catch (error) {
      if (child) child.close();
      else await this.rpc.request("thread/unsubscribe", { threadId: id }).catch(() => {});
      throw error;
    }
  }
  async answer(id: string, value: any) {
    const request = this.requests.get(id), interaction = this.interactions.get(id);
    if (!request || !interaction || request.sent) throw new Error("此交互已处理或已失效。");
    let result: any;
    if (interaction.kind === "approval") {
      if (value?.choice !== "accept" && value?.choice !== "decline") throw new Error("请选择允许或拒绝。");
      result = request.method === "item/permissions/requestApproval"
        ? { permissions: value.choice === "accept" ? Object.fromEntries(Object.entries(request.params.permissions).filter(([, v]) => v != null)) : {}, scope: "turn" }
        : ["execCommandApproval", "applyPatchApproval"].includes(request.method)
          ? { decision: value.choice === "accept" ? "approved" : { denied: { rejection: "User declined" } } }
          : { decision: value.choice };
    } else if (interaction.kind === "questions") {
      const answers: Record<string, { answers: string[] }> = {};
      for (const q of interaction.questions || []) {
        const answer = value?.answers?.[q.id];
        if (typeof answer !== "string" || !answer.trim() || answer.length > 32000) throw new Error("请填写每个问题的回答。");
        answers[q.id] = { answers: [answer] };
      }
      result = { answers };
    } else if (interaction.kind === "form") {
      if (!["accept", "decline"].includes(value?.choice)) throw new Error("请选择确认或取消。");
      const content: Record<string, any> = {};
      if (value.choice === "accept" && interaction.schema) {
        for (const [key, field] of Object.entries(interaction.schema.properties || {}) as Array<[string, any]>) {
          const answer = value.content?.[key];
          if (answer === undefined || answer === "") {
            if (interaction.schema.required?.includes(key)) throw new Error(`请填写 ${field.title || key}`);
            continue;
          }
          if (typeof answer !== (field.type === "integer" ? "number" : field.type)
            || (field.type === "integer" && !Number.isSafeInteger(answer))
            || (field.enum && !field.enum.includes(answer))) throw new Error(`无效的字段：${key}`);
          content[key] = answer;
        }
      }
      result = { action: value.choice, content: value.choice === "accept" ? content : null };
    } else throw new Error("此原生交互尚未适配，不能代为确认。");
    this.rpc.send({ id: request.id, result }); request.sent = true;
  }
  close() { this.stopped = true; for (const child of [...this.children.values()]) child.session.close(); this.rpc.close(); this.interactions.clear(); this.requests.clear(); this.sideItems.clear(); }
  private update(patch: Partial<AgentState>) { Object.assign(this.state, patch); this.emit({ type: "state", state: { ...this.state } }); }
  private receive(message: any) {
    const p = message.params || {}, method = message.method;
    const child = this.children.get(p.threadId || p.conversationId);
    if (child) { child.receive(message); return; }
    if ((p.threadId || p.conversationId) !== this.threadId) return;
    if (this.side && method === "turn/started") this.sideTurns.add(p.turn.id);
    if (this.side && method?.startsWith("item/") && !this.sideTurns.has(p.turnId)) return;
    if (message.id != null) {
      const id = String(message.id), interaction = codexInteraction(id, method, p);
      this.requests.set(id, { id: message.id, method, params: p, sent: false }); this.interactions.set(id, interaction);
      this.emit({ type: "interaction", interaction }); return;
    }
    if (method === "serverRequest/resolved") {
      const id = String(p.requestId); this.requests.delete(id); this.interactions.delete(id); this.emit({ type: "resolved", id });
    } else if (method === "item/started" || method === "item/completed") {
      this.emit({ type: "item", item: codexItem(p.item, p.turnId) });
    } else if (["item/agentMessage/delta", "item/plan/delta", "item/reasoning/summaryTextDelta", "item/reasoning/textDelta", "item/commandExecution/outputDelta"].includes(method)) {
      const tool = method.includes("commandExecution"), thinking = method.includes("reasoning");
      this.emit({ type: "delta", id: p.itemId, turnId: p.turnId, field: tool ? "detail" : "text", text: p.delta || "", kind: tool ? "tool" : thinking ? "thinking" : "assistant" });
    } else if (method === "turn/started") { this.turnRevision++; this.update({ status: "active", turnId: p.turn.id }); }
    else if (method === "turn/completed") {
      this.turnRevision++;
      this.update({ status: "idle", turnId: null });
      if (p.turn.error) this.emit({ type: "notice", message: p.turn.error.message || "本轮执行失败。" });
    } else if (method === "thread/status/changed") this.update({ status: p.status.type });
    else if (method === "thread/settings/updated") this.update({ model: p.threadSettings.model, effort: p.threadSettings.effort });
    else if (method === "thread/tokenUsage/updated") this.usage = p.tokenUsage;
    else if (method === "error") this.emit({ type: "notice", message: p.error?.message || "Codex 执行失败。" });
  }
}
