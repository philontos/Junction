// Native regression, restricted to a private tmux socket and disposable shells.
// No user startup files, sessions, Agent processes, credentials or logs are used.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { pasteSubmit, pasteText } from "./tmux.ts";
import type { CommandRunner } from "../fleet/runner.ts";

const exec = promisify(execFile);
const tmux = ["/opt/homebrew/bin/tmux", "/usr/local/bin/tmux", "/usr/bin/tmux"].find(existsSync);
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate: () => Promise<boolean>) {
  for (let i = 0; i < 100; i++) { if (await predicate()) return; await pause(30); }
  assert.fail("isolated shell did not respond");
}

for (const shell of ["/bin/zsh", "/bin/bash"]) {
  test(`${shell}: composer submission after native scrolling executes exactly once`, {
    skip: !tmux || !existsSync(shell), timeout: 15000,
  }, async () => {
    // A short /tmp path also fits macOS's Unix socket path limit.
    const root = await mkdtemp("/tmp/junction-shell-input-");
    const session = "shell-input-test";
    const runner: CommandRunner = {
      kind: "local",
      async exec(_file, args, opts) {
        const result = await exec(tmux!, ["-S", `${root}/tmux.sock`, "-f", "/dev/null", ...args], {
          env: { HOME: root, ZDOTDIR: root, PATH: `${root}/bin:/usr/bin:/bin`,
            TERM: "xterm-256color", LANG: "en_US.UTF-8", SHELL: shell, PS1: "test> ", PROMPT: "test> " },
          timeout: opts?.timeoutMs ?? 3000,
        });
        return result.stdout;
      },
    };
    const call = (...args: string[]) => runner.exec("tmux", args);
    const runs = () => readFile(`${root}/runs`, "utf8").catch(() => "");
    try {
      await mkdir(`${root}/bin`);
      await writeFile(`${root}/bin/codex`, "#!/bin/sh\nprintf 'run\\n' >> \"$HOME/runs\"\nprintf 'SHELL_COMMAND_EXECUTED\\n'\n", { mode: 0o700 });
      await call("new-session", "-d", "-s", session, "-c", root, "-x", "80", "-y", "10",
        shell, ...(shell.endsWith("zsh") ? ["-f"] : ["--noprofile", "--norc"]));
      await until(async () => (await call("capture-pane", "-p", "-t", session)).includes("test>"));
      await call("set-buffer", "-b", "unrelated-buffer", "keep this clipboard");
      await pasteSubmit(runner, session, "codex");
      await until(async () => await runs() === "run\n");

      // This is the failing case: paste-buffer succeeds in copy-mode but tmux
      // consumes send-keys Enter. A receipt alone cannot verify execution.
      await call("copy-mode", "-t", session);
      assert.equal((await call("display-message", "-p", "-t", session, "#{pane_in_mode}")).trim(), "1");
      await pasteSubmit(runner, session, "codex");
      await until(async () => await runs() === "run\nrun\n");
      assert.equal((await call("display-message", "-p", "-t", session, "#{pane_in_mode}")).trim(), "0");
      assert.match(await call("capture-pane", "-p", "-t", session, "-S", "-"), /SHELL_COMMAND_EXECUTED/);

      // Completion/image paste must also reach the live prompt without executing
      // it; submitting an already-pasted draft later sends only one Enter.
      await call("copy-mode", "-t", session);
      await pasteText(runner, session, "codex");
      assert.equal((await call("display-message", "-p", "-t", session, "#{pane_in_mode}")).trim(), "0");
      await pause(100);
      assert.equal(await runs(), "run\nrun\n");
      await call("copy-mode", "-t", session);
      await pasteSubmit(runner, session, "");
      await until(async () => await runs() === "run\nrun\nrun\n");
      assert.equal(await call("show-buffer", "-b", "unrelated-buffer"), "keep this clipboard");
      assert.doesNotMatch(await call("list-buffers"), /tdsp-paste-/);
    } finally {
      // Only the explicitly owned session on this test's private socket.
      await call("kill-session", "-t", "=" + session).catch(() => {});
      await rm(root, { recursive: true, force: true });
    }
  });
}
