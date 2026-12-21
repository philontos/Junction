import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { query, getSessionMessages, type Options, type Query, type SDKUserMessage, type PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import { AgentOperationError, type AgentEvent, type AgentItem, type AgentInteraction, type AgentModel, type AgentSession, type AgentState } from './session.js';
import type { McpServerSpec } from './types.js';
import { ClaudeContent } from './claude-content.js';
import { claudeActivity } from './claude-activity.js';
import { ClaudeHistory } from './claude-history.js';
import { contextItem, eventMessage } from './content.js';
import { claudeQuota, readQuota } from './quota.js';

export type ClaudeSessionOptions = {
  threadId: string; cwd: string; binary: string; projection: string; resume?: boolean;
  prompt?: string | null; model?: string | null; instructions?: string | null; settings?: string; addDirs?: string[];
  /** Task-scoped MCP servers. Registered alongside the user's own, never instead of them. */
  mcpServers?: McpServerSpec[];
  // Only trusted native fixtures inject SDK options. Launch files never load these.
  testOptions?: Partial<Options>;
};
type Factory = typeof query;
const json = (v: unknown) => JSON.stringify(v, null, 2) || '';

/**
 * The SDK's stdio shape for the task's declared servers. Returned as a spread so
 * an absent list changes nothing — the user's own servers stay untouched.
 *
 * A server may name its read-only tools; those are auto-allowed under the SDK's
 * `mcp__<server>__<tool>` convention so a routine read does not become an
 * approval prompt. Nothing else is granted: the person's own allow rules and the
 * workbench's approval UI remain authoritative for every other call.
 */
export function claudeMcpOption(servers?: McpServerSpec[]): { mcpServers?: NonNullable<Options['mcpServers']>; allowedTools?: string[] } {
  if (!servers?.length) return {};
  const allowedTools = servers.flatMap(server => (server.allowedTools ?? []).map(tool => `mcp__${server.name}__${tool}`));
  return {
    mcpServers: Object.fromEntries(servers.map(server => [server.name, {
      type: 'stdio' as const, command: server.command, args: server.args,
      ...(server.env ? { env: server.env } : {}),
    }])),
    ...(allowedTools.length ? { allowedTools } : {}),
  };
}
const nativeUuid = (id: string): `${string}-${string}-${string}-${string}-${string}` => { const hex = createHash('sha256').update(id).digest('hex'); return `${hex.slice(0,8)}-${hex.slice(8,12)}-4${hex.slice(13,16)}-a${hex.slice(17,20)}-${hex.slice(20,32)}`; };
const supportedSchema = (schema: any) => schema?.type === 'object' && Object.values(schema.properties || {}).every((p: any) => ['string','boolean','integer','number'].includes(p.type));

// Lives in a task-owned host process, not in the workbench process or browser.
export class ClaudeSession implements AgentSession {
  capabilities = { history: true, send: true, interrupt: true, models: true, approvals: true, compact: false, fork: false, review: false };
  commands = [
    { name: 'model', description: '选择下一轮使用的模型', kind: 'model' },
    { name: 'status', description: '查看剩余额度和会话状态', kind: 'status' },
    { name: 'stop', description: '停止当前执行', kind: 'interrupt' },
    { name: 'help', description: '查看可用指令', kind: 'help' },
  ];
  state: AgentState;
  interactions = new Map<string, AgentInteraction>();
  private q!: Query;
  private historyStore: ClaudeHistory;
  private projection: ClaudeContent;
  private catalog: AgentModel[] = [];
  private live = new Map<string, AgentItem>();
  private pending: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private stopped = false;
  private answers = new Map<string, { promise: Promise<any>; resolve: (value: any) => void; parse: (value: any) => any }>();
  private acks = new Map<string, { id: string; resolve: () => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private echoed = new Map<string, string>();
  private acknowledged = new Set<string>();
  get acknowledgedInputs() { return [...this.acknowledged]; }
  private usageByMessage = new Map<string, any>();
  private currentApi = '';
  private contextWindow: number | null = null;
  private nativeUsage: unknown = null;
  constructor(private options: ClaudeSessionOptions, private emit: (event: AgentEvent) => void, private factory: Factory = query) {
    this.state = { threadId: options.threadId, model: options.model || '', effort: null, status: 'connecting', turnId: null };
    this.projection = new ClaudeContent(options.threadId); this.historyStore = new ClaudeHistory(options.projection);
  }
  private update(patch: Partial<AgentState>) {
    this.state = { ...this.state, ...patch };
    if (['idle', 'systemError'].includes(this.state.status)) this.state.activity = null;
    this.emit({ type: 'state', state: this.state });
  }
  async open() {
    const reset = await this.historyStore.open();
    if (this.options.resume || reset) {
      // SDK resolves the native parent chain. Never select a different/latest
      // file by directory or rewrite native JSONL to make it fit the UI. A
      // discarded projection is rebuilt from the same native session; if that
      // session is gone (no resume requested) the read view simply starts empty.
      try {
        for (let offset = 0; ; offset += 256) {
          const page = await getSessionMessages(this.options.threadId, { dir: this.options.cwd, offset, limit: 256, includeSystemMessages: true });
          for (const message of page) for (const item of this.projection.message({ ...message, projectionOrigin: 'native_sdk_history' })) await this.historyStore.put(item);
          if (page.length < 256) break;
        }
      } catch (error) {
        if (this.options.resume) throw error;
      }
    }
    const self = this;
    async function* input(): AsyncGenerator<SDKUserMessage> {
      while (!self.stopped) {
        const message = self.pending.shift();
        if (message) yield message;
        else await new Promise<void>(resolve => { self.wake = resolve; });
      }
    }
    this.q = this.factory({ prompt: input(), options: {
      cwd: this.options.cwd, pathToClaudeCodeExecutable: this.options.binary,
      ...(this.options.resume ? { resume: this.options.threadId } : { sessionId: this.options.threadId }),
      ...(this.options.model ? { model: this.options.model } : {}),
      settingSources: ['user', 'project', 'local'], settings: this.options.settings,
      additionalDirectories: this.options.addDirs,
      systemPrompt: { type: 'preset', preset: 'claude_code', ...(this.options.instructions ? { append: this.options.instructions } : {}) },
      includePartialMessages: true, persistSession: true,
      extraArgs: { 'replay-user-messages': null },
      // Added to whatever the user already configured; strictMcpConfig stays off so
      // their own servers keep working.
      ...claudeMcpOption(this.options.mcpServers),
      // Leave permission modes, allow rules and sandbox settings to native policy.
      canUseTool: (name, args, options) => this.permission(name, args, options),
      onElicitation: (request, options) => this.elicitation(request, options.signal),
      ...this.options.testOptions,
    } });
    void this.consume();
    await this.q.initializationResult();
    this.catalog = (await this.q.supportedModels()).map(m => ({ id: m.value, name: m.displayName, description: m.description,
      efforts: m.supportedEffortLevels || [] }));
    const nativeCommands = await this.q.supportedCommands();
    if (nativeCommands.some(c => c.name === 'compact')) {
      this.capabilities.compact = true;
      this.commands.splice(2, 0, { name: 'compact', description: '压缩会话上下文', kind: 'compact' });
    }
    this.update({ status: 'idle' });
    if (!this.options.resume && this.options.prompt?.trim()) {
      void this.submit('opening:' + this.options.threadId, this.options.prompt, [])
        .catch(error => this.emit({ type: 'notice', message: error.message }));
    }
  }
  async models() { return this.catalog; }
  async history(cursor: string | null = null, limit = 48) {
    const page = await this.historyStore.history(cursor, limit);
    if (cursor == null) {
      const ids = new Set(page.items.map(item => item.id));
      page.items = page.items.map(item => this.live.get(item.id) || item);
      for (const item of this.live.values()) if (!ids.has(item.id)) page.items.push(item);
    }
    return page;
  }
  async item(id: string, turnId: string) {
    const item = this.live.get(id) || await this.historyStore.item(id);
    if (item.turnId !== turnId) throw Error('此记录不属于指定轮次。');
    return item;
  }
  private async record(item: AgentItem, stream = false) {
    const previous = this.live.get(item.id);
    if (stream) {
      this.live.set(item.id, item);
      if (previous && item.text.startsWith(previous.text) && (item.detail || '').startsWith(previous.detail || '')) {
        for (const field of ['text', 'detail'] as const) {
          const delta = (item[field] || '').slice((previous[field] || '').length);
          if (delta) this.emit({ type: 'delta', id: item.id, turnId: item.turnId, kind: item.kind, field, text: delta });
        }
      } else this.emit({ type: 'item', item });
    } else {
      await this.historyStore.put(item); this.live.delete(item.id); this.emit({ type: 'item', item });
    }
  }
  private ack(uuid?: string) {
    if (!uuid) return;
    const id = this.echoed.get(uuid); if (!id) return;
    // The promise may have timed out while Claude was compacting/working.
    // Keep exact acknowledgement evidence independent of that deadline.
    if (!this.acknowledged.has(id)) {
      this.acknowledged.add(id);
      while (this.acknowledged.size > 1000) this.acknowledged.delete(this.acknowledged.values().next().value!);
      this.emit({ type: 'input-ack', id });
    }
    const pending = this.acks.get(uuid);
    if (pending) { clearTimeout(pending.timer); this.acks.delete(uuid); pending.resolve(); }
  }
  private async consume() {
    try {
      for await (const raw of this.q) {
        if (this.stopped) break;
        const event: any = raw;
        if (event.session_id && event.session_id !== this.options.threadId) throw Error('Claude 返回了另一个会话，已拒绝继续执行。');
        // Error results may echo a failed delivery's queue key. Only a reply,
        // successful result or explicit consumed-input list proves delivery.
        if (event.type === 'assistant' || event.type === 'stream_event' || event.type === 'result' && event.subtype === 'success') this.ack(event.user_message_uuid);
        if (['assistant', 'stream_event', 'result'].includes(event.type) && Array.isArray(event.user_message_uuids)) {
          for (const id of event.user_message_uuids) this.ack(id);
        }
        const activity = claudeActivity(event, this.state.activity);
        if (activity && (this.state.status === 'active' || event.type === 'stream_event')) {
          if (event.type === 'stream_event') this.state = { ...this.state, activity };
          else this.update({ status: 'active', activity });
        }
        if (event.type === 'system' && event.subtype === 'init') this.update({ model: event.model || this.state.model });
        else if (event.type === 'stream_event') {
          const e = event.event;
          if (e.type === 'message_start') { this.currentApi = e.message.id; this.usageByMessage.set(this.currentApi, e.message.usage || {}); }
          if (e.type === 'message_delta') this.usageByMessage.set(this.currentApi, { ...this.usageByMessage.get(this.currentApi), ...e.usage });
          const item = this.projection.stream(event); if (item) await this.record(item, true);
          this.update({ status: 'active', turnId: this.projection.turnId || this.state.turnId });
        } else if (event.type === 'user' || event.type === 'assistant') {
          if (event.type === 'user') this.ack(event.uuid);
          for (const item of this.projection.message(event)) {
            if (event.type === 'user' && this.echoed.has(event.uuid)) item.clientId = this.echoed.get(event.uuid);
            await this.record(item);
          }
          if (event.type === 'assistant' && event.message?.id && !this.usageByMessage.has(event.message.id)) this.usageByMessage.set(event.message.id, event.message.usage || {});
        } else if (event.type === 'result') {
          this.nativeUsage = { usage: event.usage, modelUsage: event.modelUsage, totalCostUsd: event.total_cost_usd };
          const models = Object.values(event.modelUsage || {}) as any[];
          this.contextWindow = event.modelUsage?.[this.state.model]?.contextWindow || (models.length === 1 ? models[0].contextWindow : null) || null;
          const queued = event.queued_turn_count > 0 || this.pending.length;
          const now = Date.now();
          this.update({ status: queued ? 'active' : 'idle', turnId: null,
            activity: queued ? { phase: 'waiting', startedAt: now, updatedAt: now } : null });
          if (event.is_error && event.errors?.length) this.emit({ type: 'notice', message: event.errors.join('\n') });
        } else if (event.type === 'system' && event.subtype === 'compact_boundary') {
          await this.record(contextItem(eventMessage(event.uuid, this.projection.turnId, 'system',
            [{ kind: 'marker', name: 'compaction', text: '上下文已压缩', output: event.compact_metadata }],
            { record_type: 'claude.compact_boundary', native_id: event.uuid, native_session_id: this.options.threadId })));
        }
      }
      if (!this.stopped) throw Error('Claude 原生进程已结束，请恢复此任务后继续。');
    } catch (error) {
      if (!this.stopped) { this.update({ status: 'systemError' }); this.emit({ type: 'offline', message: error instanceof Error ? error.message : 'Claude 会话已断开。' }); }
    }
  }
  async submit(id: string, text: string, images: string[], selection?: { model: string; effort?: string | null }) {
    if (this.stopped || this.state.status === 'systemError') throw Error('Claude 会话已经结束。');
    if (!text.trim() && !images.length) throw Error('请输入内容。');
    if (this.pending.length >= 32) throw Error('待发送消息过多。');
    if (selection && this.state.status !== 'active') {
      if (!this.catalog.some(m => m.id === selection.model && (!selection.effort || m.efforts.includes(selection.effort)))) throw Error('此模型或推理强度不可用。');
      await this.q.setModel(selection.model);
      await this.q.applyFlagSettings({ effortLevel: selection.effort as any || null });
      this.update({ model: selection.model, effort: selection.effort || null });
    }
    const content: any[] = text ? [{ type: 'text', text }] : [];
    for (const file of images) {
      const stat = await fs.lstat(file);
      const expected = path.join(this.options.cwd, '.claude', 'pasted');
      const real = await fs.realpath(file);
      if (real !== path.join(await fs.realpath(this.options.cwd), '.claude', 'pasted', path.basename(file))) throw Error('图片附件路径无效。');
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 25 * 1024 * 1024 || path.dirname(file) !== expected) throw Error('图片附件不可用。');
      const mediaType = ({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' } as Record<string,string>)[path.extname(file).toLowerCase()];
      if (!mediaType) throw Error('不支持此图片格式。');
      content.push({ type: 'image', source: { type: 'base64', media_type: mediaType, data: (await fs.readFile(file)).toString('base64') } });
    }
    const uuid = nativeUuid(id); this.echoed.set(uuid, id);
    while (this.echoed.size > 1000) this.echoed.delete(this.echoed.keys().next().value!);
    const acknowledged = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { this.acks.delete(uuid); reject(new AgentOperationError('Claude 尚未确认这次输入，请先核对会话，避免重复发送。', true)); }, 25000);
      this.acks.set(uuid, { id, resolve, reject, timer });
    });
    this.pending.push({ type: 'user', uuid, session_id: this.options.threadId, parent_tool_use_id: null, message: { role: 'user', content } });
    const now = Date.now();
    this.update({ status: 'active', turnId: uuid, activity: this.state.status === 'active' ? this.state.activity
      : { phase: 'waiting', startedAt: now, updatedAt: now } }); this.wake?.(); this.wake = null;
    return acknowledged;
  }
  async interrupt() { await this.q.interrupt(); }
  async compact() {
    if (!this.capabilities.compact) throw Error('此 Claude 版本未提供压缩能力。');
    if (this.state.status === 'active') throw Error('请等待当前执行完成后再压缩。');
    await this.submit('compact:' + randomUUID(), '/compact', []);
  }
  async review() { throw Error('此 Agent 没有接入独立审查指令。'); }
  async status(options?: { quota?: boolean }) {
    const quota = options?.quota ? await readQuota(async () => {
      const read = this.q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
      if (!read) return { state: 'unavailable', windows: [] };
      // Only the subscription windows are needed; do not scan private logs for
      // the native /usage behavior analysis or send a prompt to the model.
      return claudeQuota(await read.call(this.q, { skipBehaviors: true }));
    }) : undefined;
    const normalize = (v: any) => {
      const input = Number(v.input_tokens || 0) + Number(v.cache_read_input_tokens || 0) + Number(v.cache_creation_input_tokens || 0);
      return { inputTokens: input, cachedInputTokens: v.cache_read_input_tokens, cacheWrittenInputTokens: v.cache_creation_input_tokens,
        outputTokens: v.output_tokens, totalTokens: input + Number(v.output_tokens || 0) };
    };
    const values = [...this.usageByMessage.values()].map(normalize);
    const total: Record<string, number> = {};
    for (const value of values) for (const [key, count] of Object.entries(value)) if (typeof count === 'number') total[key] = (total[key] || 0) + count;
    return { ...this.state, agent: 'Claude Code', cwd: this.options.cwd,
      usage: values.length ? { last: values.at(-1), total, modelContextWindow: this.contextWindow } : null,
      nativeUsage: this.nativeUsage, usageScope: 'observed_messages', capabilities: this.capabilities, ...(quota ? { quota } : {}) };
  }
  private ask(id: string, interaction: AgentInteraction, signal: AbortSignal, parse: (answer: any) => any, decline: any) {
    if (this.answers.has(id)) return this.answers.get(id)!.promise;
    let resolve!: (value: any) => void;
    const promise = new Promise<any>(r => { resolve = r; });
    const done = (value: any) => { signal.removeEventListener('abort', abort); this.answers.delete(id); this.interactions.delete(id); this.emit({ type: 'resolved', id }); resolve(value); };
    const abort = () => done(decline);
    this.answers.set(id, { promise, resolve: done, parse }); this.interactions.set(id, interaction);
    if (signal.aborted) abort(); else { signal.addEventListener('abort', abort, { once: true }); this.emit({ type: 'interaction', interaction }); }
    return promise;
  }
  private permission(name: string, input: Record<string, any>, options: any): Promise<PermissionResult> {
    const id = options.requestId || options.toolUseID;
    const decline = { behavior: 'deny', message: '用户拒绝了此次操作。' };
    if (name === 'AskUserQuestion' && Array.isArray(input.questions) && input.questions.length) {
      const questions = input.questions.map((q: any, i: number) => ({ id: String(i), text: q.question, options: q.options?.map((o: any) => o.label) }));
      return this.ask(id, { id, kind: 'questions', title: options.title || '需要你的回答', detail: '', questions, choices: [{ id: 'accept', label: '提交回答' }, { id: 'decline', label: '取消' }] }, options.signal, answer => {
        if (answer?.choice === 'decline') return decline;
        const answers: Record<string,string> = {};
        for (const q of questions) { const value = answer?.answers?.[q.id]; if (typeof value !== 'string' || !value.trim() || value.length > 8000) throw Error('请填写所有问题。'); answers[q.text] = value; }
        return { behavior: 'allow', updatedInput: { ...input, answers } };
      }, decline);
    }
    // "始终允许" is scoped to this conversation only: the rule is added at the
    // session destination, so it never reaches user/project settings. Sessions
    // outlive browsers and tabs, which is why the label names the conversation
    // rather than the page. Tools whose approval is per-call (AskUserQuestion)
    // never see this branch.
    const allow = { behavior: 'allow', updatedInput: input } as const;
    const always = { ...allow, updatedPermissions: [{ type: 'addRules' as const, behavior: 'allow' as const, destination: 'session' as const, rules: [{ toolName: name }] }] };
    return this.ask(id, { id, kind: 'approval', title: options.title || `允许 ${name}？`, detail: json(input),
      choices: [{ id: 'accept', label: '允许一次' }, { id: 'always', label: '始终允许' }, { id: 'decline', label: '拒绝' }] }, options.signal,
    answer => { if (!['accept','always','decline'].includes(answer?.choice)) throw Error('无效的审批回答。');
      return answer.choice === 'accept' ? allow : answer.choice === 'always' ? always : decline; }, decline);
  }
  private elicitation(request: any, signal: AbortSignal) {
    const id = request.elicitationId || randomUUID(), schema = request.requestedSchema;
    const supported = request.mode === 'url' || supportedSchema(schema);
    return this.ask(id, { id, kind: supported ? 'form' : 'unsupported', title: request.message || '需要补充信息', detail: '',
      ...(request.mode === 'url' ? { url: request.url } : { schema }),
      choices: [...(supported ? [{ id: 'accept', label: '确认' }] : []), { id: 'decline', label: '取消' }] }, signal,
    answer => { if (answer?.choice !== 'accept') return { action: 'decline' }; if (!supported) throw Error('此表单暂不支持。');
      const content = answer.content || {};
      if (request.mode !== 'url') {
        if (!content || typeof content !== 'object' || Array.isArray(content)) throw Error('表单格式无效。');
        for (const key of schema.required || []) if (content[key] == null || content[key] === '') throw Error('请填写必填项。');
        for (const [key, value] of Object.entries(content)) {
          const spec = schema.properties[key];
          if (!spec || (spec.type === 'integer' ? !Number.isSafeInteger(value) : typeof value !== spec.type)
            || (spec.enum && !spec.enum.includes(value))) throw Error('表单字段无效。');
        }
      }
      return { action: 'accept', content };  }, { action: 'decline' });
  }
  async answer(id: string, answer: unknown) {
    const request = this.answers.get(id); if (!request) throw Error('此确认已经结束。');
    request.resolve(request.parse(answer));
  }
  close() {
    if (this.stopped) return; this.stopped = true;
    this.wake?.(); this.q?.close();
    for (const ack of this.acks.values()) { clearTimeout(ack.timer); ack.reject(new AgentOperationError('Claude 连接已断开，输入结果未知。', true)); }
    this.acks.clear();
    for (const request of this.answers.values()) request.resolve({ behavior: 'deny', message: '会话已关闭。', action: 'decline' });
    void this.historyStore.close().catch(() => {});
  }
}
