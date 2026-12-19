import { handoffReportButton } from "./handoff-report.js";
import { createAgentNavigation } from "./agent-navigation.js";
import { readWorkbenchData } from "../core/workbench-data.js";
import { panelRows, unclaimedPanels, panelCounts, mentionOptions } from "../core/panel-groups.js";
import { agentCatalog, agentName, loadAgentCatalog, requireAgent } from "../core/agents.js";
// Tasks: the dispatch-task modal, the live/archived card lists, task lifecycle
// (archive / remove-worktree / delete), and connect() which attaches the dock
// to a task's tmux session. paintSelection() reflects the currently-open card
// and is shared with hosts.js (a remote shell clears the task selection).
import { createReferencePicker } from "../core/reference-picker.js";
import { createBranchLoader, renderBranchError } from "../core/branches.js";
import { $, api } from "../core/dom.js";
import { requireDirectoryTasks, populateWorkspaceOptions, workspaceSelection } from "../core/directory-tasks.js";
import { toast, showLoading, hideLoading } from "../core/feedback.js";
import { promptDialog, confirmDialog, confirmDialogWithCheckbox } from "../core/dialog.js";
import { Selects } from "../core/select.js";
import { state } from "../core/state.js";
import { taskLifecycle, taskRuntimePresentation } from "../core/task-lifecycle.js";
import { runTaskAction } from "../core/task-action.js";
import { openPty, disposePty, prunePanes, setClaudeSession, setTaskReferences,
         openPending, updatePending, failPending, closePending, pendingIsActive, showPending } from "./terminal.js";
import { rerender, expandRepo, loadFleet, connectNode } from "./hosts.js";
import { refreshProviders, selectedProviderId, setProviderTarget } from "./providers.js";
// One-way: mobile.js never imports tasks.js (its sheet-close callback is injected by
// main.js), so this edge is acyclic. sheetOpened/sheetCancelled give the dispatch
// sheet its own mobile history entry — see the navEntry block in mobile.js for why.
import { sheetOpened, sheetCancelled } from "./mobile.js";

let taskRepoId = null, tasksById = {}, taskOrder = [];
// when the modal was opened to add an agent to an existing panel, its id; panels
// created from scratch leave this null and are created by addTask itself.
let boundPanelId = null;
const creatingViews = new Map();
// the dispatch modal's agent pick (Claude Code | Codex | Kimi Code), remembered across opens.
const LS_AGENT = "tdsp.agent";
let selectedAgent = "claude";
function normalizeAgent(kind) {
  return typeof kind === "string" && /^[a-z][a-z0-9_-]*$/.test(kind) ? kind : "claude";
}
// whether the modal's current target node has a provider catalog reachable from
// this UI. Providers belong to the node that will run the task: local catalog for
// local tasks, remote catalog through tdsp for bootstrapped remote nodes.
let modalProviderAvailable = true;
// when set, the dispatch modal is in "node mode": dispatch to a remote node's OWN
// repo (surfaced via the fleet) instead of a controller-registered repo.
let nodeTask = null;   // { hostId, repo } or null
let directoryCheckPending = false;
const escapeText = value => String(value ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
const TASK_REFERENCES_CAPABILITY = "task-references-v1";
const taskBranchLoader = createBranchLoader({
  load: (target, signal) => api(target.url, { signal }),
  onChange: ({ status, branches, selected, error }) => {
    const picker = Selects["t-base"];
    if (status === "loading") picker.setLoading(t("task.loadingBranches"));
    else {
      picker.ph = t(error ? "task.branchesUnavailable" : "task.branchPh");
      picker.setOptions(branches.map(branch => ({ value: branch, label: branch })), selected);
    }
    $("t-submit").disabled = status === "loading" || status === "error";
    renderBranchError($("t-branch-error"), error, () => taskBranchLoader.retry());
  },
});
// key of the task whose title is being edited inline. While set, renderList()
// (the single place that rebuilds #m-list) bails, so NONE of the re-render paths
// — loadTasks (4s), loadHosts (5s), loadRepos, a language switch — can blow the
// open input away mid-edit. finish() re-renders once, on commit/cancel.
let editingTaskKey = null;
export function isEditingTask() { return editingTaskKey != null; }

function referenceCatalog() {
  const primaryId = Number(nodeTask?.repo?.id ?? taskRepoId);
  const repos = nodeTask
    ? (state.fleet[nodeTask.hostId]?.repos || [])
    : state.repos;
  return repos.filter(repo => Number(repo.id) !== primaryId && (!repo.status || repo.status === "ready"));
}

function referencesSupported() {
  if (!nodeTask) return true;
  return (state.fleet[nodeTask.hostId]?.capabilities || []).includes(TASK_REFERENCES_CAPABILITY);
}

const taskReferencePicker = createReferencePicker({
  root: () => $("t-ref-sec"), catalog: referenceCatalog, supported: referencesSupported,
  loadBranches: (id, signal) => api(nodeTask ? `/api/nodes/${nodeTask.hostId}/repos/${id}/branches` : `/api/repos/${id}/branches`, { signal }),
});
const resetTaskReferences = () => taskReferencePicker.reset();
const abortReferenceRequests = () => taskReferencePicker.dispose();
const referencePayload = () => taskReferencePicker.payload();
export function addTaskReference() { taskReferencePicker.add(); }
export function repaintTaskReferences() { taskReferencePicker.render(); }

// reflect the current selection onto the cards already in the DOM (no refetch).
// Three kinds of card, matched by which key they carry:
//   data-pending → a placeholder, lit while its loading window is the active dock
//   data-pane    → a remote node's task, keyed by its string pane id ("n<host>:<id>")
//   data-id      → a local task, keyed by its numeric id
// The data-pane branch is what stops this poll-driven repaint from stripping a
// selected remote card (its pane id never matched the numeric data-id test, so it
// used to flip back off every refresh — the flicker the remote view showed).
export function paintSelection() {
  // Mobile: no visual selected-state at all. Master-detail means you're either ON
  // the list or INSIDE a task — a highlighted card is stale information by the time
  // you can see it, and its late repaint used to read as a jumping/double border on
  // the way back. selectedTaskId itself stays tracked (the dock re-attach and
  // lastTaskByHost logic need it); only the paint is suppressed.
  const mob = document.body.classList.contains("mobile");
  document.querySelectorAll("#m-list .task").forEach(el => {
    const on = !mob && (el.dataset.pending != null
      ? pendingIsActive(el.dataset.pending)
      : el.dataset.pane != null
        ? el.dataset.pane === state.selectedTaskId
        : Number(el.dataset.id) === state.selectedTaskId);
    el.classList.toggle("selected", on);
  });
  // A panel row is selected while the agent you are looking at belongs to it —
  // the row is the panel level, the dock chip is the agent level.
  const open = tasksById[state.selectedTaskId];
  document.querySelectorAll("#m-list .panel-row").forEach(el => {
    el.classList.toggle("selected", !mob && open?.panel_id != null && open.panel_id === Number(el.dataset.panel));
  });
  // The bar's panel switcher follows the same selection; painting it here keeps
  // every render path (poll, connect, remote pane) in step with one call site.
  paintPanelBar();
}

// The machine a task lives on: shells carry host_id directly; repo tasks inherit
// it from their repo. Returns null if it can't be resolved (e.g. repo not loaded).
export function hostOfTask(t) {
  if (t.host_id != null) return Number(t.host_id);
  const repo = state.repos.find(r => r.id === t.repo_id);
  return repo ? Number(repo.host_id) : null;
}

export function connect(id) {
  const t = tasksById[id];
  if (!t) return;
  state.selectedTaskId = id;
  // remember this as the machine's "current" task so a later switch back to it
  // re-attaches the dock here instead of stranding it on another machine's session
  const hid = hostOfTask(t);
  if (hid != null) state.lastTaskByHost[hid] = id;
  paintSelection();
  if (t.status === "creating" || (t.status === "error" && t.runtime?.state !== "exited")) {
    const key = `creating${id}`;
    if (!showPending(key)) openPending(key, `#${id} ${t.title}`, "", t.preparation?.stage || I18N.t("task.creating"));
    if (t.status === "error") failPending(key, t.error);
    else creatingViews.set(id, key);
    return;
  }
  const codeTarget = t.kind !== "local" && t.hasWorktree ? { id: t.id, nodeId: null } : null;
  const referenceTarget = t.kind !== "local" && (t.hasWorktree || t.hasDirectory) ? {
    id: t.id,
    nodeId: null,
    repoId: t.repo_id,
    title: t.title,
    agent: normalizeAgent(t.agent),
    references: t.references || [],
  } : null;
  openPty(`session=${encodeURIComponent(t.session)}`,
    `#${t.id} ${t.title}`, "tmux attach -t " + t.session, t.id, t.claude_session || "", t.kind === "local" ? "shell" : t.agent, codeTarget, referenceTarget, t.interaction);
}

let agentPickerEpoch = 0;
function renderAgentChoices(catalog) {
  const picker = $("t-agent-seg");
  picker.replaceChildren(...catalog.map(a => {
    const button = document.createElement("button");
    button.type = "button"; button.className = "agent-opt";
    button.dataset.agent = a.id; button.textContent = a.name;
    button.onclick = () => selectAgent(a.id);
    button.classList.toggle("selected", a.id === selectedAgent);
    return button;
  }));
}
function refreshAgentChoices(hostId = null) {
  const epoch = ++agentPickerEpoch;
  renderAgentChoices(agentCatalog(hostId));
  loadAgentCatalog(hostId).then(catalog => {
    if (epoch !== agentPickerEpoch) return;
    renderAgentChoices(catalog);
    if (!catalog.some(a => a.id === selectedAgent)) selectAgent(catalog[0].id);
  }).catch(e => { if (epoch === agentPickerEpoch) toast(e.message, "error"); });
}

// The agent picker (Claude Code | Codex | Kimi Code). Persists the last pick so the next
// dispatch defaults to it, repaints the segmented control, and reflects the
// choice onto the modal's panels via applyAgentUI.
export function selectAgent(kind) {
  selectedAgent = normalizeAgent(kind);
  try { localStorage.setItem(LS_AGENT, selectedAgent); } catch (_) {}
  document.querySelectorAll("#t-agent-seg .agent-opt").forEach(b =>
    b.classList.toggle("selected", b.dataset.agent === selectedAgent));
  applyAgentUI();
}

// Reflect the selected agent onto the modal: codex/kimi use a model field;
// Claude uses the target node's provider catalog when it is reachable.
function applyAgentUI() {
  const external = selectedAgent !== "claude";
  $("t-codex-sec").style.display = external ? "" : "none";
  const model = $("t-codex-model");
  model.placeholder = t(`agent.${external ? selectedAgent : "codex"}ModelPh`);
  const note = $("t-agent-auto-note");
  note.textContent = t(`agent.${external ? selectedAgent : "codex"}AutoNote`);
  if (external) {
    $("t-provider-sec").style.display = "none";
    $("prov-panel").style.display = "none";
  } else if (modalProviderAvailable) {
    $("t-provider-sec").style.display = "";
  }
}

export function selectTaskWorkspace() {
  taskRepoId = Number($("t-workspace").value) || null;
  const repo = state.repos.find(r => r.id === taskRepoId);
  $("t-cwd-sec").hidden = $("t-workspace").value !== "directory";
  $("t-workspace-hint").hidden = $("t-workspace").value !== "";
  $("t-repo-options").hidden = !repo;
  $("tm-repo").textContent = repo?.name || t($("t-workspace").value === "directory" ? "task.directoryMode" : "task.managedTitle");
  $("t-title").dataset.i18nPh = repo ? "task.titlePh" : "task.optionalTitlePh";
  $("t-title").placeholder = t($("t-title").dataset.i18nPh);
  resetTaskReferences();
  loadBranches();
}

export function openTaskModal(repoId = null, options = {}) {
  const repo = state.repos.find(r => r.id === repoId && r.status === "ready");
  if (repoId && !repo) return toast(t("toast.repoNotReady"), "error");
  nodeTask = null;
  boundPanelId = options.panelId ?? null;
  // An agent works in its panel's workspace. When the panel is fixed, the
  // workspace is not a choice: a repo panel pins its repo (and hides the
  // picker), and a repo-less panel offers only the directory modes. Otherwise a
  // dispatch could land the agent in another repo and put it in two list places.
  const boundPanel = boundPanelId == null ? null : panelMeta(boundPanelId, "", repoId);
  const panelRepo = boundPanel?.repo_id == null ? null : state.repos.find(r => r.id === boundPanel.repo_id && r.status === "ready");
  if (boundPanel?.repo_id != null && !panelRepo) return toast(t("toast.repoNotReady"), "error");
  $("t-workspace-sec").hidden = panelRepo != null;
  populateWorkspaceOptions($("t-workspace"), boundPanel && !panelRepo ? [] : state.repos);
  $("t-workspace").value = panelRepo ? String(panelRepo.id) : repo ? String(repo.id) : "";
  $("t-cwd").value = "";
  selectTaskWorkspace();
  // Name the panel the agent is joining — otherwise the form is indistinguishable
  // from a fresh one, since the panel's own fields are hidden.
  if (boundPanel?.title) $("tm-repo").textContent = `${$("tm-repo").textContent} · ${boundPanel.title}`;
  $("t-title").value = ""; $("t-prompt").value = "";   // fresh form each open
  // Panel fields: a fresh panel defaults to the repo's name as its title. When the
  // modal is adding an agent to an existing panel, the panel is fixed instead.
  $("t-panel-title").value = boundPanelId ? "" : (repo ? repo.name : "");
  $("t-panel-desc").value = "";
  $("t-panel-title").style.display = boundPanelId ? "none" : "";
  $("t-panel-desc").style.display = boundPanelId ? "none" : "";
  $("t-with-agent-row").style.display = boundPanelId ? "none" : "";
  $("t-with-agent").checked = true;
  toggleAgentFields();
  $("prov-panel").style.display = "none";              // collapse the manage panel
  modalProviderAvailable = true;
  setProviderTarget(null);
  $("t-provider-sec").style.display = "";
  // the agent picker shows for local AND remote repos — agent is a task property
  // that travels to whichever node runs it.
  // selectAgent() runs applyAgentUI, so it must come AFTER the provider-sec base
  // visibility. The last-picked agent is restored either way.
  $("t-agent-sec").style.display = "";
  $("t-codex-model").value = "";
  selectAgent(normalizeAgent(localStorage.getItem(LS_AGENT)));
  refreshAgentChoices(nodeTask?.hostId ?? null);
  sheetOpened();   // claim the mobile history entry BEFORE the sheet paints (list still on the glass)
  $("task-modal").style.display = "flex";
  if (modalProviderAvailable) refreshProviders();      // fill the target node's backend picker
  setTimeout(() => $("t-title").focus(), 30);
}
// Pure DOM close, shared by every path. Dispatch calls THIS (the sheet's history
// entry is then morphed into the terminal entry by enterTerminal — never popped).
export function closeTaskModal() {
  ++agentPickerEpoch;
  const modal = $("task-modal");
  if (modal.contains(document.activeElement)) document.activeElement.blur();
  modal.style.display = "none";
  taskBranchLoader.dispose();
  abortReferenceRequests();
  resetTaskReferences();
  nodeTask = null;
  boundPanelId = null;
}
// Cancel paths (取消 button / backdrop / Esc) additionally consume the sheet's
// mobile history entry; the platform back gesture takes the popstate route instead
// (mobile.js closes the sheet via its injected hook).
export function cancelTaskModal() { closeTaskModal(); sheetCancelled(); }

// The modal creates a panel; the agent under it is optional. Unchecking the box
// hides every agent field and renames the submit, so the same form opens an empty
// panel that agents can be added to later. Never a bare agent: the panel is
// either new (created here) or bound (opened from one).
export function toggleAgentFields() {
  const withAgent = $("t-with-agent").checked;
  $("t-agent-fields").style.display = withAgent ? "" : "none";
  $("t-submit").textContent = I18N.t(withAgent ? "task.submit" : "task.panelOnly");
}

// Open the dispatch modal for a remote node's OWN repo (from the fleet). The task
// is created ON the node, using the node's existing mirror — no re-registration
// here. Branches are listed live by the node itself (its mirror is over there);
// title and prompt behave exactly like a local dispatch.
export function openNodeTaskModal(hostId, repoId) {
  const repo = state.fleet[hostId]?.repos?.find(r => r.id === repoId && (!r.status || r.status === "ready"));
  if (!repo) return toast(t("toast.repoNotReady"), "error");
  nodeTask = { hostId, repo };
  taskRepoId = null;
  // Panels belong to this controller's own DB, so a dispatch to another node's
  // repo keeps the plain task form: no panel fields, no "panel only" submit.
  boundPanelId = null;
  $("t-panel-title").style.display = "none";
  $("t-panel-desc").style.display = "none";
  $("t-with-agent-row").style.display = "none";
  $("t-with-agent").checked = true;
  toggleAgentFields();
  $("t-workspace-sec").hidden = true;
  $("t-repo-options").hidden = false;
  $("t-title").dataset.i18nPh = "task.titlePh";
  $("t-title").placeholder = t("task.titlePh");
  resetTaskReferences();
  const hostName = state.hostsById[hostId]?.name || hostId;
  $("tm-repo").textContent = `${repo.name} @ ${hostName}`;
  $("t-title").value = ""; $("t-prompt").value = "";
  $("prov-panel").style.display = "none";
  modalProviderAvailable = true;
  setProviderTarget(hostId);
  $("t-provider-sec").style.display = "";
  // agent still travels to the node, so each supported CLI is choosable here too.
  $("t-agent-sec").style.display = "";
  $("t-codex-model").value = "";
  selectAgent(normalizeAgent(localStorage.getItem(LS_AGENT)));
  refreshAgentChoices(nodeTask?.hostId ?? null);
  sheetOpened();   // claim the mobile history entry BEFORE the sheet paints (list still on the glass)
  $("task-modal").style.display = "flex";
  loadNodeBranches(hostId, repo);
  refreshProviders();
  setTimeout(() => $("t-title").focus(), 30);
}

// Branches are verified on the selected node before a task can be submitted.
function loadNodeBranches(hostId, repo) {
  return taskBranchLoader.select({ url: `/api/nodes/${hostId}/repos/${repo.id}/branches`, defaultBranch: repo.default_branch });
}

// Shell: one click, zero form. Opens a bare tmux shell in the machine's home —
// the server auto-names it and defaults the cwd to home; the user then cd's and
// runs claude (or anything) themselves. hostId picks the machine (omit → local).
// Deliberately bare-bones for a fast start; repo/branch/worktree/prompt
// all live in the richer repo dispatch flow instead.
export async function addLocalTask() {
  const tmpId = nextTmpId();
  const hid = localHostId();
  openPending(tmpId, t("term.creating"), "", t("local.starting"));
  addPendingCard(tmpId, { kind: "local", repoId: null, hostId: hid, title: t("term.creating"), agent: "claude" });
  try {
    const r = await api("/api/tasks/local", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    dropPendingCard(tmpId);          // the real card replaces the placeholder
    await loadTasks();
    settlePending(tmpId, r.id);
    toast(t("toast.taskDispatched", { session: r.session }), "success");
  } catch (e) {
    dropPendingCard(tmpId);
    await loadTasks();
    rejectPending(tmpId, e.message);
  }
}

// Open a new bare shell ON a remote node (sinks via the node's own tdsp). The shell
// lives on the node, so it surfaces through the fleet. Mirrors addLocalTask's optimistic
// feel — a dock loading window + placeholder card up before the (ssh-slow) POST — then
// attaches to the node's live shell via the fleet path (loadFleet + connectNode).
export async function addNodeShell(hostId) {
  const tmpId = nextTmpId();
  openPending(tmpId, t("term.creating"), "", t("local.starting"));
  addPendingCard(tmpId, { kind: "local", repoId: null, hostId, title: t("term.creating"), agent: "claude" });
  try {
    const r = await api(`/api/nodes/${hostId}/tasks/local`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    dropPendingCard(tmpId);          // the real fleet card replaces the placeholder
    await loadFleet();
    settleNodePending(tmpId, hostId, r.id);
    nudgeFleet();
    toast(t("toast.taskDispatched", { session: r.session }), "success");
  } catch (e) {
    dropPendingCard(tmpId);
    await loadFleet();
    rejectPending(tmpId, e.message);
  }
}

function loadBranches() {
  const id = taskRepoId;
  const repo = state.repos.find(r => r.id === id);
  return taskBranchLoader.select(repo ? { url: `/api/repos/${id}/branches`, defaultBranch: repo.default_branch } : null);
}

// Dispatch a repo task to a remote node's own repo. The node creates the worktree
// from its existing mirror + owns the task, so it surfaces via the fleet (not this
// controller's db). Optimistic like a local dispatch: a placeholder card + dock
// spinner cover the POST, which blocks while the node builds the worktree (git fetch
// over ssh can be slow), then settle into the node's live terminal.
async function addNodeTask() {
  const { hostId, repo } = nodeTask;
  try { await requireAgent(selectedAgent, hostId); } catch (e) { return toast(e.message, "error"); }
  const references = referencePayload();
  if (references == null) return toast(t("toast.taskFieldsRequired"), "error");
  const external = selectedAgent !== "claude";
  const providerShown = $("t-provider-sec").style.display !== "none";
  const body = {
    repo_id: repo.id,
    base: Selects["t-base"].value, title: $("t-title").value.trim(),
    prompt: $("t-prompt").value,
    provider_id: providerShown ? selectedProviderId() : null,
    agent: selectedAgent,
    model: external ? ($("t-codex-model").value.trim() || null) : null,
    references,
  };
  if (!body.base || !body.title) return toast(t("toast.taskFieldsRequired"), "error");
  // Same optimistic feedback as a local dispatch (addTask): a dock loading window +
  // a placeholder card in the node's repo group, both up BEFORE the POST — which is
  // ssh-slow (the node fetches the branch + builds the worktree over there), so a
  // click must never sit silent. The card carries hostId so it lands only in this
  // node's fleet group; on success it settles into the node's live terminal.
  const tmpId = nextTmpId();
  closeTaskModal();
  openPending(tmpId, body.title, body.prompt ? `· ${body.prompt}` : "", t("loading.creatingWorktree"));
  addPendingCard(tmpId, { kind: "repo", repoId: repo.id, hostId, title: body.title, agent: body.agent });
  try {
    const r = await api(`/api/nodes/${hostId}/tasks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    dropPendingCard(tmpId);          // the real fleet card replaces the placeholder
    await loadFleet();
    settleNodePending(tmpId, hostId, r.id);
    nudgeFleet();                    // catch the creating→running flip before the 15s poll
    toast(t("toast.taskDispatched", { session: r.session }), "success");
  } catch (e) {
    dropPendingCard(tmpId);
    await loadFleet();
    rejectPending(tmpId, e.message);
  }
}

export async function addTask() {
  if (directoryCheckPending) return;
  if ((nodeTask || taskRepoId) && !taskBranchLoader.ready) return toast(t("task.branchesRequired"), "error");
  if (nodeTask) return addNodeTask();
  // The panel is what this form creates; the agent under it is optional. Every
  // check that can refuse the submission runs FIRST: writing the panel before
  // them leaves an empty panel behind on a typo, and the retry then collides with
  // the name it just created.
  const withAgent = $("t-with-agent").checked;
  const title = $("t-title").value.trim();
  const baseBranch = Selects["t-base"].value;
  let destination = null, references = null;
  if (withAgent) {
    try { destination = workspaceSelection($("t-workspace").value, $("t-cwd").value); }
    catch (e) { $("t-cwd").focus(); return toast(e.message, "error"); }
    directoryCheckPending = true;
    try { await requireAgent(selectedAgent); } catch (e) { return toast(e.message, "error"); }
    finally { directoryCheckPending = false; }
    references = referencePayload();
    if (references == null) return toast(t("toast.taskFieldsRequired"), "error");
    // A repo dispatch needs a branch and a title; this is the check that used to
    // run after the panel was already written.
    if (destination.repo_id && (!baseBranch || !title)) return toast(t("toast.taskFieldsRequired"), "error");
    if (!destination.repo_id) {
      directoryCheckPending = true;
      try {
        const capabilities = await requireDirectoryTasks(destination.cwd_mode === "managed");
        if (references.length && !capabilities.directory_references) throw new Error(t("task.referencesUnsupported"));
      }
      catch (e) { return toast(e.message, "error", 8000); }
      finally { directoryCheckPending = false; }
    }
  }
  // Only now is the panel written. If the dispatch itself fails afterwards the
  // panel stays empty — a legal state, and the place to retry from.
  let panelId = boundPanelId;
  if (!panelId) {
    const panelTitle = $("t-panel-title").value.trim();
    if (!panelTitle) { $("t-panel-title").focus(); return toast(t("toast.taskFieldsRequired"), "error"); }
    const selectedRepo = Number($("t-workspace").value);
    const panelRepo = Number.isSafeInteger(selectedRepo) && selectedRepo > 0 ? selectedRepo : null;
    try {
      const panel = await api("/api/panels", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: panelTitle, description: $("t-panel-desc").value, repo_id: panelRepo }) });
      panelId = panel.id;
    } catch (error) { return toast(error.message, "error"); }
  }
  if (!withAgent) {
    closeTaskModal();
    await loadTasks();
    return toast(t("task.panelCreate"), "success");
  }
  // provider_id belongs to the target node's own provider catalog. A hidden picker
  // sends null, which means the target node's default Claude login.
  const providerShown = $("t-provider-sec").style.display !== "none";
  const external = selectedAgent !== "claude";
  const body = {
    ...destination, base_branch: baseBranch,
    title, prompt: $("t-prompt").value,
    provider_id: providerShown ? selectedProviderId() : null,   // null == default claude login
    agent: selectedAgent,
    agent_model: external ? ($("t-codex-model").value.trim() || null) : null,
    references,
    panel_id: panelId,
  };
  if (body.repo_id && (!body.base_branch || !body.title)) return toast(t("toast.taskFieldsRequired"), "error");
  if (!body.repo_id) {
    directoryCheckPending = true;
    try {
      const capabilities = await requireDirectoryTasks(body.cwd_mode === "managed");
      if (references.length && !capabilities.directory_references) throw new Error(t("task.referencesUnsupported"));
    }
    catch (e) { return toast(e.message, "error", 8000); }
    finally { directoryCheckPending = false; }
  }
  // Spin up BOTH placeholders before clearing the form (so the title can label them):
  // a card in the left list (selected, replacing the old selection) and the dock
  // loading window. Expand the repo group so the new card is visible even if it was
  // collapsed. The POST runs in the background and resolves into the same window —
  // success → live terminal, failure → inline error — with no global overlay.
  const tmpId = nextTmpId();
  closeTaskModal();
  openPending(tmpId, body.title || t("term.creating"), body.prompt ? `· ${body.prompt}` : "", t(body.repo_id ? "loading.creatingWorktree" : "task.startingAgent"));
  if (body.repo_id) expandRepo(body.repo_id);
  addPendingCard(tmpId, { kind: body.repo_id ? "repo" : "directory", repoId: body.repo_id, hostId: body.repo_id ? null : localHostId(), title: body.title || t("term.creating"), agent: body.agent, automaticTitle: !body.title, panelId: body.panel_id });
  $("t-title").value = ""; $("t-prompt").value = "";
  try {
    const r = await api("/api/tasks", { method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify({ ...body, background: !!body.repo_id }) });
    dropPendingCard(tmpId);          // the real card replaces the placeholder
    await loadTasks();
    settlePending(tmpId, r.id);
    if (r.status !== "creating") toast(t("toast.taskDispatched", { session: r.session }), "success");
  } catch (e) {
    dropPendingCard(tmpId);
    await loadTasks();
    rejectPending(tmpId, e.message);
  }
}

// client-side temp ids for in-flight creation placeholders (no real task id yet)
let tmpSeq = 0;
function nextTmpId() { return "tmp" + (++tmpSeq); }

// ---- optimistic placeholder cards (left list) ----
// Mirror the dock loading window (terminal.js) with a card in the list, so creation
// gives instant feedback in BOTH places. Keyed by the same client temp id, dropped
// the moment the POST resolves; loadTasks() then renders the real card. repoId/hostId
// /kind place the card in the right group; title labels it.
let pendingCards = new Map();   // tmpId -> { tmpId, repoId, hostId, kind, title, agent }

// Register a placeholder and make it the selection (clearing whatever card was open —
// the new task takes over the dock), then re-render so it paints into the list.
function addPendingCard(tmpId, info) {
  pendingCards.set(tmpId, { tmpId, ...info });
  state.selectedTaskId = null;
  rerender();
}
function dropPendingCard(tmpId) { pendingCards.delete(tmpId); }

// the local machine's id, for shell placeholders dispatched without an explicit host
function localHostId() {
  const h = Object.values(state.hostsById).find(h => h.kind === "local");
  return h ? h.id : null;
}

// pending cards belonging to a repo group / a machine's Shells group (hosts.js renderList).
// Local controller repos carry hostId == null; a remote node's repo card carries the
// node's id and renders via pendingNodeRepoCards — the two never cross-render even if a
// controller repo id happens to equal a node's fleet repo id (separate DBs).
export function pendingRepoCards(repoId) {
  return [...pendingCards.values()].filter(p => p.kind === "repo" && p.hostId == null && p.repoId === repoId && p.panelId == null);
}
export function pendingNodeRepoCards(hostId, repoId) {
  return [...pendingCards.values()].filter(p => p.kind === "repo" && p.hostId === hostId && p.repoId === repoId);
}
export function pendingShellCards(hostId) {
  return [...pendingCards.values()].filter(p => p.kind === "local" && p.hostId === hostId);
}
export function pendingDirectoryCards(hostId) {
  return [...pendingCards.values()].filter(p => p.kind === "directory" && p.hostId === hostId && p.panelId == null);
}
// A creation in flight is shown by its panel's own row ("creating"), not as a card
// of its own — the panel is the unit in the list, and the new agent belongs to it.
export function pendingForPanel(panelId) {
  return [...pendingCards.values()].filter(p => p.panelId === panelId);
}
// A real (server-polled) 'creating' task is hidden while its optimistic placeholder
// is still up, so the two never double-render in the gap before the POST resolves.
// Repo tasks match on repo + title; shells match on host (a shell has no real title
// until the server assigns one).
export function isShadowedByPending(tk) {
  if (tk.status !== "creating") return false;
  for (const p of pendingCards.values()) {
    if (p.kind === "local") { if (tk.kind === "local" && p.hostId === tk.host_id) return true; }
    else if (p.kind === "directory") { if (tk.kind === "directory" && p.hostId === tk.host_id && p.agent === tk.agent && (p.automaticTitle || p.title === tk.title)) return true; }
    else if (tk.repo_id === p.repoId && p.title === tk.title) return true;
  }
  return false;
}
// The fleet-view twin of isShadowedByPending: a remote node's freshly-polled
// 'creating' task is hidden while our optimistic placeholder for it is still up, so
// the fleet card and the placeholder never briefly double-render (the 15s fleet poll
// can fire mid-dispatch). Matched within one host: repo tasks by repo + title, shells
// by host (a shell has no stable title until the node names it).
export function isShadowedByNodePending(hostId, tk) {
  if (tk.status !== "creating") return false;
  for (const p of pendingCards.values()) {
    if (p.hostId !== hostId) continue;
    if (p.kind === "local") { if (tk.kind === "local") return true; }
    else if (tk.repo_id === p.repoId && p.title === tk.title) return true;
  }
  return false;
}
// One placeholder card: a pulsing "creating" dot + the title, selected while its
// loading window is the active dock view, clickable to re-focus that window. No
// data-id/data-order-key — it isn't connectable or drag-reorderable until it's real.
// NOTE: no selection class in the markup — selection is painted AFTER render by
// paintSelection (all three card kinds). Baking it into the HTML made the list's
// byte-identical rebuild cache miss on every selection change, so switching tasks
// forced a full innerHTML rebuild (animation restarts = the visible flash, and a
// transient old/new double-selection during the swap).
export function pendingCard(p) {
  // agent picks the card's colour (task-claude / task-codex / task-kimi accent bar + tint).
  const agent = normalizeAgent(p.agent);
  return `<div class="card task pending-card task-${agent} clickable" data-pending="${p.tmpId}" onclick="focusPending('${p.tmpId}')">
    <div class="t"><span class="sdot cloning" title="${I18N.t("task.creating")}"></span>
      <span class="tname">${escapeText(p.title)}</span></div>
    <div class="muted">${I18N.t("task.creating")}</div>
  </div>`;
}
// Clicking a still-loading placeholder card brings its window back to the dock.
export function focusPending(tmpId) {
  if (!showPending(tmpId)) return;   // already resolved — nothing to focus
  state.selectedTaskId = null;
  paintSelection();
}

// Creation succeeded: if its placeholder is still the visible dock view, swap to
// the live terminal; otherwise just drop the (backgrounded) placeholder — the task
// is now a normal card the user can click.
function settlePending(tmpId, taskId) {
  if (pendingIsActive(tmpId)) connect(taskId);   // showPane() clears the placeholder
  closePending(tmpId);
}

// The remote twin of settlePending: a node task lives in the fleet, so it attaches
// over ssh via connectNode (not the local connect). Call it after loadFleet(), so the
// just-created task is in the snapshot connectNode reads. If the snapshot hasn't caught
// it yet, connectNode no-ops and the card simply appears on the next fleet poll.
function settleNodePending(tmpId, hostId, taskId) {
  if (pendingIsActive(tmpId) && taskId != null) connectNode(hostId, taskId);
  closePending(tmpId);
}

// After a remote dispatch, the 15s fleet poll lags the creating→running flip; nudge a
// couple of quick refreshes so the new card's status light catches up promptly.
function nudgeFleet() { setTimeout(loadFleet, 2000); setTimeout(loadFleet, 6000); }

// Creation failed: show the error in its window if still visible, else fall back to
// a toast (the failed task also surfaces as an error card via loadTasks()).
function rejectPending(tmpId, message) {
  if (pendingIsActive(tmpId)) { failPending(tmpId, message); return; }
  closePending(tmpId);
  toast(t("toast.dispatchFailed", { error: message }), "error", 6000);
}

// Panels on this node, newest first. Refreshed with the task poll; the list uses
// them to head each panel and to show one that has no agents yet.
let panelsCache = [], panelCap = 10;
export async function loadPanels(options = {}) {
  const payload = await readWorkbenchData("/api/panels", options).catch(() => null);
  let notice=document.getElementById('migration-notice');
  if (!notice) { notice=document.createElement('div'); notice.id='migration-notice'; notice.className='migration-notice'; document.querySelector('.wrap').prepend(notice); }
  notice.hidden=!['pending','checking'].includes(payload?.migration?.state);
  notice.replaceChildren();
  if (!notice.hidden) {
    const message=document.createElement('span'); message.textContent=payload.migration.error || '正在恢复旧任务分组，本机会话可继续使用…'; notice.append(message);
    if (payload.migration.state==='pending') {
      const retry=document.createElement('button'); retry.className='sec'; retry.textContent='重试';
      retry.onclick=async()=>{retry.disabled=true;try{await api('/api/migration/retry',{method:'POST'});await loadTasks();}catch(e){toast(e.message,'error');}finally{retry.disabled=false;}};
      notice.append(retry);
    }
  }
  if (Array.isArray(payload?.panels)) panelsCache = payload.panels;
  if (Number.isSafeInteger(payload?.max_agents) && payload.max_agents > 0) panelCap = payload.max_agents;
  return panelsCache;
}
const panelMeta = (panelId, fallbackTitle, repoId) =>
  panelsCache.find(panel => panel.id === panelId) || { id: panelId, repo_id: repoId, title: fallbackTitle, agents: 0 };
// One panel, one row. The agents inside a panel are its working set, not separate
// entries: the sidebar is the panel level, and which agent you are looking at is
// chosen in the dock's chip (remembered per panel). The row carries what the panel
// is — name, description, how many of its agents are running — plus the two
// actions that belong to the panel itself: add an agent, delete the panel.
function panelRow(panel, members, pending) {
  // The cap counts every agent the panel has, archived ones included — that is
  // the server's number, and the live list can be smaller than it.
  const fill = panelCounts(panel, members, panelCap);
  const running = members.filter(tk => tk.alive).length;
  const dot = pending.length
    ? `<span class="sdot cloning" aria-hidden="true"></span>`
    : running
      ? `<span class="sdot live" aria-hidden="true"></span>`
      : `<span class="sdot" aria-hidden="true"></span>`;
  const add = fill.full ? "" : `<button class="grp-act panel-add" title="${I18N.t("task.panelAdd")}" aria-label="${I18N.t("task.panelAdd")}" onclick="event.stopPropagation();openTaskModal(${panel.repo_id ?? "null"},{panelId:${panel.id}})"><span class="j-icon" data-icon="plus" aria-hidden="true"></span></button>`;
  const legacy = panel.legacy ? `<button class="sec panel-legacy" onclick="event.stopPropagation();showLegacyPanel(${panel.id})">旧记录</button>` : "";
  const del = `<button class="grp-act panel-del" title="${I18N.t("task.panelDelete")}" aria-label="${I18N.t("task.panelDelete")}" onclick="event.stopPropagation();deletePanelConfirm(${panel.id})"><span class="j-icon" data-icon="trash" aria-hidden="true"></span></button>`;
  const meta = pending.length
    ? I18N.t("task.panelCreating")
    : panel.description
      ? escapeText(panel.description)
      : members.length
        ? I18N.t("task.panelMeta", { agents: members.length, running })
        : I18N.t(fill.archived ? "task.panelArchived" : "task.panelEmpty");
  return `<div class="card panel-row${pending.length ? " is-creating" : ""}" data-panel="${panel.id}" onclick="openPanel(${panel.id})">
    <div class="p-head">${dot}<span class="p-name" title="${I18N.t("task.panelRenameHint")}" ondblclick="renamePanel(event,${panel.id})">${escapeText(panel.title)}</span><span class="p-count">${fill.total}/${fill.cap}</span>${legacy}${add}${del}</div>
    <div class="p-meta">${meta}</div>
  </div>`;
}
// Lay the repo's agents out by panel, preserving the list's own order: a panel
// appears where its first agent sits, and a task with no panel_id (created
// before panels existed) stays a flat card — it was never in a shared set.
export function panelLayout(repoId, tasks, orderKey) {
  const rows = panelRows(tasks);
  let html = "";
  for (const row of rows) {
    if (row.panelId == null) { html += taskCard(row.task, true, orderKey); continue; }
    html += panelRow(panelMeta(row.panelId, row.tasks[0].title, repoId), row.tasks, pendingForPanel(row.panelId));
  }
  // Panels of this repo that no live agent claimed still belong in the list: the
  // panel is not gone, it is empty right now.
  for (const panel of unclaimedPanels(panelsCache, rows, repoId)) html += panelRow(panel, [], pendingForPanel(panel.id));
  return html;
}
// Did a repo leave any panel out of its task list? Used to decide whether an
// otherwise-empty repo group still has something to show.
export function hasPanelsFor(repoId) {
  return panelsCache.some(panel => panel.repo_id === repoId);
}

// A one-time import preserves unsent material as read-only records. Reusing a
// draft opens the ordinary node form; it never replays a cloud request.
export async function showLegacyPanel(panelId) {
  let record;
  try { record=await api(`/api/panels/${panelId}/legacy`); } catch(e){return toast(e.message,'error');}
  const panel=panelsCache.find(p=>p.id===panelId);
  const dialog=document.createElement('dialog'); dialog.className='modal confirmation-dialog legacy-dialog';
  const title=document.createElement('h2'); title.textContent='旧记录 · '+(panel?.title || record.title);
  const note=document.createElement('p'); note.textContent='这些记录已保存在此设备。未发送的消息不会自动发送；未启动的实例可重新填写创建。';
  const close=document.createElement('button'); close.className='sec'; close.textContent='关闭'; close.onclick=()=>dialog.close();
  dialog.append(title,note,close);
  for(const issue of record.issues || []) {const line=document.createElement('p');line.textContent=issue;dialog.append(line);}
  for(const actor of record.actors || []) {
    const row=document.createElement('section'); row.className='legacy-record';
    const name=document.createElement('strong');name.textContent=(actor.name || '未命名实例')+' · '+actor.agent;
    const desc=document.createElement('p'); desc.textContent=actor.description || '';
    if(actor.pending_configuration)desc.textContent+='\n带入名称与 Agent；工作区和初始消息请在新建表单中核对。';
    row.append(name,desc);
    if (actor.pending_configuration===true && ['claude','codex','kimi','pi'].includes(actor.agent)) {
      const create=document.createElement('button');create.className='sec';create.textContent='填写新实例';
      create.onclick=()=>{
        dialog.close();openTaskModal(panel?.repo_id ?? null,{panelId});selectAgent(actor.agent);
        $('t-title').value=actor.name || ''; $('t-prompt').value=record.description || '';
      };
      row.append(create);
    }
    dialog.append(row);
  }
  const states={ready:'原待发送',dispatching:'原发送中',unknown:'原结果待核对',delivered:'原已投递',failed:'原投递失败',rejected:'原已拒绝'};
  for(const request of record.requests || []) {
    const row=document.createElement('section');row.className='legacy-record';
    const heading=document.createElement('strong');heading.textContent=states[request.state] || '旧消息';
    const text=document.createElement('p');text.textContent=request.text || '';
    row.append(heading,text);dialog.append(row);
  }
  dialog.addEventListener('close',()=>dialog.remove());document.body.append(dialog);dialog.showModal();
}

// Which agent of a panel the user last looked at, so a panel row reopens where
// they left it instead of jumping to the newest agent every time.
const panelChoice = new Map();
// Clicking a panel opens its agent in the dock — the same move as picking one in
// the bar's chip. A panel with nothing running yet still opens whatever it has,
// and a panel whose agents are all archived says so instead of guessing.
export function openPanel(id) {
  const panelId = Number(id);
  const pending = pendingForPanel(panelId);
  const members = taskOrder.map(taskId => tasksById[taskId])
    .filter(tk => tk && tk.panel_id === panelId && tk.status !== "cleaned");
  if (!members.length) {
    if (pending.length) return focusPending(pending[0].tmpId);
    return toast(I18N.t("task.panelNoAgents"), "error");
  }
  const remembered = members.find(tk => tk.id === panelChoice.get(panelId));
  // Prefer a running agent, then the newest — the one a user is most likely to want.
  const target = remembered || members.find(tk => taskLifecycle(tk).active) || members[0];
  panelChoice.set(panelId, target.id);
  connect(target.id);
}

// ---- editing a panel from its heading ----
// A panel is a name and a description the user owns, so both are editable in
// place (double-click the name) and the panel can be removed. Deleting never
// takes its agents with it: the server drops them back to panels of their own.
// `editingPanelId` holds the list's rebuild lock while the input is live, the same
// way `editingTaskKey` protects a card's rename from the 4s poll.
let editingPanelId = null;
export function isEditingPanel() { return editingPanelId != null; }
export function renamePanel(event, id) {
  event.stopPropagation();
  const span = event.currentTarget;
  if (!span || editingPanelId === id) return;
  const panel = panelsCache.find(candidate => candidate.id === id);
  if (!panel) return;
  editingPanelId = id;
  const head = span.closest(".p-head");
  const existingDesc = head?.parentNode?.querySelector(".p-meta");

  const input = document.createElement("input");
  input.className = "tname-edit grp-name-edit";
  input.value = panel.title;
  input.size = 1;                             // let flex size it, never force a wrap
  // The description is the panel's second half, so it is edited in the same
  // move: Tab (or a click) steps down to it, Enter commits both.
  const desc = document.createElement("input");
  desc.className = "panel-desc-edit";
  desc.value = panel.description || "";
  desc.placeholder = I18N.t("task.panelDescPh");
  desc.setAttribute("aria-label", I18N.t("task.panelDescPh"));

  let done = false;                           // guards Enter-then-blur double commit
  const finish = async commit => {
    if (done) return; done = true;
    const next = input.value.trim();
    const nextDesc = desc.value.trim();
    const changed = next && (next !== panel.title || nextDesc !== (panel.description || ""));
    if (commit && changed) {
      input.disabled = true; desc.disabled = true;
      input.classList.add("saving");
      try {
        const r = await api(`/api/panels/${id}`, {
          method: "PATCH", headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: next, description: nextDesc }),
        });
        // Resolve again after the await: a poll may have replaced the cache entry.
        const latest = panelsCache.find(candidate => candidate.id === id);
        if (latest) { latest.title = r.title; latest.description = r.description; }
        const open = tasksById[state.selectedTaskId];
        if (open?.panel_id === id) paintPanelBar();
      } catch (e) { toast(e.message, "error"); }
    }
    editingPanelId = null;
    rerender();                               // rebuild the heading from the updated cache
  };

  const keys = e => {
    if (e.key === "Enter") { e.preventDefault(); finish(true); }
    else if (e.key === "Escape") { e.preventDefault(); finish(false); }
  };
  input.onkeydown = desc.onkeydown = keys;
  input.onclick = desc.onclick = e => e.stopPropagation();
  input.ondblclick = desc.ondblclick = e => e.stopPropagation();
  // Tabbing from the name into the description is not a commit; leaving both is.
  input.onblur = e => { if (e.relatedTarget !== desc) finish(true); };
  desc.onblur = () => finish(true);           // click away saves

  span.style.display = "none";
  span.after(input);
  if (existingDesc) existingDesc.style.display = "none";
  if (head?.parentNode) head.after(desc);
  input.focus();
  input.select();
}

// Removing a panel is safe by construction (its agents become panels of their
// own), so the confirmation says what it means rather than warning about data
// loss. The task list is refetched because the server clears their panel_id.
export async function deletePanelConfirm(id) {
  const panel = panelsCache.find(candidate => candidate.id === id);
  if (!panel) return;
  const ok = await confirmDialog(I18N.t("task.panelDeleteConfirm", { title: panel.title }), {
    title: I18N.t("task.panelDelete"), okText: I18N.t("task.panelDelete"), danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/panels/${id}`, { method: "DELETE" });
    panelsCache = panelsCache.filter(candidate => candidate.id !== id);
    if (tasksById[state.selectedTaskId]?.panel_id === id) closePanelSwitch();
    await loadTasks();
  } catch (e) { toast(e.message, "error"); }
}

// ---- the right bar's panel switcher ----
// The open task's panel, and its other agents, right where you are working. The
// switcher only navigates (connect) — it never starts, stops or re-points anything,
// so it stays safe to use mid-conversation.
let panelMenuOpen = false, panelMenuMarkup = "", agentNavigation;
const panelMembers = panelId => taskOrder.map(id => tasksById[id])
  .filter(tk => tk && tk.panel_id === panelId && tk.status !== "cleaned");
export function paintPanelBar() {
  agentNavigation?.paint();
  const el = $("term-panel"), menu = $("term-panel-menu");
  if (!el) return;
  const task = tasksById[state.selectedTaskId];
  const panel = task?.panel_id == null ? null : panelMeta(task.panel_id, task.title, task.repo_id);
  if (!panel) { closePanelSwitch(); el.hidden = true; return; }
  el.hidden = false;
  el.title = panel.description || I18N.t("task.panelSwitch");
  $("term-panel-name").textContent = panel.title;
  const count = $("term-panel-count"), members = panelMembers(panel.id), fill = panelCounts(panel, members, panelCap);
  count.textContent = `${fill.total}/${fill.cap}`;
  count.hidden = members.length < 2;
  if (panelMenuOpen && menu) paintPanelMenu(panel, members, task.id);
}
// An agent's controls live in this menu now: the sidebar is the panel level, so
// stopping, resuming, removing a worktree or deleting one agent happens on the
// agent you are looking at, not on a card.
function panelOptionOp(tk) {
  const lifecycle = taskLifecycle(tk);
  if (lifecycle.active) return { op: "archive", label: I18N.t("task.stopTitle"), glyph: `<span class="j-icon" data-icon="stop" aria-hidden="true"></span>` };
  if (lifecycle.resumable) return { op: "resume", label: I18N.t("task.resumeTitle"), glyph: `<span class="j-icon" data-icon="refresh" aria-hidden="true"></span>` };
  if (tk.hasWorktree) return { op: "removeWt", label: I18N.t("task.removeWorktree"), glyph: `<span class="j-icon" data-icon="trash" aria-hidden="true"></span>` };
  return { op: "delete", label: I18N.t("task.deleteRecord"), glyph: `<span class="j-icon" data-icon="trash" aria-hidden="true"></span>` };
}
function paintPanelMenu(panel, members, currentId) {
  const menu = $("term-panel-menu");
  const fill = panelCounts(panel, members, panelCap);
  const options = members.map(tk => {
    const runtime = taskRuntimePresentation(tk, I18N.t);
    const action = panelOptionOp(tk);
    const title = escapeText(tk.title);
    const meta = escapeText(`#${tk.id} · ${agentName(tk.agent || "claude")} · ${runtime.label}`);
    const rename = escapeText(I18N.t("task.rename"));
    const actionLabel = escapeText(action.label);
    return `<div class="panel-opt${tk.id === currentId ? " on" : ""}">
      <button type="button" class="panel-opt-select" data-id="${tk.id}" aria-current="${tk.id === currentId}">
        <span class="sdot ${runtime.dot}" aria-hidden="true"></span>
        <span class="panel-opt-info">
          <span class="panel-opt-name" title="${title}">${title}</span>
          <span class="panel-opt-meta" title="${meta}">${meta}</span>
        </span>
      </button>
      <span class="panel-opt-actions">
        <button type="button" class="panel-opt-act" data-op="rename" data-id="${tk.id}" title="${rename}" aria-label="${rename} ${title}"><span class="j-icon" data-icon="edit" aria-hidden="true"></span></button>
        <button type="button" class="panel-opt-act${action.op === "resume" ? "" : " panel-opt-danger"}" data-op="${action.op}" data-id="${tk.id}" title="${actionLabel}" aria-label="${actionLabel} ${title}">${action.glyph}</button>
      </span>
    </div>`;
  }).join("");
  const add = fill.full ? "" : `<button type="button" class="panel-opt-add" data-add="1">
      <span class="j-icon" data-icon="plus" aria-hidden="true"></span>${I18N.t("task.newInstance")}</button>`;
  const markup = (options || `<div class="panel-empty-note">${I18N.t("task.panelEmpty")}</div>`) + add;
  menu.setAttribute("aria-label", I18N.t("task.panelSwitch"));
  // Polling unchanged tasks must not replace the button being used by the keyboard.
  if (markup !== panelMenuMarkup) { menu.innerHTML = markup; panelMenuMarkup = markup; }
}
export function togglePanelSwitch() {
  if (panelMenuOpen) return closePanelSwitch();
  const task = tasksById[state.selectedTaskId];
  if (task?.panel_id == null) return;
  panelMenuOpen = true;
  $("term-panel-menu").hidden = false;
  $("term-panel").setAttribute("aria-expanded", "true");
  paintPanelBar();
}
export function closePanelSwitch() {
  panelMenuOpen = false;
  const menu = $("term-panel-menu");
  if (menu) menu.hidden = true;
  $("term-panel")?.setAttribute("aria-expanded", "false");
}
// Switching is the same move as clicking the panel's row: bring that agent's
// session into the dock. The menu closes first so the bar repaints once. The pick
// is remembered so the panel row reopens here next time.
export function switchPanelAgent(id) {
  const task = tasksById[Number(id)];
  if (task?.panel_id != null) panelChoice.set(task.panel_id, Number(id));
  closePanelSwitch();
  connect(Number(id));
}
// The composer's "@" menu, resolved by the dock's own task cache: a task outside
// a panel has no siblings to point at, so it gets no menu at all.
export function panelMentionOptions(taskId, query = "") {
  const task = tasksById[Number(taskId)];
  if (!task || task.panel_id == null) return [];
  return mentionOptions(panelMembers(task.panel_id), task.id, query);
}
const panelOps = { archive, resume, removeWt, delete: deleteTask };
async function runPanelOption(op, id) {
  closePanelSwitch();
  if (op==='rename') {
    const current=tasksById[id]?.title || '';
    const next=await promptDialog(I18N.t('task.instanceName'), {title:I18N.t('task.renameInstance'),value:current});
    if (!next?.trim() || next.trim()===current) return;
    try { const result=await api(`/api/tasks/${id}`,{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({title:next.trim()})}); if(state.selectedTaskId===id)$('term-title').textContent=`#${id} ${result.title}`; await loadTasks(); paintPanelBar(); }
    catch(e){toast(e.message,'error');}
    return;
  }
  panelOps[op]?.(id);
}
export function initPanelSwitch() {
  agentNavigation = createAgentNavigation({
    snapshot: () => ({
      tasks: taskOrder.map(id => tasksById[id]).filter(task => task && task.kind !== 'local' && task.status !== 'cleaned' && (state.activeHostId == null || hostOfTask(task) === state.activeHostId)),
      panels: panelsCache, repos: state.repos, current: state.selectedTaskId, host: state.activeHostId,
    }),
    select: switchPanelAgent, beforeOpen: closePanelSwitch,
  });
  $("term-panel-menu")?.addEventListener("click", event => {
    const act = event.target.closest(".panel-opt-act");
    if (act) { event.stopPropagation(); return runPanelOption(act.dataset.op, Number(act.dataset.id)); }
    const add = event.target.closest(".panel-opt-add");
    if (add) {
      const task = tasksById[state.selectedTaskId];
      const panel = task?.panel_id == null ? null : panelMeta(task.panel_id, task.title, task.repo_id);
      closePanelSwitch();
      if (panel) openTaskModal(panel.repo_id ?? null, { panelId: panel.id });
      return;
    }
    const option = event.target.closest(".panel-opt-select");
    if (option) switchPanelAgent(option.dataset.id);
  });
  document.addEventListener("click", event => {
    if (panelMenuOpen && !event.target.closest("#term-panel, #term-panel-menu")) closePanelSwitch();
  });
  document.addEventListener("keydown", event => {
    if (panelMenuOpen && event.key === "Escape") {
      event.preventDefault();
      closePanelSwitch();
      $("term-panel")?.focus();
    }
  });
}

export function taskCard(t, online, orderKey = null) {
  const lifecycle = taskLifecycle(t);
  const active = lifecycle.active;
  // agent picks the card's colour (task-claude / task-codex / task-kimi accent bar + tint).
  const agent = normalizeAgent(t.agent);
  // one corner action per state — stop (active) / cleanup (cleaned)
  // NOTE: the param is `t` (the task), so it shadows the global t() — use I18N.t here.
  // `needsHost` actions run a command ON the machine, so they're disabled while
  // the machine is offline; "delete record" is pure DB and stays available.
  let icon, note = "";
  if (active) {
    icon = { glyph: `<span class="stop-ico" aria-hidden="true"></span>`, cls: " stop", title: I18N.t("task.stopTitle"), fn: `archive(${t.id})`, needsHost: true };
  } else if (t.hasWorktree) {
    icon = { glyph: `<span class="j-icon" data-icon="trash" aria-hidden="true"></span>`, cls: "", title: I18N.t("task.removeWorktree"), fn: `removeWt(${t.id})`, needsHost: true };
    note = `<div class="muted">${I18N.t("task.worktreeKept")}</div>`;
  } else {
    icon = { glyph: `<span class="j-icon" data-icon="trash" aria-hidden="true"></span>`, cls: "", title: I18N.t("task.deleteRecord"), fn: `deleteTask(${t.id})`, needsHost: false };
  }
  const disabled = icon.needsHost && !online;
  // resumable: the worktree is on disk but the tmux session is gone — whether the
  // task is still live (mis-kill / host reboot / claude crash) OR already archived
  // (cleaned, worktree kept). Offer a one-click relaunch (claude --continue) that
  // reattaches the prior conversation; resuming an archived task flips it back to
  // running (server side), so it rejoins the active list on the next poll.
  const resumable = lifecycle.resumable;
  const resumeBtn = resumable
    ? `<button class="t-resume" title="${I18N.t("task.resumeTitle")}" ${disabled ? "disabled" : ""} onclick="event.stopPropagation();resume(${t.id})"><span class="j-icon" data-icon="refresh" aria-hidden="true"></span> ${I18N.t("task.resume")}</button>`
    : "";
  // local quick tasks have no branch/MR — show their working dir + a "local" tag
  const safeCwd = escapeText(t.cwd || "~");
  const meta = t.kind === "local" || t.kind === "directory"
    ? `<div class="muted"><span class="j-icon" data-icon="folder" aria-hidden="true"></span> <code>${safeCwd}</code> <span class="tag-local">${t.kind === "directory" ? agent : I18N.t("local.tag")}</span></div>`
    : `<div class="muted">${t.base_branch} → <code>${t.work_branch}</code></div>`;
  const runtime = taskRuntimePresentation(t, I18N.t);
  const dot = `<span class="sdot ${runtime.dot}" title="${escapeText(runtime.label)}"></span>`;
  if (active && runtime.detail) note = `<div class="muted">${escapeText(runtime.detail)}</div>`;
  // Single-clicking the title opens the card; double-clicking still renames it.
  const head = `<div class="t">${dot}#${t.id} <span class="tname" title="${I18N.t("task.renameHint")}" ondblclick="renameTask(event,${t.id})">${escapeText(t.title)}</span>${handoffReportButton(t)}</div>
    ${meta}`;
  // Retained exited panes stay readable; only Resume starts another process.
  const open = (lifecycle.connectable || (active && (t.status === "creating" || t.status === "error"))) ? ` clickable" onclick="connect(${t.id})` : "";
  if (t.status === "creating") note = `<div class="muted">${escapeText(t.preparation?.stage || I18N.t("task.creating"))}</div>`;
  // selection is painted post-render by paintSelection, NOT baked into the markup —
  // see pendingCard's note (keeps the list's rebuild cache selection-agnostic).
  // data-order-key marks a card as drag-reorderable (reorder.js). The renderer
  // supplies a machine-scoped repo key only for active cards inside a repo group;
  // shells, archived cards, and orphaned remote tasks therefore stay fixed.
  const drag = active && t.kind !== "local" && orderKey ? ` data-order-key="${orderKey}"` : "";
  return `<div class="card task task-${agent}${open}" data-id="${t.id}"${drag}>
    <button class="card-x${icon.cls}" title="${icon.title}" aria-label="${icon.title}" ${disabled ? "disabled" : ""} onclick="event.stopPropagation();${icon.fn}">${icon.glyph}</button>
    ${head}${note}${resumeBtn}
  </div>`;
}

// Fetch ALL tasks into the cache (tasksById keeps every task so connect() works
// for any session, even one whose card is filtered out of the current machine),
// then re-render. The 4s poller calls this; rerender() (hosts.js) builds col2.
export async function loadTasks(options = {}) {
  const tasks = await readWorkbenchData("/api/tasks", options).catch(() => null);
  if (!tasks) return false;
  tasksById = Object.fromEntries(tasks.map(t => [t.id, t]));
  taskOrder = tasks.map(t => t.id);          // preserve the API's id-DESC order
  for (const [id, key] of creatingViews) {
    const task = tasksById[id];
    if (task?.status === "creating") { updatePending(key, task.preparation?.stage || I18N.t("task.creating")); continue; }
    creatingViews.delete(id);
    if (task?.status === "error") { failPending(key, task.error); continue; }
    if (task?.status === "running" && pendingIsActive(key)) connect(id);
    closePending(key);
  }
  // push each task's latest Claude session id into its live pane so the term-bar
  // chip lights up as soon as claude writes its id — no reconnect needed.
  for (const t of tasks) {
    setClaudeSession(t.id, t.claude_session || "");
    setTaskReferences(t.id, null, t.references || []);
  }
  // drop kept-alive terminals whose task is gone or whose session was killed
  // (status 'cleaned' == not connectable, mirrors taskCard's `active`). If the
  // open card was one of them, clear the now-dangling selection.
  const keep = new Set(tasks.filter(t => t.status !== "cleaned").map(t => t.id));
  if (prunePanes(keep).includes(state.selectedTaskId)) state.selectedTaskId = null;
  await loadPanels(options);   // empty panels need their own rows in the same list
  // keep whichever inline editor is open — a rename input, or a panel heading's
  if (editingTaskKey != null || editingPanelId != null) return true;
  rerender();
  return true;
}

// Inline rename: double-clicking a card's title swaps it for a text input.
// Enter or click-away commits to the owning node (local PATCH or remote relay);
// Esc cancels. Only the display title changes — session & branch stay immutable.
export function renameTask(event, id, hostId = null) {
  event.stopPropagation();                    // don't let the card's onclick connect()
  const span = event.currentTarget;
  const remote = hostId != null;
  const editKey = remote ? `n${hostId}:${id}` : `local:${id}`;
  if (!span || editingTaskKey === editKey) return; // already editing this one
  const task = remote
    ? state.fleet[hostId]?.tasks?.find(candidate => candidate.id === id)
    : tasksById[id];
  const current = task?.title ?? span.textContent;
  editingTaskKey = editKey;

  const input = document.createElement("input");
  input.className = "tname-edit";
  input.value = current;
  input.size = 1;                             // tiny intrinsic width — let flex size it, never force a wrap
  input.onclick = e => e.stopPropagation();   // clicks inside the field aren't card clicks
  input.ondblclick = e => e.stopPropagation();

  let done = false;                           // guards Enter-then-blur double commit
  const finish = async commit => {
    if (done) return; done = true;
    const next = input.value.trim();
    if (commit && next && next !== current) {
      // Blur/Enter starts an async save. Keep the list's edit lock held until it
      // settles so poll-driven renders cannot erase this visible state.
      input.disabled = true;
      input.classList.add("saving");
      input.setAttribute("aria-busy", "true");
      const saving = document.createElement("span");
      saving.className = "tname-save-state";
      saving.setAttribute("role", "status");
      saving.setAttribute("aria-live", "polite");
      saving.title = I18N.t("task.renameSaving");
      saving.innerHTML = `<span class="sync-icon" aria-hidden="true"></span><span>${I18N.t("task.renameSaving")}</span>`;
      input.after(saving);
      try {
        const url = remote ? `/api/nodes/${hostId}/tasks/${id}` : `/api/tasks/${id}`;
        const r = await api(url, {
          method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: next }),
        });
        // Polls keep refreshing the caches while renderList is locked. Resolve
        // the task again after the await instead of mutating the pre-request
        // object, which may have been replaced by a newer snapshot.
        const latest = remote
          ? state.fleet[hostId]?.tasks?.find(candidate => candidate.id === id)
          : tasksById[id];
        if (latest) latest.title = r.title;
        // a double-click opens the task in the dock first — keep its header fresh
        const selectedId = remote ? `n${hostId}:${id}` : id;
        if (state.selectedTaskId === selectedId) $("term-title").textContent = `#${id} ${r.title}`;
      } catch (e) { toast(e.message, "error"); }
    }
    editingTaskKey = null;
    rerender();                               // rebuild the card from the (maybe) updated cache
  };

  input.onkeydown = e => {
    if (e.key === "Enter") { e.preventDefault(); finish(true); }
    else if (e.key === "Escape") { e.preventDefault(); finish(false); }
  };
  input.onblur = () => finish(true);          // click away saves

  // Insert the field as a sibling of the (hidden) title span — i.e. a DIRECT flex
  // child of `.t` — so its flex sizing actually applies and it edits in place,
  // instead of rendering at its intrinsic width and wrapping onto a second line.
  span.style.display = "none";
  span.after(input);
  input.focus();
  input.select();
}

// All cached tasks in API order (id-DESC). renderList (hosts.js) reads this to
// group tasks under their repo / machine.
export function allTasks() { return taskOrder.map(id => tasksById[id]).filter(Boolean); }
export function taskById(id) { return tasksById[id] || null; }
export async function archive(id){
  const task = tasksById[id];
  const taskLabel = task ? `#${task.id} ${task.title}` : `#${id}`;
  return runTaskAction({
    confirm: () => confirmDialogWithCheckbox(t("task.stopConfirm",{task:taskLabel}),{
      title:t("task.stopTitle"),
      okText:t("common.stop"),
      danger:true,
      checkbox:task?.hasWorktree ? {label:t("task.stopRemoveWorktree"),checked:true} : null,
    }),
    message: decision => t(decision.checked ? "loading.cleaningTask" : "loading.stoppingTask"),
    execute: async decision => {
      await api(`/api/tasks/${id}/${decision.checked ? "cleanup" : "archive"}`,{method:"POST"});
      disposePty(id);
      if (id === state.selectedTaskId) state.selectedTaskId = null;
    },
    refresh: loadTasks,
    success: decision => t(decision.checked ? "toast.taskCleaned" : "toast.killed"),
  });
}
export async function removeWt(id){
  return runTaskAction({
    confirm: () => confirmDialog(t("task.removeWtConfirm"),{title:t("task.removeWorktree"),okText:t("common.delete"),danger:true}),
    message: t("loading.removingWorktree"),
    execute: async () => {
      await api(`/api/tasks/${id}/cleanup`,{method:"POST"});
      disposePty(id);
      if (id === state.selectedTaskId) state.selectedTaskId = null;
    },
    refresh: loadTasks,
    success: t("toast.worktreeRemoved"),
  });
}
// Resume: relaunch the dead tmux session (claude --continue, same worktree) so it
// reattaches the prior conversation. After it reloads, the card goes live again
// and a normal click connects.
const resumingTasks = new Set();
export async function resume(id){
  if (resumingTasks.has(id)) return;
  resumingTasks.add(id);
  showLoading(t("loading.default"));
  try {
    await api(`/api/tasks/${id}/resume`,{method:"POST"});
    toast(t("toast.resumed"),"success");
    await loadTasks();
    connect(id);
  } catch (e) {
    toast(t("toast.resumeFailed",{error:e.message}),"error",6000);
  } finally {
    resumingTasks.delete(id);
    hideLoading();
  }
}
export async function deleteTask(id){
  return runTaskAction({
    message: t("loading.deletingTask"),
    execute: async () => {
      await api(`/api/tasks/${id}`,{method:"DELETE"});
      disposePty(id);
      if (id === state.selectedTaskId) state.selectedTaskId = null;
    },
    refresh: loadTasks,
    success: t("toast.taskDeleted"),
  });
}
