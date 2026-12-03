// The websocket side: route /pty upgrades and relay a browser terminal to a
// task's tmux session over a locally-spawned pty (attaching locally, or via
// ssh/mosh for a remote task). Framed clients additionally negotiate receipts,
// parsing credits, and incremental transcripts over the same connection.
import type { Server } from "node:http";
import { WebSocketServer } from "ws";
import pty from "node-pty";
import { spawnPty } from "../session/pty.js";
import { attachCommand } from "../session/attach.js";
import { db, Task, Host } from "../core/db.js";
import { transportRunnerFor, localRunner, type CommandRunner } from "../fleet/runner.js";
import { cancelCopyMode, ensureSessionOptions, pasteSubmit, pasteText } from "../session/tmux.js";
import { tr, langFromQuery } from "../core/i18n.js";
import { getHost, SSH_BIN, MOSH_BIN, TMUX_BIN, SESSION_RE } from "./context.js";
import { listOwnedTasks, getOwnedTask } from "../core/ownership.js";
import { permitsNodeRequest } from "./nodeguard.js";
import { TERMINAL_PROTOCOL, inputCommand } from "../../../../packages/node-transport/terminal.js";
import { TerminalCommands } from "../session/terminal-commands.js";
import { TerminalOutput } from "../session/terminal-output.js";
import { TranscriptStream } from "../session/transcript-stream.js";
import { readTranscript } from "../session/transcript.js";
import { TerminalHistory, captureTerminalHistory } from "../session/terminal-history.js";
import { AGENT_PROTOCOL } from "../session/agent-session.js";
import { ownedAgentSession } from "../session/agent-runtime.js";
import { attachAgentSocket } from "./agent-ws.js";

const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
const commands = new TerminalCommands();

wss.on("connection", async (ws, req) => {
  const url = new URL(req.url || "", "http://localhost");
  const session = url.searchParams.get("session");
  const lang = langFromQuery(url.searchParams.get("lang"));
  const framed = url.searchParams.get("protocol") === TERMINAL_PROTOCOL;
  const send = (frame: object) => {
    if (ws.readyState !== ws.OPEN) return;
    if (ws.bufferedAmount > 2 * 1024 * 1024) { ws.close(1013, "slow consumer"); return; }
    try { ws.send(JSON.stringify(frame)); } catch { ws.close(); }
  };

  // attach the relay to a task's tmux session, on whichever machine the task
  // lives: local tmux, or ssh/mosh into the remote and attach there. node-pty
  // spawns the client locally; the shell/tmux/files all live ON that machine.
  if (!session || !SESSION_RE.test(session)) { ws.close(1008, "invalid target"); return; }
  const task = listOwnedTasks(db).find((candidate) => candidate.session === session) as Task | undefined;
  if (url.searchParams.get("protocol") === AGENT_PROTOCOL) {
    if (!task) { ws.close(1008, "unknown target"); return; }
    attachAgentSocket(ws, task, ownedAgentSession, () => {
      const current = getOwnedTask(db, task.id);
      return !!current && current.session === task.session && current.created_at === task.created_at
        && !["archived", "stopped", "cleaned", "creating", "error"].includes(current.status);
    }, url.searchParams.get("side"));
    return;
  }
  // A fleet session lives on another node and isn't in THIS node's db. The
  // client (rendering it under that node) passes ?host=<id>, so we can still
  // ssh-attach to it. The host must be a known remote — never trust the hint to
  // reach an arbitrary box. Any task found in this DB query is owner-local and
  // therefore never resolves a remote transport from historical host metadata.
  let host: Host | undefined;
  if (!task) {
    const hintId = Number(url.searchParams.get("host"));
    if (Number.isInteger(hintId)) host = getHost.get(hintId) as Host | undefined;
  }
  if (!task && !host) { ws.close(1008, "unknown target"); return; }
  const { file, args, label } = attachCommand(host, session, { ssh: SSH_BIN, mosh: MOSH_BIN, tmux: TMUX_BIN });
  // the session whose copy/scroll mode we cancel on attach, so this client lands
  // on the live prompt no matter what mode a previous client left the pane in.
  const cancelRunner: CommandRunner = host ? transportRunnerFor(host) : localRunner;
  const cancelSession = session;

  // multiple clients can attach independently (tmux/ssh both handle this)
  let term: pty.IPty;
  try {
    term = spawnPty(file, args, {
      name: "xterm-256color",
      cols: 120,
      rows: 32,
      cwd: process.env.HOME,
      env: process.env as Record<string, string>,
    });
  } catch (e: any) {
    // spawn failure must not crash the server — report on the socket and bail
    try { ws.send(`\r\n\x1b[31m${tr(lang, "session.attachFailed", { session: label, error: e.message })}\x1b[0m\r\n`); } catch {}
    ws.close();
    return;
  }

  // Register every relay listener synchronously, before the first await below.
  // The browser sends its initial \0resize as soon as the WebSocket opens; if we
  // await tmux setup first, that message can arrive with no listener and the PTY
  // stays at its 120x32 bootstrap size until the browser is resized again.
  const scope = `${host?.id ?? "local"}:${session}:${task?.created_at ?? ""}`;
  const output = new TerminalOutput(send, () => term.pause(), () => term.resume());
  const history = framed ? new TerminalHistory(() => captureTerminalHistory(cancelRunner, session), send) : null;
  const transcript = framed && task && task.kind !== "local" ? new TranscriptStream(async (cursor, source) => {
    const current = getOwnedTask(db, task.id);
    if (!current || current.session !== session) throw new Error("task changed");
    return readTranscript(localRunner, current, cursor, source);
  }, send) : null;
  if (framed) send({ type: "hello", protocol: TERMINAL_PROTOCOL, transcript: !!transcript, history: !!history });
  term.onData((data) => {
    if (ws.readyState !== ws.OPEN) return;
    if (framed) output.write(data);
    else if (ws.readyState === ws.OPEN) {
      if (ws.bufferedAmount > 2 * 1024 * 1024) ws.close(1013, "slow consumer");
      else ws.send(data);
    }
    transcript?.wake();
    history?.wake();
  });
  term.onExit(() => {
    if (ws.readyState === ws.OPEN) ws.close();
  });

  ws.on("message", (raw) => {
    const msg = raw.toString();
    if (msg.startsWith("\x00resize:")) {
      const [, dims] = msg.split(":");
      const [cols, rows] = dims.split("x").map(Number);
      if (Number.isInteger(cols) && cols > 0 && cols <= 500 && Number.isInteger(rows) && rows > 0 && rows <= 300) term.resize(cols, rows);
      return;
    }
    if (framed) {
      let frame: any;
      try { frame = JSON.parse(msg); } catch { ws.close(1008, "invalid frame"); return; }
      if (frame?.type === "parsed") {
        if (!output.acknowledge(frame.through)) ws.close(1008, "invalid credit");
      } else if (frame?.type === "command") {
        const command = inputCommand(frame);
        if (!command) { ws.close(1008, "invalid command"); return; }
        commands.submit(scope, command, async () => {
          if (command.kind === "submit") await pasteSubmit(cancelRunner, cancelSession, command.text);
          else if (command.kind === "complete") {
            if (command.text) await pasteText(cancelRunner, cancelSession, command.text);
            term.write("\t");
          }
          else term.write(command.text);
        }, () => ws.readyState === ws.OPEN, send);
      } else if (frame?.type === "status" && Array.isArray(frame.ids) && frame.ids.length <= 64) {
        for (const id of frame.ids) if (typeof id === "string" && id.length <= 80) send(commands.status(scope, id));
      } else if (frame?.type === "history-watch" && typeof frame.enabled === "boolean") {
        history?.watch(frame.enabled);
      } else if (frame?.type === "history-ack" && typeof frame.id === "string" && frame.id.length <= 80) {
        history?.acknowledge(frame.id);
      } else if (frame?.type === "history-page" && typeof frame.id === "string" && frame.id.length <= 80 && Number.isSafeInteger(frame.before)) {
        history?.page(frame.id, frame.before);
      } else if (frame?.type === "watch" && Number.isSafeInteger(frame.id) && Number.isSafeInteger(frame.cursor)
        && frame.cursor >= 0 && (frame.source === null || (typeof frame.source === "string" && frame.source.length <= 4096))) {
        transcript?.subscribe(frame.id, frame.cursor, frame.source);
      } else if (frame?.type === "unwatch") transcript?.unsubscribe();
      else if (frame?.type === "read-ack") transcript?.acknowledge(frame.watch, frame.cursor, frame.source);
      else { ws.close(1008, "invalid frame"); }
      return;
    }
    if (msg.startsWith("\x00submit:")) {
      let text = "";
      try { text = JSON.parse(msg.slice("\x00submit:".length)).text || ""; } catch {}
      pasteSubmit(cancelRunner, cancelSession, text).catch(() => {});
      return;
    }
    term.write(msg);
  });

  ws.on("close", () => {
    transcript?.close();
    history?.close();
    // detach (don't kill the tmux session) by sending the tmux detach key isn't
    // reliable here; killing the attach client process is enough.
    term.kill();
  });

  // Normalize the session after the relay is live, then nudge the pane out of
  // copy/scroll mode so this client lands on the current prompt.
  await ensureSessionOptions(cancelRunner, cancelSession).catch(() => {});
  if (cancelRunner) cancelCopyMode(cancelRunner, cancelSession);
});

export function attachWs(server: Server) {
server.on("upgrade", (req, socket, head) => {
  if (!permitsNodeRequest(req)) { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return; }
  const { pathname } = new URL(req.url || "", "http://localhost");
  if (pathname === "/pty") {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
    return;
  }
  socket.destroy();
});
}
