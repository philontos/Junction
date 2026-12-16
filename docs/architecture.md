# Runtime boundaries

The selected local/development node is authoritative for panels, task identities,
native sessions, workspaces, runtime status and input receipts. The cloud owns
accounts, enrollment, device routing, release metadata and authenticated HTTP /
WebSocket relay. It has no task store or execution queue in the active runtime.

```text
Browser -> Cloud gateway -> outbound tunnel -> selected node -> Agent / Git / tmux
                                                    |
                                      local session list / manifest / search / read
```

All normal browser entry points use the same device-pinned cloud URL, including
access to the browser's own computer. Offline input is rejected, never held by a
cloud queue. Direct browser loopback remains archived behind explicit opt-ins.

The browser uses `/api/panels`, `/api/tasks` and the node's native session protocol
through `/nodes/<device>/`. There is no cloud-specific create/send branch.
Read tools are registered with the owning node's data directory and task ID.
They resolve native records locally within one panel. Adapter packages implement
provider-specific parsing and transport and import neither node databases nor
cloud services.

Cloud Context and collaboration HTTP routes are retired. The isolated Python archive
maintenance library and import/export primitives remain for historical data,
but are neither started by normal development nor required for signup/execution.
See [node authority migration](node-authority.md) for compatibility and rollback.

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

## Task workspaces and retained archives

Repository tasks own independent worktrees; directory tasks retain their
selected user directory or managed workspace. Panels group tasks without owning
sessions or directories. Removing a panel detaches its tasks; it does not stop
or delete them. Unassigned older tasks stay isolated until a verified migration
binding places them in their original same-owner, same-device panel.

Native JSONL is immutable evidence. Existing continuation reports and private
handoff archives remain readable for already-created tasks. Creating, copying,
uploading, sharing or inheriting cloud Context is outside the current product
flow. The node upload/continuation runtime has been removed; only read access to
previous preparation reports and one-time migration remain.
