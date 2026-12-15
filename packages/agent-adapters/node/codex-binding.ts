import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { CodexRpc } from "./codex-rpc.js";
import { taskMarker } from "./workspace.js";
import type { LaunchContext, LaunchOpts, CommandRunner, McpServerSpec } from "./types.js";

export type CodexBinding = { version: 1; threadId: string; cwd: string; socket: string; binary: string; nativePath?: string };
const bindingFile = (dataDir: string, session: string) => path.join(dataDir, "agent-sessions", "codex", createHash("sha256").update(session).digest("hex") + ".json");
type Rpc = Pick<CodexRpc, "request" | "send" | "close">;
type Factory = (options: { binary: string; socket: string; cwd: string }) => Rpc;
const connect: Factory = options => new CodexRpc(() => {}, () => {}, options);
export async function initializeCodex(rpc: Rpc) {
  await rpc.request("initialize", { clientInfo: { name: "junction", title: "Junction", version: "1" },
    capabilities: { experimentalApi: true, requestAttestation: false } });
  rpc.send({ method: "initialized", params: {} });
}

/**
 * Codex takes config as dotted keys (the same semantics as `codex -c`), so each
 * server becomes one path plus its values. These are added alongside the user's
 * own servers, never as a replacement for them.
 */
export function codexMcpConfig(servers?: McpServerSpec[]): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  for (const server of servers ?? []) {
    // The name becomes part of a config path, so a bad one must fail loudly
    // rather than disappear into a key Codex cannot read.
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(server.name)) throw new Error("MCP 服务器名称无效。");
    if (!server.args.every(arg => typeof arg === "string")) throw new Error("MCP 服务器参数无效。");
    config[`mcp_servers.${server.name}.command`] = server.command;
    config[`mcp_servers.${server.name}.args`] = server.args;
    if (server.env) config[`mcp_servers.${server.name}.env`] = server.env;
    // Codex asks the client before every MCP call by default. "writes" keeps that
    // question for a tool that writes, and drops it for one whose annotations say
    // read-only; verified against a live turn with this server.
    if (server.readOnly) config[`mcp_servers.${server.name}.approval_mode`] = "writes";
  }
  return config;
}
export async function readCodexBinding(dataDir: string, session: string, cwd?: string): Promise<CodexBinding | null> {
  try {
    const b = JSON.parse(await fs.readFile(bindingFile(dataDir, session), "utf8"));
    if (b.version !== 1 || typeof b.threadId !== "string" || !/^[\w-]{1,128}$/.test(b.threadId) || typeof b.binary !== "string"
      || !path.isAbsolute(b.cwd) || !path.isAbsolute(b.socket) || (b.nativePath != null && !path.isAbsolute(b.nativePath))
      || (cwd && path.resolve(b.cwd) !== path.resolve(cwd))) return null;
    return b;
  } catch { return null; }
}

// Establish the exact thread and endpoint before launching either client. A TUI
// may silently fall back to an embedded server, which cannot be joined by a web
// client; explicit --remote prevents that split. Older CLIs keep their terminal.
export async function prepareCodexLaunch({ runner, session, cwd, opts }: LaunchContext, factory: Factory = connect): Promise<Partial<LaunchOpts>> {
  if (runner.kind !== "local" || !runner.dataDir) return {};
  const file = bindingFile(runner.dataDir, session), binary = opts.binary || "codex";
  const previous = await readCodexBinding(runner.dataDir, session, cwd);
  const legacy = async () => { if (previous) await fs.unlink(file); return {}; };
  const threadId = opts.resume ? (previous?.threadId || opts.sessionId) : undefined;
  if (opts.resume && !threadId) return legacy();
  let daemon: any;
  try { daemon = JSON.parse(await runner.exec(binary, ["app-server", "daemon", "version"], { timeoutMs: 15000 })); }
  catch { return legacy(); }
  if (!daemon.cliVersion || !daemon.managedCodexVersion) return legacy();
  if (daemon.status !== "running") {
    await runner.exec(binary, ["app-server", "daemon", "start"], { timeoutMs: 30000 });
    daemon = JSON.parse(await runner.exec(binary, ["app-server", "daemon", "version"], { timeoutMs: 15000 }));
  }
  if (daemon.status !== "running" || typeof daemon.socketPath !== "string" || !path.isAbsolute(daemon.socketPath)) {
    throw new Error("Codex 会话服务未启动，请在此设备检查 codex app-server daemon version。");
  }
  const rpc = factory({ binary, socket: daemon.socketPath, cwd });
  try {
    await initializeCodex(rpc);
    if (threadId) {
      const { thread } = await rpc.request("thread/read", { threadId });
      if (thread.id !== threadId || await fs.realpath(thread.cwd) !== await fs.realpath(cwd)) throw new Error("Codex 会话与任务工作目录不匹配。");
      // Legacy histories do not expose the paginated item API. Keep their
      // original terminal rather than claiming unsupported web capabilities.
      if (thread.historyMode !== "paginated") return legacy();
    }
    // Dotted keys, the same semantics as `codex -c`. Each server is added next to
    // whatever the user already configured in ~/.codex/config.toml.
    const config: Record<string, unknown> = {
      ...(opts.addDirs?.length ? { "sandbox_workspace_write.writable_roots": opts.addDirs } : {}),
      ...codexMcpConfig(opts.mcpServers),
    };
    const result = threadId
      ? await rpc.request("thread/resume", { threadId, excludeTurns: true })
      : await rpc.request("thread/start", { cwd, approvalPolicy: "on-request", sandbox: "danger-full-access",
        ...(opts.model?.trim() ? { model: opts.model.trim() } : {}),
        ...(opts.workspaceInstructions?.trim() ? { developerInstructions: opts.workspaceInstructions } : {}),
        ...(Object.keys(config).length ? { config } : {}) });
    if ((await fs.realpath(result.thread.cwd)) !== (await fs.realpath(cwd)) || !/^[\w-]{1,128}$/.test(result.thread.id)) {
      throw new Error("Codex 会话与任务工作目录不匹配。");
    }
    if (!threadId) {
      // Persist the actual task identity as native developer context. Empty
      // threads otherwise cannot be resumed by another client before the first
      // user message. This creates no user turn, tool output or model request;
      // Codex itself appends the evidence, and existing histories are untouched.
      await rpc.request("thread/inject_items", { threadId: result.thread.id,
        items: [{ type: "message", role: "developer", content: [{ type: "input_text", text: taskMarker({ session }) }] }] });
    }
    const binding: CodexBinding = { version: 1, threadId: result.thread.id, cwd, socket: daemon.socketPath, binary,
      ...(result.thread.path ? { nativePath: result.thread.path } : {}) };
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.writeFile(file + ".next", JSON.stringify(binding), { mode: 0o600 });
    await fs.rename(file + ".next", file);
    return { remoteAddress: "unix://" + binding.socket, sessionId: binding.threadId };
  } finally { rpc.close(); }
}

// Killing a TUI client alone must not leave its daemon turn running.
export async function stopCodexSession(runner: CommandRunner & { dataDir?: string }, session: string, factory: Factory = connect) {
  if (runner.kind !== "local" || !runner.dataDir) return;
  const binding = await readCodexBinding(runner.dataDir, session);
  if (!binding) return;
  const rpc = factory(binding);
  try {
    await initializeCodex(rpc);
    const turns = await rpc.request("thread/turns/list", { threadId: binding.threadId, limit: 1, sortDirection: "desc", itemsView: "summary" });
    if (turns.data?.[0]?.status === "inProgress") {
      await rpc.request("turn/interrupt", { threadId: binding.threadId, turnId: turns.data[0].id });
    }
  } finally { rpc.close(); }
}
