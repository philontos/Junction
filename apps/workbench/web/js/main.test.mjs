import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

// main.js ends by publishing its handlers on window, because inline onclick
// attributes need globals and ES module scope is not one. That block is the one
// place a name has to exist as a local binding, and a name listed without its
// import does not fail anything visible: the ReferenceError aborts module
// evaluation, so the boot overlay never clears and the whole app just hangs.
// This catches that case without needing a browser.
const source = fs.readFileSync(new URL("./main.js", import.meta.url), "utf8");

function exposedEntries(src) {
  const marker = "Object.assign(window, {";
  const start = src.indexOf(marker);
  assert.notEqual(start, -1, "main.js should publish its handlers in one Object.assign(window, …) block");
  const rest = src.slice(start + marker.length);
  const end = rest.indexOf("\n});");
  assert.notEqual(end, -1, "the Object.assign(window, …) block should close on its own line");
  return rest.slice(0, end)
    .replace(/\/\/[^\n]*/g, "")                    // line comments sit between entries
    .split(",")
    .map(entry => entry.trim())
    .filter(entry => entry)
    // `setReadMode: setMode` renames a local binding: the value side has to exist,
    // the key is the free label the window exposes it under.
    .map(entry => {
      const [key, value] = entry.split(":").map(part => part?.trim());
      return value ? { key, value } : { key, value: key };
    })
    .filter(entry => /^[A-Za-z_$][\w$]*$/.test(entry.value));
}

function exposedNames(src) { return exposedEntries(src).map(entry => entry.value); }

function bindings(src) {
  const known = new Set();
  for (const match of src.matchAll(/import\s*\{([^}]*)\}\s*from/g)) {
    for (const spec of match[1].split(",")) {
      const local = spec.trim().split(/\s+as\s+/).pop();
      if (/^[A-Za-z_$][\w$]*$/.test(local)) known.add(local);
    }
  }
  for (const match of src.matchAll(/\b(?:function|const|let|var|class)\s+([A-Za-z_$][\w$]*)/g)) known.add(match[1]);
  return known;
}

test('every handler main.js exposes on window is imported or declared', () => {
  const names = exposedNames(source);
  assert.ok(names.length > 30, "the window block should still carry the app's handlers");
  const known = bindings(source);
  const missing = names.filter(name => !known.has(name));
  assert.deepEqual(missing, [], `exposed on window but never imported or declared: ${missing.join(", ")}`);
});

// The other direction of the same contract: an inline `onclick="fn()"` in the
// markup runs in global scope, so a handler the window block forgot is not a
// build error — it is a silent no-op or a ReferenceError the moment it is used.
// That is exactly how the "同时创建一个 agent" checkbox stopped hiding its fields.
const markup = fs.readFileSync(new URL("./../index.html", import.meta.url), "utf8");

test('every inline handler in index.html is published on window', () => {
  const used = new Set([...markup.matchAll(/\son[a-z]+="\s*([A-Za-z_$][\w$]*)\s*\(/g)].map(match => match[1]));
  assert.ok(used.size > 15, "index.html should still wire its controls inline");
  const exposed = new Set(exposedEntries(source).map(entry => entry.key));
  const missing = [...used].filter(name => !exposed.has(name));
  assert.deepEqual(missing, [], `inline handler not exposed on window: ${missing.join(", ")}`);
});
