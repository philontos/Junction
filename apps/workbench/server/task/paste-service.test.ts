import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initSchema } from "../core/schema.ts";
import type { Runner } from "../fleet/runner.ts";
import { pasteImageIntoOwnedTask, uploadImageIntoOwnedTask } from "./paste-service.ts";

test("image paste refuses a remote filesystem runner", async () => {
  const db = new Database(":memory:");
  initSchema(db, { didMigrate: false, legacyDir: "/legacy", dataDir: "/data" });
  const remote = { kind: "ssh" } as Runner;
  const result = await pasteImageIntoOwnedTask(db, remote, "node", 7, "image/png", Buffer.from("png"));
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.message || "", /node that owns/);
});

test("draft uploads store images on the owner and return adapter text without terminal input", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "junction-image-draft-test-"));
  const db = new Database(":memory:");
  try {
    initSchema(db, { didMigrate: false, legacyDir: directory, dataDir: directory });
    db.prepare("INSERT INTO hosts (id,name,target,kind,status) VALUES (1,'fixture','','local','online')").run();
    db.prepare("INSERT INTO tasks (id,kind,host_id,repo_id,base_branch,work_branch,title,worktree_path,session,agent) VALUES (7,'directory',1,0,'','','fixture',?,'owned-fixture','codex')").run(directory);
    const commands: string[] = [], stored: string[] = [];
    const runner = { kind: "local", async putFile(source: string, dest: string) {
      assert.equal(fs.readFileSync(source, "utf8"), "fixture image"); stored.push(dest);
    }, async exec(file: string) { commands.push(file); return ""; } } as unknown as Runner;
    const a = await uploadImageIntoOwnedTask(db, runner, "fixture", 7, "image/png", Buffer.from("fixture image"));
    const b = await uploadImageIntoOwnedTask(db, runner, "fixture", 7, "image/png", Buffer.from("fixture image"));
    assert.ok(a.ok && b.ok);
    if (a.ok) assert.equal(a.text, `Use this image as visual context: ${stored[0]}`);
    assert.notEqual(stored[0], stored[1]); assert.ok(stored.every(dest => dest.startsWith(directory)));
    assert.deepEqual(commands, ["sh", "sh"], "only git exclusion runs, never tmux paste/send-keys");
  } finally { db.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});
