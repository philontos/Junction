import { fileURLToPath } from 'node:url';
import type { McpServerSpec } from '../agents/index.js';

export const CONTEXT_SERVER = 'junction_context';

/**
 * The read-only context server, registered for one task.
 *
 * It runs under the node's own interpreter, the same way the Claude host does, so
 * a packaged release needs no second entry point on PATH. Its only identity is
 * JUNCTION_TASK_ID: a task must not be able to speak for another one.
 */
export function contextServerSpec(taskId: number): McpServerSpec {
  return {
    name: CONTEXT_SERVER,
    command: process.execPath,
    args: ['--import', import.meta.resolve('tsx'), fileURLToPath(new URL('./context-server.ts', import.meta.url))],
    env: { JUNCTION_TASK_ID: String(taskId) },
    // Reading another task's history is the whole point of the server, and asking
    // for consent on every read would train the person to click through. Only the
    // read-only surface is pre-approved; a tool added later is not.
    allowedTools: ['sessions_list', 'session_manifest', 'session_search', 'session_read'],
    readOnly: true,
  };
}
