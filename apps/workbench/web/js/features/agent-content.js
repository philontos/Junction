import { projectContext, updateContextFields } from "../../../../../packages/agent-adapters/node/browser/context-model.js";
import { markdown } from "./context-markdown.js";
import { nodePath } from "../core/dom.js";
import { interactionStatus, interactionTone } from "../core/interaction-state.js";
import { toast } from "../core/feedback.js";
import { transcriptSummary, transcriptBody, animateTranscriptDisclosure } from "./transcript-card.js";

export const element = (tag, className = "", text = "") => {
  const node = document.createElement(tag); node.className = className; node.textContent = text; return node;
};
export function button(text, action, className = "sec") {
  const node = element("button", className, text); node.type = "button"; node.addEventListener("click", action); return node;
}
export const deliveryLabel = interactionStatus;
export const runLabel = state => ({ active: "执行中", idle: "就绪", systemError: "执行异常", notLoaded: "未加载", connecting: "连接中" }[state] || state || "—");

function feedbackContent(node, state, label = interactionStatus(state)) {
  node.dataset.state = interactionTone(state) || "idle";
  // Pending phases can change their label without restarting the spinner.
  if (!node.firstElementChild) {
    const icon = element("span", "ag-feedback-icon"); icon.setAttribute("aria-hidden", "true");
    node.append(icon, element("span"));
  }
  node.lastElementChild.textContent = label;
}

// Every conversation keeps delivery feedback and its recovery actions with
// the message. Transport checks stay behind this action, never in the composer.
export function createMessageDelivery(onRetry, onDelete) {
  const node = element("div", "ag-message-delivery"), content = element("div", "ag-message-content");
  // Each message owns its paint server, including when other agent panes are hidden.
  // getRandomValues also works on an HTTP LAN preview.
  const gradientId = "ag-message-flow-" + Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
  node.innerHTML = `<svg class="ag-message-border" aria-hidden="true"><defs>
    <linearGradient id="${gradientId}" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" class="ag-message-flow-start"></stop><stop offset="35%" class="ag-message-flow-middle"></stop>
      <stop offset="65%" class="ag-message-flow-end"></stop><stop offset="100%" class="ag-message-flow-last"></stop>
    </linearGradient></defs><rect x=".5" y=".5" rx="7.5" pathLength="100" stroke="url(#${gradientId})"></rect></svg>`;
  const actions = element("div", "ag-message-actions"), details = element("details", "ag-message-status");
  const feedback = element("summary", "rd-delivery ag-feedback"), description = element("div", "ag-message-detail");
  feedback.addEventListener("click", () => feedback.focus({ preventScroll: true }));
  const heading = element("strong"), explanation = element("p"), announcement = element("span", "ag-message-announcement");
  announcement.setAttribute("role", "status"); announcement.setAttribute("aria-live", "polite");
  description.append(heading, explanation); details.append(feedback, description);
  const action = button("", () => { details.open = false; onRetry?.(); }, "ag-message-retry");
  const remove = button("", () => onDelete?.(), "ag-message-delete");
  action.innerHTML = '<span class="j-icon" data-icon="refresh" aria-hidden="true"></span>';
  remove.innerHTML = '<span class="j-icon" data-icon="trash" aria-hidden="true"></span>';
  remove.setAttribute("aria-label", "删除这条发送失败的消息"); remove.title = "删除";
  actions.append(details, action, remove); node.append(content, actions, announcement);
  node.addEventListener("keydown", event => {
    if (event.key === "Escape" && details.open) { event.preventDefault(); event.stopPropagation(); details.open = false; feedback.focus({ preventScroll: true }); }
  });
  return { node, content, action, remove, update({ state = "pending", error = "", retrying = false, busy = false, canRetry = ["failed", "unknown"].includes(state) }) {
    const tone = retrying || ["queued", "sending", "retrying", "ready", "dispatching"].includes(state) ? "pending"
      : ["rejected", "canceled"].includes(state) ? "failed" : state === "auth-required" ? "unknown" : state;
    const label = retrying ? (state === "unknown" ? "正在核对送达状态" : "重试中") : ({ queued: "等待发送", sending: "发送中", retrying: "重试中", ready: "等待送达", dispatching: "发送中",
      unknown: "等待送达确认", failed: "发送失败", "auth-required": "等待授权", rejected: "已拒绝", canceled: "已取消" }[state] || interactionStatus(state));
    if (feedback.dataset.state !== tone || feedback.textContent !== label) feedbackContent(feedback, tone, label);
    feedback.title = label; feedback.setAttribute("aria-label", label + "，查看状态详情");
    if (heading.textContent !== label) heading.textContent = label;
    const detailText = state === "unknown" ? [error || "暂时无法确认是否送达。", "检查状态不会重复发送消息；确认送达后也仍需等待 Agent 回答。"].join("\n") : error || ({ delivered: "设备已收到消息，送达不表示 Agent 已完成回答。",
      failed: "消息发送失败，可以重试或移除这条消息。", pending: "正在等待设备确认送达。" }[tone] || label);
    if (explanation.textContent !== detailText) explanation.textContent = detailText;
    if (announcement.textContent !== label) announcement.textContent = label;
    node.dataset.state = state; node.dataset.tone = tone;
    action.title = state === "unknown" ? "检查送达状态" : "重试";
    action.setAttribute("aria-label", state === "unknown" ? "检查送达状态，不重复发送" : "重试这条消息");
    action.hidden = !onRetry || !canRetry; action.disabled = busy || retrying;
    remove.hidden = !onDelete || state !== "failed"; remove.disabled = busy || retrying;
    if ((document.activeElement === action && action.hidden) || (document.activeElement === remove && remove.hidden)) feedback.focus({ preventScroll: true });
  } };
}

function textBlock(text, code = false, tablePositions = null) {
  if (code) return element('pre', 'rd-out rd-blkbody', text);
  const node = markdown(text, tablePositions); node.classList.add('rd-text', 'ag-text'); return node;
}
function contentField(s, row, field, code) {
  const positions = ((row.tablePositions ||= {})[field] ||= []);
  const section = element("div"), text = row[field] || "", output = textBlock(text, code, positions);
  section.append(output);
  if ((row[field + "Length"] || 0) > text.length) {
    const more = button(`继续读取（已显示 ${text.length.toLocaleString()} 字符）`, async () => {
      more.disabled = true; more.textContent = "读取中…";
      try {
        // Read the current item afresh. A completed tool result may replace the
        // streaming aggregate; don't combine offsets from two different copies.
        const result = await s.channel.request("detail", { id: row.id, turnId: row.turnId, field, offset: 0 });
        row[field] = result.text; row[field + "Length"] = result.total; row.context = updateContextFields(row.context, row.text, row.detail || ""); row.version++;
        let offset = result.text.length;
        output.replaceWith(textBlock(result.text, code, positions));
        const next = button("继续读取", async () => {
          next.disabled = true;
          try {
            const page = await s.channel.request("detail", { id: row.id, turnId: row.turnId, field, offset });
            row[field] += page.text; row[field + "Length"] = page.total; row.context = updateContextFields(row.context, row.text, row.detail || ""); row.version++;
            section.insertBefore(textBlock(page.text, code), next); offset += page.text.length;
            next.textContent = offset < page.total ? `继续读取（${offset.toLocaleString()} / ${page.total.toLocaleString()}）` : "已显示全部内容";
            if (offset >= page.total) next.remove();
          } catch (error) { next.textContent = error.message + " · 重试"; }
          finally { next.disabled = false; }
        });
        more.replaceWith(next); if (offset >= result.total) next.remove();
      } catch (error) { more.textContent = error.message + " · 重试"; more.disabled = false; }
    });
    section.append(more);
  }
  return section;
}

function hasBody(row) {
  return !!((row.text || "").trim() || (row.detail || "").trim()
    || row.textLength > (row.text || "").length || row.detailLength > (row.detail || "").length);
}

export function hasAgentContent(row) {
  // Reasoning events can carry no public text. Keep them in the channel model
  // so later deltas can fill them, but don't render empty expandable cards.
  return row.kind !== "thinking" || hasBody(row) || !!row.images?.length;
}

export function renderAgentRow(s, row) {
  // Collaboration history can arrive directly from an older running host.
  if (row.context && row.kind === 'user') {
    const projected = projectContext(row.context);
    if (projected.kind !== 'user') row = { ...row, ...projected };
  }
  const node = element("article", "rd-row ag-row"); node.dataset.item = row.id;
  if (row.kind === "user" || row.kind === "assistant") {
    if (s.showRole !== false) node.append(element("div", "rd-role " + row.kind, row.kind === "user" ? "你" : row.title || s.target.agent));
    if ((row.text || "").trim() || row.textLength > (row.text || "").length) {
      const content = contentField(s, row, "text", false);
      if (row.kind === "user") content.className = "rd-bubble";
      node.append(content);
    }
    for (const question of row.questions || []) {
      const prompt = element("div", "ag-question"); prompt.append(element("strong", "", question.title));
      const options = element("div", "ag-options");
      for (const option of question.options || []) options.append(button(option, () => s.appendDraft(`${question.title}\n${option}`)));
      prompt.append(options, element("div", "rd-delivery", "在输入框回答；选择选项会填入草稿。")); node.append(prompt);
    }
    if (row.detail) {
      const details = element("details", "rd-blk"); details.append(element("summary", "", "补充内容"), contentField(s, row, "detail", true)); node.append(details);
    }
  } else if (!row.images?.length || hasBody(row)) {
    // Images already render below. Only offer expansion when there is text or
    // paged detail to read; an image alone needs no duplicate empty card.
    const details = element("details", "rd-blk"); details.open = !!row.open;
    const summary = transcriptSummary(row.title || row.nativeType || "输出", (row.kind === "tool" ? row.text : "").slice(0, 120),
      row.status === "inProgress" ? "执行中" : row.status === "failed" ? "失败" : "", row.status === "failed" ? "bad" : "");
    details.append(summary); let filled = false;
    const fill = () => {
      if (filled) return; filled = true;
      const body = transcriptBody(row);
      body.append(contentField(s, row, "text", true));
      if (row.detail || row.detailLength) body.append(contentField(s, row, "detail", true));
      details.append(body);
    };
    if (details.open) fill();
    animateTranscriptDisclosure(details, row, fill); node.append(details);
  }
  for (let i = 0; i < (row.images?.length || 0); i++) {
    const query = new URLSearchParams({ item: row.id, turn: row.turnId, index: String(i) });
    if (s.sideId) query.set("side", s.sideId);
    const url = s.imageUrl ? s.imageUrl(query) : nodePath(`/api/tasks/${s.id}/agent-image?${query}`), link = element("a", "ag-image");
    link.href = url; link.target = "_blank"; link.rel = "noopener";
    const image = element("img"); image.src = url; image.loading = "lazy"; image.alt = "会话图片";
    image.addEventListener("error", () => { link.replaceWith(element("span", "rd-delivery", "图片未保留或无法读取")); });
    link.append(image); node.append(link);
  }
  if (row.local) {
    const command = s.channel.commands.get(row.commandId);
    if (command?.args.images?.length) node.append(element("div", "rd-delivery", `${command.args.images.length} 张图片`));
    const delivery = createMessageDelivery(s.retrySubmit && (() => s.retrySubmit(row.commandId)),
      s.removeFailedMessage && (() => s.removeFailedMessage(row.commandId)));
    // Keep the original text/image nodes intact; receipt updates only repaint
    // the surrounding border and actions, preserving selection and disclosures.
    for (const child of [...node.children]) if (!child.classList.contains("rd-role")) delivery.content.append(child);
    const update = () => delivery.update(s.channel.commands.get(row.commandId) || {});
    s.deliveryNodes?.set(row, { node, update });
    update(); node.append(delivery.node);
  }
  return node;
}

// Interactive forms live outside the virtualized history: streaming output,
// scrolling and receipt updates must never recreate a field under the user's cursor.
export function interactionForm(s, interaction) {
  const card = element("form", "ag-interaction"); card.dataset.interaction = interaction.id; card.dataset.state = "idle";
  const head = element("div", "ag-interaction-head");
  const feedback = element("div", "ag-interaction-status");
  feedback.setAttribute("role", "status"); feedback.setAttribute("aria-live", "polite"); feedback.setAttribute("aria-atomic", "true");
  const status = button("", () => { if (card.dataset.state === "failed") answer(lastChoice, true); }, "ag-feedback");
  feedback.append(status); head.append(element("strong", "", interaction.title), feedback); card.append(head);
  let lastChoice, retrying = false, notifiedFailure = null, dismissFailure = null;
  if (interaction.detail) {
    const detail = element("details", "rd-blk"); detail.append(element("summary", "", "查看详情"), textBlock(interaction.detail, true)); card.append(detail);
  }
  const fields = new Map(), controls = [];
  function addField(key, title, spec = {}) {
    const label = element("label", "ag-label", title);
    let input;
    if (spec.type === "boolean") { input = element("input"); input.type = "checkbox"; }
    else if (spec.enum) {
      input = element("select"); input.append(element("option", "", "请选择"));
      for (const value of spec.enum) { const option = element("option", "", String(value)); option.value = String(value); input.append(option); }
    } else { input = element("input"); input.type = spec.secret ? "password" : ["integer", "number"].includes(spec.type) ? "number" : "text"; }
    if (spec.options) {
      const options = element("div", "ag-options");
      for (const option of spec.options) {
        const control = button(option, () => { input.value = option; input.focus(); });
        controls.push(control); options.append(control);
      }
      label.append(options);
    }
    input.autocomplete = "off"; input.required = !!spec.required; label.append(input); card.append(label);
    fields.set(key, { input, spec }); controls.push(input);
  }
  for (const q of interaction.questions || []) addField(q.id, q.text, { secret: q.secret, options: q.options, required: true });
  for (const [key, spec] of Object.entries(interaction.schema?.properties || {})) addField(key, spec.title || key,
    { ...spec, required: interaction.schema.required?.includes(key) });
  if (interaction.url) {
    try {
      const url = new URL(interaction.url);
      if (["https:", "http:"].includes(url.protocol)) { const link = element("a", "", "打开授权页面"); link.href = url.href; link.target = "_blank"; link.rel = "noopener noreferrer"; card.append(link); }
    } catch { /* invalid provider URL is not actionable */ }
  }
  const actions = element("div", "ag-options");
  function setState(state, detail = "") {
    card.dataset.state = interactionTone(state) || "idle";
    if (state !== "failed" && dismissFailure) { dismissFailure(); dismissFailure = null; }
    const label = state === "failed" ? "重试" : state === "pending" && retrying ? "重试中" : interactionStatus(state);
    // Receipt polling must not repeatedly replace or announce the same status.
    if (status.dataset.state !== card.dataset.state || status.textContent !== label) feedbackContent(status, state, label);
    status.disabled = state !== "failed";
    status.title = state === "failed" ? `${detail || "回答未发送"} · 重试上次选择`
      : state === "unknown" ? detail || "发送结果尚未确认，请先核对会话。"
      : state === "delivered" ? "回答已送达，等待交互完成。" : label;
    status.setAttribute("aria-label", status.title);
    controls.forEach(control => control.disabled = !["idle", "failed"].includes(card.dataset.state));
  }
  function answer(choice, retry = false) {
    // Unknown receipts are not failures: never replay a possibly applied answer.
    if (!["idle", "failed"].includes(card.dataset.state)) return;
    if (choice === "accept" && !card.reportValidity()) return;
    const value = interaction.kind === "questions" ? { choice, answers: {} } : { choice, content: {} };
    for (const [key, { input, spec }] of fields) {
      const v = spec.type === "boolean" ? input.checked : ["number", "integer"].includes(spec.type) && input.value !== "" ? Number(input.value) : input.value;
      (value.answers || value.content)[key] = v;
    }
    const id = s.channel.command("answer", { id: interaction.id, answer: value });
    if (id) { card.dataset.command = id; lastChoice = choice; retrying = retry; update(); }
  }
  for (const choice of interaction.choices || (interaction.kind === "questions" ? [{ id: "accept", label: "提交回答" }] : [])) {
    const control = button(choice.label, () => answer(choice.id)); controls.push(control); actions.append(control);
  }
  if (interaction.kind === "unsupported") card.append(element("div", "ag-interaction-note", "此原生交互还未适配；可以停止本轮执行，不能在这里代为确认。"));
  card.addEventListener("submit", event => { event.preventDefault(); answer("accept"); });
  card.append(actions); setState("idle");
  function update() {
    const command = s.channel.commands.get(card.dataset.command);
    if (!command) return;
    setState(command.state, command.error || "");
    if (command.state === "failed" && notifiedFailure !== command.id) {
      notifiedFailure = command.id;
      dismissFailure = toast(command.error || "回答未发送，可以重试。", "error", 6000);
    }
  }
  return { node: card, update };
}

// The archive supplies content/provenance, never execution callbacks or local
// file URLs. Attachments without node-owned bytes remain explicit references.
export function renderContextMessage(message) {
  const fragment = document.createDocumentFragment();
  for (const [index, block] of (message.content || []).entries()) {
    let projected = block;
    if (block.kind === 'attachment') projected = { kind: 'unknown', name: '附件引用', output: block.resource || { availability: 'unknown' } };
    const row = projectContext({ ...message, id: message.id + ':' + index, content: [projected] }, { status: block.is_error ? 'failed' : '' });
    if (!hasAgentContent(row)) continue;
    const node = renderAgentRow({ showRole: false, target: { agent: 'Agent' } }, row);
    node.classList.add('jx-context-content');
    node.querySelectorAll('.rd-blk').forEach(fold => fold.classList.add('jx-tool-record'));
    if (block.pair_status && block.pair_status !== 'matched') node.append(element('small', 'jx-note', '调用关联未完整确认'));
    fragment.append(node);
  }
  return fragment;
}
