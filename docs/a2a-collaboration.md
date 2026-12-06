# Junction collaboration extension, version 1

Junction separates a shared task space from its device-owned execution sessions.
Creating a space stores its title, principles and environment selection in the
cloud. It does not create a worktree or start a model. A participant identifies
one owner, device and Agent session, with an optional description of its work.
Selecting a participant does not execute anything; the first explicit instruction
starts its session. Existing device sessions can also be attached.

## A2A boundary

The gateway uses the official `@a2a-js/sdk` 1.3.0 implementation of A2A 1.0 JSON-RPC.
Discover the card at `/.well-known/agent-card.json`; send requests to `/a2a` with
`A2A-Version: 1.0` and this required `A2A-Extensions` value:

`https://github.com/philontos/Junction/blob/main/docs/a2a-collaboration.md`

The bearer credential identifies a single registered participant. The cloud
derives its owner, device and space from that credential; message text and
metadata cannot select the sender's identity. A revoked or rebound device cannot
continue using its old participant credentials. The private credential and a
small connector are installed in the owning node's private data directory before
the first Agent starts. Neither belongs in shared Context, native JSONL prompts,
source control or downloadable releases.

An example `SendMessage` body, excluding the bearer credential:

```json
{
  "jsonrpc": "2.0",
  "id": "transport-request-id",
  "method": "SendMessage",
  "params": {
    "message": {
      "messageId": "immutable-delivery-id",
      "role": "ROLE_USER",
      "contextId": "registered-space-id",
      "parts": [{ "text": "Summary, method, results and artifact links." }],
      "metadata": {
        "junction": {
          "target": "registered-recipient-id",
          "action": "receive",
          "references": ["another-participant-id"]
        }
      }
    }
  }
}
```

`target` is a single recipient. `references` are contextual identities, never
additional recipients. `receive` puts material in the participant's collaboration
inbox without injecting it into a model or shell. `execute` requests native input
on the registered device. Text and links retain the sender's provenance; the
gateway does not fetch arbitrary artifact URLs or transfer files implicitly.

One A2A Task represents **delivery**, not the entire lifetime of a native Agent
run. `AUTH_REQUIRED` means the recipient owner must approve through Junction.
`COMPLETED` and the delivery receipt Artifact mean the instruction was delivered,
not that the model completed the goal. Query `GetTask` for later decisions. New
instructions use new message IDs and new A2A tasks; a prior approval cannot be
reused by changing the content or following up on its completed task.

The connector provides `list`, `inbox`, `send ID --receive|--execute [text-file]`
and `status A2A_TASK_ID`. With no file, `send` reads stdin. `list` and `inbox` use
the actor-scoped Junction endpoints `/a2a/participants` and `/a2a/inbox` (these two
discovery helpers are not standard A2A methods). They cannot modify owner grants.

## Authorization domain

`packages/collaboration/permissions.ts` owns policy evaluation, independently of
Express, Agent providers, task rendering and A2A transport. A2A represents the
authentication and interrupted-task flow; Junction defines the grant scope and
approval lifetime, as permitted by the protocol's authorization model.

- A human owner's explicit instruction to their own session is authorized.
- Same-owner Agent-to-Agent traffic is continuously authorized by default.
- Either participant can be set to `once`, requiring the recipient owner's
  confirmation for Agent traffic even within the same account.
- Cross-owner continuous trust requires both owners' consent, scoped to the
  space, participant pair and action (`receive` or `execute`). Either can revoke
  their consent. Sharing a space, repository or Context never creates this grant.
- A single approval binds the immutable stored sender, recipient, text, action
  and references. It cannot approve different text, be spent twice, or change
  `receive` into `execute`.
- Permission is checked again when claiming an execution. Incoming provenance
  accumulates across Agent forwarding; omitting references cannot turn another
  owner's material into apparently self-owned input.

The recipient's native tool approvals remain in force. Collaboration permission
does not change Codex/Claude sandbox settings, approve native tool requests, or
grant OS isolation between processes already running as the same local user.

## Persistence and compatibility

Cloud SQLite stores space membership, participant identities, scoped consent,
immutable delivery content and A2A receipts. The node stores the actor-to-native
task binding and a durable delivery journal. A disconnected or restarted request
with uncertain execution is not automatically replayed. The UI preserves the
draft and shows the uncertainty; inspect the native session before resending.
Native JSONL remains immutable evidence, projected through existing adapters.

Existing tasks and their worktrees are preserved. New Codex/Claude sessions use
the existing structured content renderer. Other adapters and old sessions keep
their terminal input/output fallback. Shell receives the exact approved command,
not an Agent prompt. New Shell sessions use the device's default directory;
attach an existing Shell session to retain its recorded working directory.

Cloud workspaces access `/hub/collaboration` directly, so creating and reading a
space does not depend on the currently selected device's backend version.
Nodes advertise `collaboration_runtime` in task options. The first collaboration
release is also recognized through its read-only proxy; older nodes show an
upgrade action and cannot acquire a new participant until their runtime supports
collaboration. Compare release revisions, not just the shared package version.

The first UI provides a shared collaboration record plus per-owner native
session views. It never exposes another owner's private native transcript merely
because they joined the space. `/status`, `/model`, `/stop`, approvals and
questions and existing images are available in the space; uploading new images,
side conversations and additional native commands remain accessible through
**Manage → Open original session**.
Repository participants on the selected device receive an independent worktree;
participants on another device use a managed directory unless an existing task
is explicitly attached. Worktree contents are not implicitly synchronized.

Changes are additive tables and private metadata. Deploy the full node bundle to
both gateway and device; older binaries can still use their original task tables
and sessions. Do not replace data directories or stop user tmux sessions during
upgrade or code rollback.
