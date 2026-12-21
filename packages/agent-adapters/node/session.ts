// Provider-independent interaction contract. Execution and persistence remain
// on the owning node; adapters never import the workbench database.
import type { ContextMessage } from './content.js';
export type AgentCapabilities = Partial<Record<'history' | 'send' | 'interrupt' | 'models' | 'approvals' | 'compact' | 'fork' | 'review', boolean>>;
export class AgentOperationError extends Error {
  constructor(message: string, readonly uncertain = false) { super(message); }
}
export function historyPageSize(limit = 48) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 48) throw new Error('无效的历史页大小。');
  return limit;
}
export interface AgentItem {
  /** Canonical Context content; flat fields below are compatibility previews. */
  context?: ContextMessage;
  id: string; turnId: string; kind: "user" | "assistant" | "thinking" | "tool" | "notice";
  title?: string; text: string; detail?: string; status?: string; clientId?: string;
  images?: Array<{ path?: string; url?: string }>;
  questions?: Array<{ title: string; options?: string[] | null }>;
  nativeType: string;
}
export interface AgentModel {
  id: string; name: string; description: string; efforts: string[]; defaultEffort?: string;
}
export interface AgentInteraction {
  id: string; kind: "approval" | "questions" | "form" | "unsupported";
  title: string; detail: string; choices?: Array<{ id: string; label: string }>;
  questions?: Array<{ id: string; text: string; secret?: boolean; options?: string[] }>;
  schema?: Record<string, any>; url?: string;
}
export interface AgentState {
  threadId: string; model: string; effort: string | null; status: string; turnId: string | null;
  activity?: AgentActivity | null;
}
export interface AgentActivity {
  phase: 'waiting' | 'thinking' | 'responding' | 'tool-input' | 'tool' | 'compacting' | 'retrying' | 'working';
  startedAt: number; updatedAt: number;
  tool?: string; estimatedThinkingTokens?: number; outputTokens?: number; retryAttempt?: number;
}
export type AgentEvent =
  // Exact provider acknowledgement of a submitted client ID, including late
  // replies. Delivery evidence is separate from immutable native history.
  | { type: "input-ack"; id: string }
  | { type: "item"; item: AgentItem }
  | { type: "delta"; id: string; turnId: string; field: "text" | "detail"; text: string; kind: AgentItem["kind"] }
  | { type: "state"; state: AgentState }
  | { type: "interaction"; interaction: AgentInteraction }
  | { type: "resolved"; id: string }
  | { type: "notice"; message: string }
  | { type: "offline"; message: string };
export interface AgentSession {
  readonly capabilities?: AgentCapabilities;
  readonly commands: Array<{ name: string; description: string; kind: string }>;
  state: AgentState;
  interactions: Map<string, AgentInteraction>;
  open(): Promise<void>;
  models(): Promise<AgentModel[]>;
  history(cursor?: string | null, limit?: number): Promise<{ items: AgentItem[]; cursor: string | null }>;
  item(id: string, turnId: string): Promise<AgentItem>;
  submit(id: string, text: string, images: string[], selection?: { model: string; effort?: string | null }): Promise<void>;
  interrupt(): Promise<void>;
  compact(): Promise<void>;
  status(options?: { quota?: boolean }): Promise<Record<string, unknown>>;
  review(): Promise<void>;
  answer(id: string, answer: unknown): Promise<void>;
  forkSide?(emit: (event: AgentEvent) => void): Promise<AgentSession>;
  close(): void;
}
