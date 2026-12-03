import { element, runLabel } from "./agent-content.js";

const count = value => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
const number = value => count(value) === null ? "—" : value.toLocaleString("zh-CN");
const effort = value => ({ low: "低", medium: "中", high: "高", xhigh: "极高", max: "最高" }[value] || value || "默认");

function facts(values) {
  const grid = element("dl", "ag-status-grid");
  for (const [label, value] of values) grid.append(element("dt", "", label), element("dd", "", value ?? "—"));
  return grid;
}

export function statusContent(data) {
  const node = element("div", "ag-status"), overview = element("section", "ag-status-overview");
  overview.append(facts([["Agent", data.agent], ["状态", runLabel(data.status)]]),
    facts([["当前模型", data.model], ["推理强度", effort(data.effort)]]));
  if (data.nextModel) overview.append(facts([["下一轮模型", data.nextModel.model], ["推理强度", effort(data.nextModel.effort)]]));
  node.append(overview);

  const usage = data.usage, context = element("section", "ag-status-context");
  context.append(element("strong", "", "上下文"));
  const used = count(usage?.last?.totalTokens), capacity = count(usage?.modelContextWindow);
  if (capacity !== null && capacity > 0 && used !== null) {
    const percent = used / capacity * 100;
    const line = element("div", "ag-status-context-line");
    line.append(element("span", "", `${number(used)} / ${number(capacity)} tokens`), element("strong", "", `${percent.toFixed(1)}%`));
    const meter = element("progress", "ag-status-meter"); meter.max = capacity; meter.value = used;
    meter.setAttribute("aria-label", "最近一次用量占上下文窗口的比例");
    context.append(line, meter, element("p", "ag-status-note", "按最近一次用量估算，不含之后新增的内容。"));
  } else {
    context.append(element("p", "ag-status-note", capacity !== null && capacity > 0
      ? `窗口 ${number(capacity)} tokens · 暂无最近一次用量` : "尚未提供上下文占用统计"));
  }
  node.append(context);
  if (data.usageScope === "observed_messages") node.append(element("p", "ag-status-note", "用量仅统计本次 Agent 进程已报告的消息，恢复前的用量未计入。"));

  if (usage?.last || usage?.total) {
    const table = element("table", "ag-usage-table"), head = element("thead"), headings = element("tr"), body = element("tbody");
    table.append(element("caption", "", "Token 用量"));
    for (const label of ["项目", "最近一次", data.usageScope === "observed_messages" ? "本次运行累计" : "累计"]) { const cell = element("th", "", label); cell.scope = "col"; headings.append(cell); }
    head.append(headings);
    for (const [key, label] of [["totalTokens", "总量"], ["inputTokens", "输入"], ["cachedInputTokens", "其中缓存读取"],
      ["cacheWrittenInputTokens", "缓存写入"], ["outputTokens", "输出"], ["reasoningOutputTokens", "其中推理"]]) {
      const row = element("tr"), title = element("th", "", label); title.scope = "row";
      row.append(title, element("td", "", number(usage.last?.[key])), element("td", "", number(usage.total?.[key]))); body.append(row);
    }
    table.append(head, body); node.append(table);
  } else node.append(element("p", "ag-status-note", "尚无用量统计"));

  const details = element("details", "ag-status-details"), raw = element("details", "ag-status-details");
  details.append(element("summary", "", "会话详情"), facts([["工作目录", data.cwd], ["会话 ID", data.threadId]]));
  raw.append(element("summary", "", "原始状态数据"), element("pre", "", JSON.stringify(data, null, 2)));
  node.append(details, raw); return node;
}
