import test from "node:test";
import assert from "node:assert/strict";
import { createImageDrafts, clipboardImages } from "./image-drafts.js";
const file = { size: 10, type: "image/png" };
const flush = () => new Promise(resolve => setImmediate(resolve));

test("previews are immediate, uploads stay with their task, and submission text preserves image order", async () => {
  const pending = [], revoked = [];
  const drafts = createImageDrafts({ createURL: () => "blob:fixture", revokeURL: url => revoked.push(url),
    upload: (id, file, signal) => new Promise(resolve => pending.push({ id, signal, resolve })) });
  drafts.add(11, [file, file]); drafts.add(12, [file]);
  assert.equal(drafts.items(11).length, 2); assert.equal(drafts.ready(11), false);
  pending[1].resolve("second"); pending[0].resolve("first"); pending[2].resolve("other task"); await flush();
  assert.equal(drafts.text(11), "first\nsecond"); assert.equal(drafts.text(12), "other task");
  assert.equal(drafts.ready(11), true); drafts.clear(11);
  assert.equal(revoked.length, 2); assert.equal(drafts.items(12).length, 1);
});

test("removing or closing a task cancels uploads and ignores late results", async () => {
  let finish, signal; const revoked = [];
  const drafts = createImageDrafts({ createURL: () => "preview", revokeURL: url => revoked.push(url),
    upload: (_id, _file, s) => { signal = s; return new Promise(resolve => { finish = resolve; }); } });
  drafts.add(11, [file]); drafts.remove(11, drafts.items(11)[0]);
  assert.equal(signal.aborted, true); finish("late result"); await flush();
  assert.equal(drafts.text(11), ""); assert.deepEqual(revoked, ["preview"]);
});

test("failed uploads can be retried without adding duplicate attachments", async () => {
  let calls = 0;
  const drafts = createImageDrafts({ createURL: () => "preview", upload: async () => {
    if (++calls === 1) throw Error("offline"); return "stored image";
  } });
  drafts.add(11, [file]); await flush();
  assert.equal(drafts.items(11)[0].state, "failed"); assert.equal(drafts.ready(11), false);
  drafts.retry(11, drafts.items(11)[0]); await flush();
  assert.equal(drafts.ready(11), true); assert.equal(drafts.items(11).length, 1);
});

test("clipboard files are read synchronously and oversized batches never upload", () => {
  let prevented = false, stopped = false, calls = 0;
  const files = clipboardImages({ clipboardData: { items: [{ kind: "file", type: "image/png", getAsFile: () => file }] },
    preventDefault() { prevented = true; }, stopPropagation() { stopped = true; } });
  assert.deepEqual(files, [file]); assert.ok(prevented && stopped);
  const drafts = createImageDrafts({ upload: async () => { calls++; }, createURL: () => "preview" });
  assert.equal(drafts.add(11, [{ ...file, size: 26 * 1024 * 1024 }]), false); assert.equal(calls, 0);
});
