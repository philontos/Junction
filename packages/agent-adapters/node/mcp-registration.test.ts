import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claudeMcpOption } from './claude-session.js';
import { codexMcpConfig } from './codex-binding.js';
import type { McpServerSpec } from './types.js';

const server: McpServerSpec = {
  name: 'junction_context',
  command: '/usr/bin/node',
  args: ['/app/context-server.ts'],
  env: { JUNCTION_TASK_ID: '42' },
};

test('claude registers the task server as a stdio config without touching the rest', () => {
  const option = claudeMcpOption([server]);
  assert.deepEqual(option, {
    mcpServers: {
      junction_context: {
        type: 'stdio', command: '/usr/bin/node', args: ['/app/context-server.ts'],
        env: { JUNCTION_TASK_ID: '42' },
      },
    },
  });
  // No list means no key at all: the user's own servers keep loading.
  assert.deepEqual(claudeMcpOption([]), {});
  assert.deepEqual(claudeMcpOption(undefined), {});
});

test('claude omits env when a server has none', () => {
  const { env, ...bare } = server;
  assert.deepEqual(claudeMcpOption([bare]).mcpServers!.junction_context, {
    type: 'stdio', command: '/usr/bin/node', args: ['/app/context-server.ts'],
  });
});

test('codex registers the same server as dotted config keys', () => {
  assert.deepEqual(codexMcpConfig([server]), {
    'mcp_servers.junction_context.command': '/usr/bin/node',
    'mcp_servers.junction_context.args': ['/app/context-server.ts'],
    'mcp_servers.junction_context.env': { JUNCTION_TASK_ID: '42' },
  });
  assert.deepEqual(codexMcpConfig([]), {});
  assert.deepEqual(codexMcpConfig(undefined), {});
});

test('codex refuses a name that would corrupt the config path', () => {
  for (const name of ['Junction', 'junction.context', '', '9lives', 'a'.repeat(65)]) {
    assert.throws(() => codexMcpConfig([{ ...server, name }]), /名称无效/);
  }
});

test('claude pre-approves exactly the tools a server declares, namespaced', () => {
  // The read-only tools must not ask the person on every call. Anything a server
  // does not declare — including a future side-effecting tool — still prompts.
  const option = claudeMcpOption([{ ...server, allowedTools: ['sessions_list', 'session_read'] }]);
  assert.deepEqual(option.allowedTools, [
    'mcp__junction_context__sessions_list',
    'mcp__junction_context__session_read',
  ]);
  assert.equal(claudeMcpOption([server]).allowedTools, undefined);
  assert.deepEqual(claudeMcpOption([server, { ...server, name: 'other', allowedTools: ['a'] }]).allowedTools,
    ['mcp__other__a']);
});

test('codex refuses non-string args rather than serializing them oddly', () => {
  assert.throws(() => codexMcpConfig([{ ...server, args: [1 as any] }]), /参数无效/);
});

test('codex config is unaffected by the claude allowlist', () => {
  // Codex has no per-server tool allowlist. It asks for the read-only tools only
  // when the server is declared read-only, through approval_mode.
  assert.deepEqual(codexMcpConfig([{ ...server, allowedTools: ['sessions_list'] }]), {
    'mcp_servers.junction_context.command': '/usr/bin/node',
    'mcp_servers.junction_context.args': ['/app/context-server.ts'],
    'mcp_servers.junction_context.env': { JUNCTION_TASK_ID: '42' },
  });
});

test('codex asks for writes only when a server declares itself read-only', () => {
  assert.equal(codexMcpConfig([{ ...server, readOnly: true }])['mcp_servers.junction_context.approval_mode'], 'writes');
  assert.equal(codexMcpConfig([{ ...server, readOnly: false }])['mcp_servers.junction_context.approval_mode'], undefined);
  assert.equal(codexMcpConfig([server])['mcp_servers.junction_context.approval_mode'], undefined);
});
