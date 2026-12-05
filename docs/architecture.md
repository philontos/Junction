# Runtime boundaries

The repository is unified; the applications remain independently deployable.

```text
Browser ── Cloud gateway ── outbound tunnel ── selected node ── Agent, Git, tmux
                │                                  │
                │         share / retrieve Context │
                ▼                                  │
        Junction Context service ◄─────────────────┘
                │
        SQLite + raw archives
```

`apps/workbench` owns task execution and the shared web interface. `services/junction/gateway` owns browser accounts, node enrollment and remote relay. The Python service owns Context identity, immutable versions, normalization and storage. Account provisioning connects these two cloud services without sharing browser credentials with nodes.

The Node adapter package depends on structural task/runner interfaces. The Python adapter package owns portable context models and native JSONL parsers; it depends only on Pydantic. The Context service consumes those models and parsers. Neither adapter package depends on workbench databases or cloud services. The small `node-transport` module contains shared HTTP/WebSocket forwarding, protocol types and errors.

The gateway renders the workbench's web assets, but never launches Agents. Existing workbench import paths delegate to the shared modules. This compatibility layer is intentional and contains no duplicated provider implementation.

Public contracts retain their existing versions: `junction.context/1`, optional environment metadata, and `switchyard-tunnel/1`. The monorepo move did not alter Context IDs, database schemas, device IDs or existing data locations. All normal browser entry points now use the cloud workspace and the same relay, including the browser's own computer. Browser-owned input and reading remain local; execution stays on the selected device.

Direct browser loopback support (`local-workspace/1`, `local-discovery/1`) is archived behind explicit gateway and node opt-ins, documented in [cloud workspace](../apps/workbench/docs/cloud-workspace.md#本机直连已封存). Default pages ignore old local preferences, never probe loopback or request local-network permission, and redirect old cloud local-entry links to the same device workspace. The gateway hides local capability advertisements even from older nodes and issues no local grants. Upgraded nodes do not start the extra browser listener by default; their private backend listener and outbound tunnel are unchanged. Existing tasks, IDs, evidence and data paths are retained. Cloud connectivity is required for browser execution requests; raw TUI round trips still incur network latency.

The merge contains both original Git histories. `git log --all` exposes their commits; `git log --follow -- <file>` tracks moved files. New development happens in Junction; the old Switchyard checkout is retained for rollback/reference and is not the ongoing source of release builds.

## Local interaction and asynchronous execution

New Codex tasks on upgraded nodes use the structured `junction-agent/1` protocol:
browser-owned conversation, command menus and forms, backed by the existing
owner-local App Server thread. Provider logic stays in the adapter package;
node ownership/receipts and browser presentation are separate. See
[Agent interaction](agent-interaction.md) for capabilities, limits and validation.
No hidden PTY is attached for this path, and no task is restarted when it opens.

Other providers, shells and older/SSH nodes retain the original live TUI.
Their live and reading views share a
local composer: typing, deletion, selection, cursor movement and IME composition
stay in the browser, and only submission or completion sends the draft remotely.
Task activation focuses the desktop composer; PTY output and receipts never
steal its focus or overwrite a draft, including while an earlier submit is pending.
`task-view.js` shows pending transport feedback without interpreting slash commands,
confirming application state, or replacing the remote menu. A mobile quick key
stays marked only while its write is pending. Disconnected raw keys are rejected
visibly, never queued for later replay. Direct xterm input, remote application
navigation, menu changes and the submitted text's terminal echo still incur a round trip;
composer editing and browser task switching do not.

`terminal-browse.js` owns local wheel/touch scrolling, drag selection and copying.
It freezes received xterm cells for selection or an immutable tmux history snapshot
for browsing in a disposable, input-disabled xterm with the same appearance.
The authoritative terminal keeps parsing live output underneath. New output and
asynchronous older pages preserve the viewport and selection. Returning to the
bottom, using the small live button or sending a command restores the live view.
Single clicks still reach the original terminal; selection and cached scrolling
emit no input. An alternate-screen application may own its entire history, with
zero tmux scrollback. In that case wheel/touch gestures retain xterm's native
asynchronous application scrolling. Empty history is a completed result, never a
loading state. Capture errors also finish the initial loading state. Unsupported
capture attributes trigger a fresh plain-cell capture instead of rejecting all
history or replaying unknown control sequences.

`image-drafts.js` owns per-task local image previews, bounded uploads, cancellation
and retry. `/upload-image` stores an image on its owning node and returns the
provider adapter's input text without touching a PTY. Submission combines ready
image references and text into one existing receipted command. Removing an image
or closing the task releases its object URL and ignores late upload results.
Legacy direct-terminal `/paste-image` remains separate; older nodes lacking the
draft endpoint fail explicitly and never fall back to injecting a draft remotely.

The additive `history` capability uses `terminal-history.ts` on the executing node
and `terminal-history-state.js` in the browser. Read-only `capture-pane -e -J`
preserves real cells, colors and soft wraps, independently of JSONL and provider
adapters. Only visible subscribers capture, on output and at most once per second.
Each capture is bounded to 8,192 history rows plus the screen and 4 MiB; pages are
at most 256 logical lines and 256 KiB. Head updates reuse exact matching rows when
smaller than a full page. One acknowledged and one offered snapshot bound server
memory; withholding the next acknowledgment pins older pages during browsing.
Prepending pages uses their actual rendered height to retain the reading anchor.
Disconnect retains cached rows but invalidates further pages from that connection.
No local action invents missing output or enters the remote application's copy mode.

Codex's complete model/effort pickers additionally support a temporary local
selection preview. Provider recognition and cell styling live in the public,
dependency-free `packages/agent-adapters/node/browser` modules, exposed under a
narrow static route by all web entry points. They recognize terminal cells,
never parse JSONL or fetch a separate model catalog. Unknown, unstyled, clipped
or scrolled-back screens fall back to native behavior.

`terminal-menu-state.js` owns the projected index and outstanding receipt IDs.
It retains the newest local selection across intermediate remote screens;
delivery alone cannot confirm a rendered selection. Matching remote output and
delivery retire the projection. A changed menu, disconnect, failure, resize or
10-second expiry discards it. `terminal-menu.js` paints only those picker rows
using an input-disabled xterm with the original font/theme. Its queued paint is
bounded to the latest frame, it has no socket/history, and it is disposed when
the preview ends. The authoritative xterm buffer and ordered input bytes remain
unchanged. Confirmation and model changes are always remote operations.

The browser owns composer drafts, selection, view choice and reading scroll
position. `task-view.js` coordinates the task column; `reading.js` owns
per-task, memory-only transcript projections. `transcript-view.js` mounts a
viewport plus overscan, with indexed variable row heights. Six recent readers
are retained; closing a task releases its view and input state. No transcript or
execution credential is persisted in browser storage.

`terminal-channel.js` owns connection-independent command receipts and a bounded
output queue, independently of DOM rendering. `/pty?protocol=junction-terminal/1`
opts into a hello followed by framed output, commands, receipts and transcript
pages. The existing gateway tunnel remains unchanged. A new browser recognizes
an older node's raw first output and uses the legacy terminal/polling path; old
browsers continue to receive raw PTY data from new nodes.

The node serializes commands per execution target. IDs deduplicate submissions
while receipts are retained (bounded, process-local, up to five minutes). A
receipt means delivered to the terminal, not processed by the Agent. Pending
operations that have not started are cancelled when their connection closes;
partial failures are unknown. Reconnection queries receipts without replaying
commands. After a restart or eviction, an unknown result stays unknown. Each
tmux paste has a unique buffer. Neither terminal output nor a transcript match
is treated as proof that a remote menu action succeeded.

PTY flow control uses cumulative credit after xterm has parsed the output, with
high/low watermarks; it does not wait for a round trip for every chunk or drop
ANSI sequences. Transcript subscriptions allow one unacknowledged page and one
read in flight. Terminal activity wakes the reader, with an idle fallback poll;
hidden readers unsubscribe. Native JSONL is read through bounded asynchronous
file windows, preserving complete UTF-8 lines and byte cursors. Provider parsing
stays in `packages/agent-adapters`; original evidence is never rewritten by local
echoes or transport state.

## Task workspaces and Context lifecycle

The node allocates execution directories; Junction owns shared Context identities and revisions. Private node data and visible working files have separate roots, both independent of release installations:

```text
<node data>/
  mirrors/<repo-id>-<name>.git              shared Git objects
  tasks/<task-id>/                         durable task metadata
    task.json, workspace.json              identity, workspace and reference paths
    context.json                          pinned handoff provenance, when present
~/Junction/workspaces/<node-instance>/
  tasks/<task-id>/                         independent directory task output
  repos/<repo-id>-<name>/<task-id>/         repository task worktree
```

Node configuration may override the workspace root with `workspace_root`; standalone services use `JUNCTION_WORKSPACE_ROOT`. Isolated dev/test profiles retain their own work files under the profile data root. Root changes affect new tasks only. Repository fetch/checkout is bounded; an unavailable remote does not silently turn into a missing-branch error or an outdated tracking-branch checkout. Explicit local branches and pinned Context commits remain valid starting points. Per-repository `core.sshCommand` is honored so local network/identity configuration can be applied without altering global routing or transferring it through Context.

Creation without `cwd` defaults to a managed workspace. `cwd_mode: existing` requires an explicit existing directory; legacy requests with an explicit `cwd` retain that behavior. `GET /api/tasks/options` advertises `managed_workspaces` and the destination node's layout. A new UI must check that capability before sending a managed request to an older node. Once assigned, the absolute path in the task record is authoritative; resume never recomputes it, and upgrades never relocate old tasks.

Sharing snapshots the conversation and environment description, not the working directory. Repeated shares of one node/task identity map to one Context with immutable revisions. Continuation creates a new task with its own directory, session and fixed source revision. With a recorded repository URL, the default `workspace_mode: context` resolves the repository on the executing node, matching SSH and HTTPS identities. Missing repositories are registered through the existing owner-local service, using that device's Git authentication. Concurrent requests do not create duplicate repositories; failures remain retryable. Only network Git URLs may be registered automatically, never historical local paths or remote helpers. A recorded commit must be available or fetched before creating the worktree; there is no fallback to the default branch if that commit is unavailable. Partial records without a commit use the recorded branch, then the repository default, with this limitation shown before starting. Contexts without repository information default to a managed directory; explicit directory/repository choices remain supported.

`/api/tasks/options` advertises `context_repository_setup` so a newer UI cannot accidentally dispatch automatic setup to an older node as a directory task. `/api/junction/continue?stream=1` returns NDJSON preparation stages and a completion receipt; the existing JSON response remains available. Context download and Git preparation have bounded, cancellable operations. A local handoff archive is placed under the task control directory's `.tdsp/context/`; it is separate from the new Agent's native session and must be treated as historical evidence. Republishing a continuation retains `derived_from` and uses the new task's own Context identity.

Directory task output is retained after task metadata deletion; it is never placed under `tasks/<id>` because that directory is disposable control metadata. Repository worktrees keep their existing explicit cleanup flow. Context does not transfer tools, credentials or execution permissions.
