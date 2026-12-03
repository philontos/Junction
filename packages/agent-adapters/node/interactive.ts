import { readCodexBinding } from './codex-binding.js';
import { CodexSession } from './codex-session.js';
import { CodexRpc } from './codex-rpc.js';
import type { AgentEvent, AgentSession } from './session.js';
import { readClaudeBinding } from './claude-binding.js';
import { AgentHostClient } from './agent-host-client.js';

export type InteractiveBinding = { threadId: string; create(emit: (event: AgentEvent) => void): AgentSession };
type Lookup = (dataDir: string, session: string, cwd: string) => Promise<InteractiveBinding | null>;
// Explicit trusted registry. Neither task metadata nor Context can load modules.
const interactive: Record<string, Lookup> = {
  async claude(dataDir, session, cwd) {
    const binding = await readClaudeBinding(dataDir, session, cwd);
    return binding && { threadId: binding.threadId, create: emit => new AgentHostClient(binding, emit) };
  },
  async codex(dataDir, session, cwd) {
    const binding = await readCodexBinding(dataDir, session, cwd);
    return binding && { threadId: binding.threadId, create: emit => new CodexSession(binding.threadId, cwd, emit,
      (receive, offline) => new CodexRpc(receive, offline, binding)) };
  },
};
export async function interactiveBinding(agent: string, dataDir: string, session: string, cwd: string) {
  return interactive[agent]?.(dataDir, session, cwd) ?? null;
}
