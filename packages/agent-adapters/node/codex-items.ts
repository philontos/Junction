import type { AgentItem } from "./session.js";

const json = (value: unknown) => value == null ? "" : typeof value === "string" ? value : JSON.stringify(value, null, 2);
// Complete provider content stays in the adapter. Transport previews and
// detail pagination are the owning node's concern, never destructive parsing.
export function codexItem(item: any, turnId: string): AgentItem {
  const base: AgentItem = { id: String(item.id), turnId, kind: "notice", nativeType: item.type, text: "", status: item.status };
  switch (item.type) {
    case "userMessage": return { ...base, kind: "user", clientId: item.clientId || undefined,
      text: (item.content || []).filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n"),
      images: (item.content || []).filter((p: any) => p.type === "image" || p.type === "localImage")
        .map((p: any) => p.path ? { path: p.path } : { url: p.url }) };
    case "agentMessage": return { ...base, kind: "assistant", text: item.text || "",
      questions: item.questions?.length ? item.questions : undefined };
    case "reasoning": return { ...base, kind: "thinking", title: "思考", text: [...(item.summary || []), ...(item.content || [])].join("\n") };
    case "plan": return { ...base, kind: "assistant", title: "计划", text: item.text || "" };
    case "commandExecution": return { ...base, kind: "tool", title: "执行命令", text: item.command || "", detail: item.aggregatedOutput || "" };
    case "fileChange": return { ...base, kind: "tool", title: "文件修改", text: (item.changes || []).map((c: any) => c.path).join("\n"), detail: json(item.changes) };
    case "mcpToolCall": return { ...base, kind: "tool", title: `${item.server} · ${item.tool}`, text: json(item.arguments), detail: json(item.error || item.result) };
    case "dynamicToolCall": return { ...base, kind: "tool", title: item.tool, text: json(item.arguments), detail: json(item.contentItems) };
    case "functionCallOutput": return { ...base, kind: "tool", title: item.name || "工具结果", detail: json(item.output) };
    case "collabAgentToolCall": return { ...base, kind: "tool", title: `子任务 · ${item.tool}`, text: item.prompt || "", detail: json(item.agentsStates) };
    case "imageView": return { ...base, title: "图片", images: [{ path: item.path }] };
    case "contextCompaction": return { ...base, text: "上下文已压缩" };
    default: return { ...base, title: item.type, detail: json(item) }; // Unknown content remains inspectable.
  }
}
