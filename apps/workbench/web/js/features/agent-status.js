import { element, button, runLabel } from "./agent-content.js";

const count = value => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
const number = value => count(value) === null ? "—" : value.toLocaleString("zh-CN");
const effort = value => ({ low: "低", medium: "中", high: "高", xhigh: "极高", max: "最高" }[value] || value || "默认");

function facts(values) {
  const grid = element("dl", "ag-status-grid");
  for (const [label, value] of values) grid.append(element("dt", "", label), element("dd", "", value ?? "—"));
  return grid;
}

function quotaContent(quota) {
  const section = element("section", "ag-status-quota");
  section.append(element("strong", "", "剩余额度"));
  if (quota?.state !== "available" || !quota.windows?.length) {
    section.append(element("p", "ag-status-note", quota?.state === "error" ? "额度暂时读取失败，可点击刷新重试。"
      : quota ? "当前会话未返回订阅额度数据。" : "当前节点尚未提供额度信息。"));
    return section;
  }
  const windows = element("div", "ag-quota-windows");
  for (const window of quota.windows) {
    const card = element("section", "ag-quota-window"), line = element("div", "ag-quota-line");
    const used = count(window.usedPercent), remaining = used === null ? null : Math.max(0, 100 - used);
    const label = `${window.scope ? window.scope + " · " : ""}${window.label}`;
    line.append(element("span", "", label), element("strong", "", remaining === null ? "—" : `${Number(remaining.toFixed(1))}%`));
    card.append(line);
    if (remaining !== null) {
      const meter = element("progress", "ag-status-meter"); meter.max = 100; meter.value = remaining;
      meter.setAttribute("aria-label", `${label}剩余额度`); card.append(meter);
    }
    const reset = window.resetsAt ? new Date(window.resetsAt) : null;
    card.append(element("p", "ag-status-note", reset && Number.isFinite(reset.getTime())
      ? `重置于 ${reset.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}`
      : "未提供重置时间"));
    windows.append(card);
  }
  section.append(windows); return section;
}

export function statusContent(data) {
  const node = element("div", "ag-status"), overview = element("section", "ag-status-overview");
  overview.append(facts([["Agent", data.agent], ["状态", runLabel(data.status)]]),
    facts([["当前模型", data.model], ["推理强度", effort(data.effort)]]));
  if (data.nextModel) overview.append(facts([["下一轮模型", data.nextModel.model], ["推理强度", effort(data.nextModel.effort)]]));
  node.append(quotaContent(data.quota), overview);

  const usageDetails = element("details", "ag-status-details"), usageBody = element("div", "ag-status-usage");
  usageDetails.append(element("summary", "", "上下文与 Token 明细"), usageBody);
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
  usageBody.append(context);
  if (data.usageScope === "observed_messages") usageBody.append(element("p", "ag-status-note", "用量仅统计本次 Agent 进程已报告的消息，恢复前的用量未计入。"));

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
    table.append(head, body); usageBody.append(table);
  } else usageBody.append(element("p", "ag-status-note", "尚无用量统计"));
  node.append(usageDetails);

  const details = element("details", "ag-status-details"), raw = element("details", "ag-status-details");
  details.append(element("summary", "", "会话详情"), facts([["工作目录", data.cwd], ["会话 ID", data.threadId]]));
  raw.append(element("summary", "", "原始状态数据"), element("pre", "", JSON.stringify(data, null, 2)));
  node.append(details, raw); return node;
}

// The same bounded, conversation-local panel serves ordinary and multi-Agent
// views. Late reads cannot reopen a closed panel or replace another actor's data.
export function showStatusPanel(panel, request, title = "会话状态") {
  panel.hidden = false; panel.scrollTop = 0;
  panel.setAttribute("role", "region"); panel.setAttribute("aria-label", title);
  const body = element("div", "", "读取状态中…"), header = element("div", "ag-panel-header");
  const close = button("", () => { panel.hidden = true; }); close.setAttribute("aria-label", "关闭状态");
  close.innerHTML = '<span class="j-icon" data-icon="close" aria-hidden="true"></span>';
  const refresh = button("刷新", () => void read());
  header.append(element("strong", "", title), refresh, close); panel.replaceChildren(header, body);
  panel.onkeydown = event => { if (event.key === "Escape") { panel.hidden = true; event.preventDefault(); } };
  const isOpen = () => !panel.hidden && panel.contains(body);
  async function read() {
    if (refresh.disabled || !isOpen()) return;
    refresh.disabled = true; body.setAttribute("aria-busy", "true");
    try { const data = await request(); if (isOpen()) body.replaceChildren(statusContent(data)); }
    catch (error) { if (isOpen()) body.replaceChildren(element("span", "", error.message), button("重试", () => void read())); }
    finally { refresh.disabled = false; body.removeAttribute("aria-busy"); }
  }
  void read();
}
