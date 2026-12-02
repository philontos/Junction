import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createBranchLoader, loadBranchesWithDeadline, branchErrorMessage, renderBranchError,
  BRANCH_REQUEST_TIMEOUT_MS } from "./branches.js";
import { createReferencePicker } from "./reference-picker.js";

const timeoutMessage = "Command failed: git ls-remote --symref origin HEAD refs/heads/* ssh: connect to host github.com port 22: Operation timed out fatal: Could not read from remote repository. Please make sure you have the correct access rights and the repository exists.";

test.beforeEach(t => {
  const previous = globalThis.I18N;
  globalThis.I18N = { t: key => key };
  t.after(() => { globalThis.I18N = previous; });
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test("a failed branch lookup clears the selection and retry verifies the remote default", async () => {
  let state, failure = true;
  const targets = [];
  const loader = createBranchLoader({
    load: async target => {
      targets.push(target);
      if (failure) throw new Error(timeoutMessage);
      return ["develop", "main"];
    },
    onChange: next => { state = next; },
  });
  const target = { url: "/api/nodes/2/repos/4/branches", defaultBranch: "main" };
  await loader.select(target);
  assert.equal(loader.ready, false);
  assert.equal(state.status, "error");
  assert.equal(state.selected, null);
  assert.deepEqual(state.branches, []);
  assert.equal(branchErrorMessage(state.error), "task.branchesNetworkError");
  failure = false;
  const retry = loader.retry();
  assert.equal(state.status, "loading");
  assert.equal(loader.ready, false);
  await retry;
  assert.equal(loader.ready, true);
  assert.equal(state.selected, "main");
  assert.deepEqual(targets, [target, target]);
});

test("switching repositories and closing the form ignore even late successful responses", async () => {
  const first = deferred(), second = deferred(), third = deferred();
  const signals = [];
  let state;
  const loader = createBranchLoader({
    load: (target, signal) => { signals.push(signal); return target.request.promise; },
    onChange: next => { state = next; },
  });
  const stale = loader.select({ request: first, defaultBranch: "old" });
  const current = loader.select({ request: second, defaultBranch: "new" });
  assert.equal(signals[0].aborted, true);
  second.resolve(["new"]);
  await current;
  first.resolve(["old"]);
  await stale;
  assert.equal(state.selected, "new");
  const closing = loader.select({ request: third });
  await loader.dispose();
  third.resolve(["closed"]);
  await closing;
  assert.equal(state.status, "idle");
  assert.equal(state.selected, null);
  assert.equal(loader.ready, false);
});

test("empty or malformed branch results never become an invented main branch", async () => {
  for (const result of [[], {}, [null], [""]]) {
    let state;
    const loader = createBranchLoader({ load: async () => result, onChange: next => { state = next; } });
    await loader.select({ defaultBranch: "main" });
    assert.equal(state.status, "error");
    assert.equal(loader.ready, false);
    assert.equal(state.selected, null);
  }
});

test("runtime Ref preferences select only advertised branches before falling back to the real default", async () => {
  let state;
  const loader = createBranchLoader({ load: async () => ["develop", "main", "release"], onChange: next => { state = next; } });
  await loader.select({ defaultBranch: "main", preferred: "release" });
  assert.equal(state.selected, "release");
  await loader.select({ defaultBranch: "main", preferred: "deleted" });
  assert.equal(state.selected, "main");
});

test("a stalled device request times out and is presented as a network failure", async t => {
  t.mock.method(AbortSignal, "timeout", ms => {
    assert.equal(ms, BRANCH_REQUEST_TIMEOUT_MS);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), 10);
    t.after(() => clearTimeout(timer));
    return controller.signal;
  });
  let state;
  const loader = createBranchLoader({
    load: (_target, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
    onChange: next => { state = next; },
  });
  await loader.select({ defaultBranch: "main" });
  assert.equal(state.status, "error");
  assert.equal(branchErrorMessage(state.error), "task.branchesNetworkError");
});

test("cancellation does not start a new request and authentication is not called a network timeout", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(loadBranchesWithDeadline(() => { assert.fail("must not load"); }, controller.signal), { name: "AbortError" });
  assert.equal(branchErrorMessage(new Error("git@github.com: Permission denied (publickey).")), "task.branchesAuthError");
  assert.equal(branchErrorMessage(new Error("Host key verification failed.")), "task.branchesFailed");
  assert.equal(branchErrorMessage({ body: { code: "repoTimeout" }, message: "连接超过 30 秒" }), "task.branchesNetworkError");
});

class Element {
  constructor(tag = "div") {
    this.tag = tag; this.children = []; this.events = {}; this.attributes = {};
    this.classList = { toggle() {} };
  }
  set innerHTML(_value) { throw new Error("branch errors must never be parsed as HTML"); }
  setAttribute(key, value) { this.attributes[key] = value; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  addEventListener(event, handler) { this.events[event] = handler; }
}
function mockDocument(t) {
  const previous = globalThis.document;
  globalThis.document = { createElement: tag => new Element(tag) };
  t.after(() => { globalThis.document = previous; });
}
function descendants(root) { return [root, ...root.children.flatMap(descendants)]; }

test("error details render as text, redact URL credentials, and expose a working retry", async t => {
  mockDocument(t);
  const root = new Element();
  const error = new Error("<img src=x onerror=alert(1)> https://user:private-token@example.com/repo");
  let retried = false;
  renderBranchError(root, error, () => { retried = true; });
  const all = descendants(root);
  assert.equal(root.hidden, false);
  assert.match(all.find(el => el.tag === "pre").textContent, /^<img/);
  assert.doesNotMatch(all.find(el => el.tag === "pre").textContent, /private-token/);
  all.find(el => el.tag === "button").onclick();
  assert.equal(retried, true);
  renderBranchError(root, null);
  assert.equal(root.hidden, true);
  assert.equal(root.children.length, 0);
});

test("task and Context references remain unselectable after failure and recover in place", async t => {
  mockDocument(t);
  const sections = Object.fromEntries([".tm-ref-list", ".tm-ref-add", ".hint"].map(key => [key, new Element()]));
  const root = new Element();
  root.querySelector = selector => sections[selector];
  let failing = true;
  const picker = createReferencePicker({
    root: () => root,
    catalog: () => [{ id: 9, name: "api", default_branch: "main" }],
    loadBranches: async () => { if (failing) throw new Error(timeoutMessage); return ["release", "main"]; },
  });
  picker.add();
  assert.equal(picker.payload(), null);
  await nextTurn();
  assert.equal(picker.payload(), null, "a default branch is not a successful lookup");
  const row = sections[".tm-ref-list"].children[0];
  const alias = row.children.find(el => el.tag === "input");
  alias.value = "kept-alias";
  alias.events.input();
  const feedback = row.children.find(el => el.className === "branch-error");
  const retry = feedback.children.find(el => el.tag === "button");
  failing = false;
  await retry.onclick();
  assert.deepEqual(picker.payload(), [{ repo_id: 9, ref: "main", alias: "kept-alias" }]);
  picker.reset();
  assert.deepEqual(picker.payload(), []);
});

test("branch labels stay literal in the selected value and cannot inject dropdown markup", async t => {
  const elements = Object.fromEntries([".cs-trigger", ".cs-label", ".cs-menu"].map(key => [key, new Element()]));
  const root = { dataset: {}, classList: { add() {}, remove() {}, contains() { return false; } },
    querySelector: selector => elements[selector] };
  let menuHtml = "";
  Object.defineProperty(elements[".cs-menu"], "innerHTML", { get: () => menuHtml, set: value => { menuHtml = value; } });
  const previousDocument = globalThis.document, previousT = globalThis.t;
  globalThis.document = { getElementById: () => root, addEventListener() {} };
  globalThis.t = key => key;
  t.after(() => { globalThis.document = previousDocument; globalThis.t = previousT; });
  const { csMount, Selects } = await import("./select.js");
  const picker = csMount("branch-test");
  t.after(() => { delete Selects["branch-test"]; });
  const branch = "feature/<img>&\"'";
  picker.setOptions([{ value: branch, label: branch }], branch);
  assert.equal(picker.value, branch);
  assert.equal(elements[".cs-label"].textContent, branch);
  assert.doesNotMatch(menuHtml, /<img>/);
  assert.match(menuHtml, /&lt;img&gt;&amp;&quot;&#39;/);
});
