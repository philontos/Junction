// App entry point (loaded as <script type="module"> after the i18n + vendored
// xterm globals are in place). Responsibilities:
//   1. bridge module functions onto window so the inline onclick="…" handlers
//      in index.html's markup and the card templates keep working unchanged;
//   2. wire language-switch re-rendering;
//   3. run the boot sequence (init terminal + selects, first data load);
//   4. register global listeners (modal backdrop / Esc) and pollers.
import { closeJunction, junctionIsOpen, openPinnedContext } from "./features/junction.js";
import { showTaskHandoff } from "./features/handoff-report.js";
import { initWorkspaceNavigation } from "./features/workspace-navigation.js";
import { initCompactHeader } from "./features/compact-header.js";
import { contextReference } from "../cloud/context-link.js";
import { initCloudWorkspace, repaintCloudWorkspace, restoreCloudWorkspace } from "./features/cloud-workspace.js";
import { $ } from "./core/dom.js";
import { initCollaboration } from './features/collaboration.js';
import { toast } from "./core/feedback.js";
import { Selects, csMount } from "./core/select.js";
import { initTerm, showTermEmpty, applyTermTheme, setViewHooks, setCodeViewOpener, setReferenceOpener } from "./features/terminal.js";
import { initMobile, isOn as isMobile, autoFollowing, enterTerminal, enterList, mobileBack, setMode, reflectKeysWaiting } from "./features/mobile.js";
import { initReading, reflectWaiting } from "./features/reading.js";
import { initTaskView, activateTaskView, deactivateTaskView, resumeTaskView, suspendTaskView } from "./features/task-view.js";
import { state } from "./core/state.js";
import { loadRepos, openRepoModal, closeRepoModal, addRepo, delRepo, openRepoDetails, openRepoDetailsKey, closeRepoDetails, repaintRepoDetails } from "./features/repos.js";
import { rerender, loadHosts, selectHost, openHostModal, closeHostModal, addHost, delHost, toggleRepo, toggleArchived, toggleHostMenu, initHostMenuDismiss, loadFleet, bootstrapHost, connectNode, stopNodeTask, removeNodeWt, resumeNodeTask, deleteNodeTask, delNodeRepo, updateHost, updateSelf, openDiscoveryModal, closeDiscoveryModal, openManualHostModal, discoverNodes, connectDiscoveredAt } from "./features/hosts.js";
import { loadTasks, addTask, archive, removeWt, deleteTask, resume, connect, openTaskModal, closeTaskModal, cancelTaskModal, addLocalTask, renameTask, focusPending, openNodeTaskModal, selectAgent, selectTaskWorkspace, addNodeShell, allTasks, addTaskReference, repaintTaskReferences, paintSelection, togglePanelSwitch, initPanelSwitch, renamePanel, deletePanelConfirm, openPanel, toggleAgentFields } from "./features/tasks.js";
import { initCodeView, openRepoCode, openTaskCode, closeCodeView, repaintCodeView, isCodeViewOpen } from "./features/codeview.js";
import {
  initRuntimeReferences,
  openRuntimeReference,
  closeRuntimeReference,
  repaintRuntimeReference,
  runtimeReferenceIsOpen,
} from "./features/runtime-references.js";
import { initReorder } from "./features/reorder.js";
import { refreshProviders, repaintProviders, onProviderChange, toggleProviderPanel, onPanelInput, testProvider, addProvider, delProvider } from "./features/providers.js";
import { canReadTarget } from "./core/reading-target.js";
import {
  closeOnboardingModal,
  copyOnboardingPhoneUrl,
  initOnboarding,
  onboardingNetworkAction,
  openDiscoveryFromOnboarding,
  openOnboardingModal,
  refreshOnboarding,
  repaintOnboarding,
  setOnboardingKeepAwake,
} from "./features/onboarding.js";

// ---- inline-onclick bridge ----
// Every function referenced by an onclick="…" attribute (static markup in
// index.html + the strings built in repoGroupHead/taskCard/renderList) must be
// global, since ES module scope is not. This is the single, auditable place
// that exposes them. (I18N is already global, set by i18n.js.)
Object.assign(window, {
  showTaskHandoff,
  // tasks
  addTask, addTaskReference, openTaskModal, cancelTaskModal, connect, archive, removeWt, deleteTask, resume,
  addLocalTask, renameTask, focusPending, openNodeTaskModal, selectAgent, selectTaskWorkspace, toggleAgentFields,
  togglePanelSwitch, renamePanel, deletePanelConfirm, openPanel,
  // repos
  delRepo, delNodeRepo, openRepoModal, closeRepoModal, addRepo, openRepoCode,
  openRepoDetails, openRepoDetailsKey, closeRepoDetails,
  // read-only code explorer
  openTaskCode,
  // hosts
  selectHost, openHostModal, closeHostModal, addHost, delHost,
  openDiscoveryModal, closeDiscoveryModal, openManualHostModal, discoverNodes, connectDiscoveredAt,
  toggleRepo, toggleArchived, toggleHostMenu, bootstrapHost, connectNode, stopNodeTask,
  removeNodeWt, resumeNodeTask, deleteNodeTask, addNodeShell, updateHost,
  // first-run / remote-access onboarding
  openOnboardingModal, closeOnboardingModal, refreshOnboarding, onboardingNetworkAction,
  setOnboardingKeepAwake, copyOnboardingPhoneUrl, openDiscoveryFromOnboarding,
  // local controller
  updateSelf,
  // providers (alternate model backends — picker + inline add/remove panel)
  toggleProviderPanel, onPanelInput, testProvider, addProvider, delProvider,
  // mobile (term-bar back button → list view; 阅读/实时 toggle + 需要确认 banner)
  mobileBack, setReadMode: setMode,
});

// keep the reading view's "needs you" banner AND the quick-key row's auto-expand in
// sync with the task poll (a task blocked on a permission prompt); reading.js and
// mobile.js stay decoupled from the task cache this way.
function syncReadWaiting() {
  const tasks = allTasks();
  reflectWaiting(state.selectedTaskId, tasks, state.fleet);
  reflectKeysWaiting(tasks);
}

// global safety net: surface uncaught API errors as toasts
window.addEventListener("unhandledrejection", (e) => {
  toast(String(e.reason?.message || e.reason || t("toast.opFailed")), "error");
});

// ---- i18n wiring ----
function renderSwitcher() { $("lang-toggle").textContent = I18N.lang === "zh" ? "EN" : "中"; }
// Theme control uses the shared vector family; label describes the destination.
function renderThemeToggle() {
  const toLight = Theme.theme === "dark";
  $("theme-toggle").innerHTML = toLight ? '<span class="j-icon" data-icon="sun" aria-hidden="true"></span>' : '<span class="j-icon" data-icon="moon" aria-hidden="true"></span>';
  $("theme-toggle").title = t(toLight ? "theme.toLight" : "theme.toDark");
  $("theme-toggle").setAttribute("aria-label", $("theme-toggle").title);
}
// re-render everything not covered by data-i18n attributes when the language flips
I18N.onChange = () => {
  renderSwitcher();
  renderThemeToggle();   // its title is localized
  const sel = Selects["t-base"];
  if (sel) { sel.ph = t("task.branchPh"); sel.repaint && sel.repaint(); }
  const pv = Selects["t-provider"];
  if (pv) { pv.ph = t("provider.default"); }
  repaintProviders();   // re-localize the "Anthropic 默认" option + manage list
  repaintTaskReferences();
  repaintRuntimeReference();
  repaintCodeView();
  repaintRepoDetails();
  repaintOnboarding();
  repaintCloudWorkspace();
  loadRepos();
  loadHosts();
  loadTasks();
};
// theme switch: relabel the button + re-skin the (canvas-painted) terminal,
// which can't pick up the CSS-token swap on its own.
Theme.onChange = () => { renderThemeToggle(); applyTermTheme(); };

I18N.init();         // resolve locale from localStorage / browser before first t()
I18N.applyStatic();  // fill all data-i18n / data-i18n-ph markup
renderSwitcher();
renderThemeToggle();
initCloudWorkspace({ selectHost, allTasks, connect, connectNode });
initCompactHeader();

setCodeViewOpener(openTaskCode);
setReferenceOpener(openRuntimeReference);
initRuntimeReferences({ refreshLocal: loadTasks, refreshFleet: loadFleet });
try { initTerm(); } catch (e) { console.error("terminal init failed:", e); }
// mobile master-detail: a pane/placeholder taking the dock flips to the terminal
// view (unless it's a machine-switch auto-follow); the dock emptying flips back to
// the list. Both no-op on desktop, where isMobile() is false. Wire the hooks
// before initMobile()/showTermEmpty() so the very first render already honors them.
setViewHooks(
  (id) => {
    const readable = canReadTarget(id, allTasks(), state.fleet);
    activateTaskView(id, readable);
    if (!isMobile() || autoFollowing()) return;
    // Agent tasks are readable on their owning node. Remote panes additionally
    // require transcript-v1, so an older node opens safely in Live until updated.
    enterTerminal(id, readable);
    syncReadWaiting();   // a task already blocked on a prompt pops the key row now, not at the next poll
  },
  () => { deactivateTaskView(); if (isMobile()) enterList(); },
);
// closeSheet: the pure DOM closer — the back gesture's popstate already popped the
// sheet's entry, so the cancel variant (which pops it again) would double-pop.
initMobile({ closeSheet: closeTaskModal });
initReading();
initTaskView();
initCollaboration({onDirectory:rerender,onSelection:paintSelection});
showTermEmpty();
initHostMenuDismiss();   // close the machine ⚙ menu on any outside click
initPanelSwitch();       // close the dock's panel switcher on any outside click
initReorder();           // long-press drag-to-reorder of repo task cards (session-only)
initCodeView();          // read-only repository tree + task diff modal
$("t-base").dataset.ph = t("task.branchPh");   // localized placeholder for the branch select
csMount("t-base");
csMount("h-kind").setOptions([{ value: "ssh", label: "ssh" }, { value: "mosh", label: "mosh" }]);
$("t-provider").dataset.ph = t("provider.default");   // model-backend picker
csMount("t-provider", onProviderChange);
// reveal the UI once the first data render lands — a smooth fade, not an abrupt pop-in
const firstFleet=loadFleet();
const initialRequest = { signal: AbortSignal.timeout(15000) };
Promise.all([loadRepos(initialRequest), loadHosts(initialRequest), loadTasks(initialRequest)]).then(async loaded => {
  if (loaded.some(ok => !ok)) { navigation.ready(t("workspace.failed")); return; }
  navigation.ready();
  syncReadWaiting();
  const reference = contextReference(new URLSearchParams(location.search));
  if (reference) {
    const opening = openPinnedContext(reference);
    window.PageLoad.ready();
    if (await opening) {
      const url = new URL(location.href); url.searchParams.delete('context'); url.searchParams.delete('revision');
      history.replaceState(null, '', url.pathname + url.search);
    }
  } else restoreCloudWorkspace(firstFleet).catch(e => console.warn("workspace restore failed", e));
  window.PageLoad.ready();
  // Warm summaries after the first workbench render; never block navigation.
  void navigation.warm();
}).catch(() => navigation.ready(t("workspace.failed")));
refreshProviders().catch(() => {});
const navigation = initWorkspaceNavigation({ allTasks, loadTasks, loadRepos, connect, loadFleet, connectNode,
  onView: view => view === "workbench" ? resumeTaskView() : suspendTaskView(),
});
// The shell and cached Context are usable immediately; task preparation stays
// inside the workbench surface and cannot delay navigation to the library.
window.PageLoad.ready();
initOnboarding();             // independent: slow VPN/DNS checks never block the local dashboard
setInterval(async () => { await loadTasks(); syncReadWaiting(); }, 4000);
setInterval(loadHosts, 5000);   // refresh machine liveness dots
setInterval(loadFleet, 15000);  // refresh each node's live task count (slower — it ssh's out)
// Close ordinary modals on backdrop click. The dispatch form is intentionally
// excluded: an accidental click in the wide desktop scrim must not discard it;
// its Cancel button / Esc key are the explicit cancellation paths.
$("repo-modal").addEventListener("click", e => { if (e.target.id === "repo-modal") closeRepoModal(); });
$("repo-info-modal").addEventListener("click", e => { if (e.target.id === "repo-info-modal") closeRepoDetails(); });
$("host-modal").addEventListener("click", e => { if (e.target.id === "host-modal") closeHostModal(); });
$("onboarding-modal").addEventListener("click", e => { if (e.target.id === "onboarding-modal") closeOnboardingModal(); });
$("discovery-modal").addEventListener("click", e => { if (e.target.id === "discovery-modal") closeDiscoveryModal(); });
document.addEventListener("keydown", e => {
  if (e.key !== "Escape" || e.defaultPrevented || document.querySelector("dialog[open]")) return;
  if (junctionIsOpen()) { closeJunction(); return; }
  if (document.querySelector(".cs.open")) { Object.values(Selects).forEach(s => s.close()); return; }
  if (isCodeViewOpen()) { closeCodeView(); return; }
  if (runtimeReferenceIsOpen()) { closeRuntimeReference(); return; }
  closeRepoDetails(); closeRepoModal(); cancelTaskModal(); closeHostModal(); closeOnboardingModal(); closeDiscoveryModal();
});
// poll repos so cloning -> ready (and clone errors) show up without manual refresh
setInterval(() => { if (state.repos.some(r => r.status === "cloning")) loadRepos(); }, 2000);
