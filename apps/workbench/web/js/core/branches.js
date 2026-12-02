// The owner bounds Git at 30s; allow transport overhead, including older nodes.
export const BRANCH_REQUEST_TIMEOUT_MS = 45_000;

export async function loadBranchesWithDeadline(load, callerSignal) {
  const deadline = AbortSignal.timeout(BRANCH_REQUEST_TIMEOUT_MS);
  const signal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline;
  signal.throwIfAborted();
  const branches = await load(signal);
  signal.throwIfAborted();
  if (!Array.isArray(branches) || branches.some(branch => typeof branch !== "string" || !branch)) {
    throw new Error(I18N.t("task.branchesInvalid"));
  }
  if (!branches.length) throw Object.assign(new Error(I18N.t("task.branchesEmpty")), { code: "emptyBranches" });
  return branches;
}

export function branchErrorMessage(error) {
  if (error?.code === "emptyBranches") return I18N.t("task.branchesEmpty");
  const message = String(error?.message || error || "");
  if (error?.name === "TimeoutError" || error?.body?.code === "repoTimeout" ||
      /timed? out|timeout|could not resolve|failed to connect|connection (?:refused|reset)|network is unreachable|no route to host/i.test(message)) {
    return I18N.t("task.branchesNetworkError");
  }
  if (/permission denied \(publickey\)|authentication failed|could not read (?:username|password)/i.test(message)) {
    return I18N.t("task.branchesAuthError");
  }
  return I18N.t("task.branchesFailed");
}

export function renderBranchError(root, error, retry) {
  if (!root) return;
  root.replaceChildren();
  root.hidden = !error;
  if (!error) return;
  const message = document.createElement("p");
  message.setAttribute("role", "alert");
  message.textContent = branchErrorMessage(error);
  const button = document.createElement("button");
  button.type = "button";
  button.className = "tm-ref-add";
  button.textContent = I18N.t("task.retryBranches");
  button.onclick = retry;
  const details = document.createElement("details");
  const summary = document.createElement("summary");
  summary.textContent = I18N.t("task.branchErrorDetails");
  const output = document.createElement("pre");
  // Tool output is text, never an option label or HTML. Hide URL credentials.
  output.textContent = String(error.message || error)
    .replace(/(https?:\/\/)[^\s/@]+@/gi, "$1[redacted]@").slice(0, 4000);
  details.append(summary, output);
  root.append(message, button, details);
}

// Local and remote task forms share the same failure/retry and stale-response rules.
export function createBranchLoader({ load, onChange }) {
  let target = null, controller = null;
  let state = { status: "idle", branches: [], selected: null, error: null };
  function update(next) { state = next; onChange(state); }
  async function select(next) {
    controller?.abort();
    controller = null;
    target = next;
    if (!target) {
      update({ status: "idle", branches: [], selected: null, error: null });
      return;
    }
    const request = controller = new AbortController();
    update({ status: "loading", branches: [], selected: null, error: null });
    try {
      const branches = await loadBranchesWithDeadline(signal => load(next, signal), request.signal);
      if (controller !== request || request.signal.aborted) return;
      update({ status: "ready", branches,
        selected: branches.includes(next.preferred) ? next.preferred
          : branches.includes(next.defaultBranch) ? next.defaultBranch : branches[0], error: null });
    } catch (error) {
      if (controller !== request || request.signal.aborted) return;
      update({ status: "error", branches: [], selected: null, error });
    }
  }
  return {
    select, retry: () => select(target), dispose: () => select(null),
    get ready() { return state.status === "ready"; },
  };
}
