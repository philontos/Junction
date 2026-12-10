# Junction collaboration extension, version 1

Junction separates a task panel from its device-owned execution instances.
A panel retains its repository, base branch, Repo Refs, title and principles.
Creating it does not start a model. A participant ID identifies one independent
native session; many named instances can use the same tool on the same device.
New clients supply an immutable `instance` UUID when creating a participant.
Selecting a historical participant continues that exact instance; selecting a tool
creates a new one. Older clients without an instance ID retain tool deduplication.
Names are optional on creation, default to the first text message excerpt, and
can be changed by the owner without rebinding or restarting the native session.
New instances and Context references are currently scoped to the panel's device.

Creating an instance may explicitly set `context_source` to an owned, started
Agent in that panel and device. The source is persisted in the instance's
environment; omission still creates a blank conversation. The first executing
request captures a private fixed snapshot through the existing Context runtime
and supplies reading instructions before the new work. Creation itself does not
capture or execute. Queued follow-ups do not capture again after startup, while
an explicitly referenced source in a later message can provide a newer snapshot.
Starting-history provenance participates in permission checks, and retries retain
the source without changing the caller's message. A failed capture must not start
a blank session. This does not copy a native conversation or join its workspace.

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

One A2A Task represents one scoped request, not the entire native session.
`AUTH_REQUIRED` means the recipient owner must approve through Junction. For an
Agent's `execute` request, accepted native input remains `WORKING` with
`metadata.deliveryState=delivered` and `workState=awaiting-result`. Only an explicit,
authorized `completed` or `failed` reply sets the original Task's terminal state
and result Artifact. These are the executor's reported outcome, not independent
verification of its work. The first delivered terminal result is retained;
later corrections use ordinary replies. A `receive` Task completes delivery only,
with no implication that the recipient read the material or performed work.
New execution Tasks carry `metadata.resultTracking=explicit`; legacy delivery-only
Tasks keep their existing terminal semantics instead of reopening after upgrade.

Replies use a new `SendMessage` ID with `metadata.junction.reply_to` pointing to
the original request and `reply_kind` of `message`, `progress`, `completed` or
`failed`. They must use `action=receive`, target the original sender, and originate
from the original recipient. The existing permission policy still applies.
Query `GetTask` for later results. New work uses new immutable requests; prior
approval cannot be reused by changing the content or sender.

The private connector is a CLI tool available to each native Agent:

| Command after `node client.mjs` | Effect |
| --- | --- |
| `list` | Discover exact instance IDs |
| `context snapshot SOURCE[,SOURCE] [--id ID]` | Capture current, private Context slices without executing their source Agents |
| `context info SNAPSHOT [SOURCE]` | Sources, timestamps, fixed revisions, overview and diagnostics |
| `context messages SNAPSHOT SOURCE [OFFSET] [LIMIT]` | Bounded message previews |
| `context search SNAPSHOT SOURCE QUERY [OFFSET]` | Literal search within the fixed slice |
| `context message SNAPSHOT SOURCE MESSAGE [OFFSET]` | Read full message JSON in bounded chunks |
| `send ACTOR --receive\|--execute [file] [--contexts ID,ID] [--id ID]` | Send material or request work over A2A |
| `inbox [--unread] [--after CURSOR]` | Page delivered messages; listing is not acknowledgment |
| `message REQUEST` / `ack REQUEST` | Read content / explicitly acknowledge reading |
| `reply REQUEST --receive\|--progress\|--completed\|--failed [file] [--id ID]` | Send a correlated reply over A2A |
| `receipt REQUEST` / `status A2A_TASK` | Check delivery / request and result state |

Without a file, send/reply read stdin. The tool saves outgoing payloads privately
before network access and reports their ID even on an uncertain response. Retry
with that ID and identical content; never create a second request to recover a
lost receipt. JSON-RPC errors are reported as failures, including HTTP 200 errors.

Context capture and mailbox discovery/read/ack endpoints are actor-scoped Junction
helpers, not standard A2A methods. SendMessage/GetTask remain standard A2A with
the declared extension. Context snapshots require the same panel, device and
owner. Their IDs are immutable, so retrying capture never replaces evidence with
later history. Capture a new snapshot explicitly for fresher data. Old sources
remain readable through their pinned revision and source hash.

Incoming material is durably retained, shown as pending in the panel, and exposed
through the inbox tool. A normal subsequent input includes an unread reminder;
the Agent can also poll at a natural boundary while working. Receipt alone never
injects a new native turn, interrupts a running task or starts an automatic reply
loop. Automatic background wake-up is not implemented. Viewing records as a human
does not mark them read by an Agent. Older `/a2a/inbox` readers remain compatible.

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
  and references, image attachments and selected Context sources. It cannot approve different text, be spent twice, or change
  `receive` into `execute`.
- Permission is checked again when claiming an execution. Incoming provenance
  accumulates across Agent forwarding; omitting references cannot turn another
  owner's material into apparently self-owned input.

The recipient's native tool approvals remain in force. Collaboration permission
does not change Codex/Claude sandbox settings, approve native tool requests, or
grant OS isolation between processes already running as the same local user.

## Persistence and compatibility

New invite codes grant account-level, read-only task membership. Joined tasks are
listed independently of the selected device. Viewers can read task metadata,
registered participant identities and shared collaboration records; membership
does not expose private native transcripts or images. Viewer membership is stored
in an additive table, preserving the earlier member schema and previously
authorized collaboration memberships. Viewers are not inserted into the legacy
execution membership table, so an older gateway cannot grant them execution on
rollback. Execution submission and participant creation reject viewers before
contacting a device.

## TODO: Cross-account participation

- Define explicit opt-in authorization for a viewing member to participate in
  execution; joining by invite must remain a separate operation from this grant.
- Decide how a member brings their own device and Agent instance into a task,
  without implicitly reusing another device's workspace or execution permission.
- Define which responses and Context snapshots are shared with task members,
  and how approvals, revocation and result handoff appear in the panel.

This second phase is deferred. Same-account named instances, explicit multi-Context
references and existing A2A communication keep their current behavior.

## Stored state and compatibility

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

The main panel follows the current recipient and uses the shared structured
renderer for its conversation. A leading `@` or the header's Agent button chooses
a receiver. An `@` inside the message body adds a private Context source without
switching the recipient or dispatching to the referenced instance. Sending without
a recipient change continues the current receiver. Collaboration receipts and the original native session are secondary
views, not a required step in normal messaging. Another owner's private native
transcript is never exposed merely because they joined the space.

Images can be selected or pasted in the shared composer, including an image-only
first message. Authenticated uploads are streamed to the receiving device and
staged under the actor's private directory, without starting a task. Submission
binds the immutable image references with the text and recipient. A new session
starts empty before submitting the whole image message through the existing
adapter; Codex and Claude receive native image inputs. Terminal adapters use their
existing image-paste format. Changing the recipient reuploads draft files for that
recipient; stale uploads and picker results cannot attach to the wrong actor.
An image draft is never a grant to control a foreign agent. Image messages currently
use the owner's own agents; other members see only an attachment count in shared
records. File bytes remain owner-local. Nodes advertise `collaboration_images`;
older nodes require an explicit upgrade, rather than silently dropping images.

`/status`, `/model`, `/stop`, approvals and questions are available in the main
panel. Additional provider-specific commands remain in the original session.
Repository instances default to their own worktree; plain tasks default to a
managed directory. Legacy bindings on other devices remain usable. Worktree
contents are not implicitly synchronized.

## Private Context references

For `execute`, `metadata.junction.contexts` can name up to eight distinct source
participants in the same panel, device and account as the recipient. This is
separate from `references`, which only names identities. Source tasks must already
exist; no explicit publication is required. Imported evidence uses a separate
`collaboration:<node>:<panel>:<actor>` source key and `shared=false`, so private
references neither appear in the shared feed nor rebind manually published assets.
The node captures complete JSONL prefixes without modifying native logs, records
missing information and environment provenance, downloads the fixed normalized
revision, and writes a private per-delivery bundle with query readers. It injects
an index and instructions to read selected sources, not a concatenated transcript.
The delivery receipt preserves source IDs, revision IDs and hashes. Capture errors
fail before starting execution. No selection means no other history is imported.
The composer and the Context selection dialog share one source list. Body mentions
add both the source ID to `contexts` and its identity to `references`; visible,
removable chips show the selected sources before sending. Repeated selection is
deduplicated and clearing a chip removes its Context and identity reference.
Each message captures the sources at delivery time; selections reset after enqueue.
Mention suggestions never start a new source instance or silently fall back to an
identity-only reference when its Context cannot be read.

`send ID --execute [text-file] --contexts ID,ID` exposes the same operation to a
registered Agent. Cross-owner provenance follows referenced sources; Context
access never bypasses recipient execution approvals. Private snapshots still obey
Context-service ACLs. Nodes advertise `collaboration_contexts`; unsupported nodes
fail explicitly rather than ignoring references.

## Workspace registrations

Each instance has a default registered workspace. Before starting an instance,
its owner can request another instance's workspace and separately approve joining.
The node resolves the registered source task itself; a caller cannot supply a path.
The new session keeps its own identity, native context and private control files.
Existing sessions can request additional write registrations without changing cwd
or losing context. `workspaces` lists registrations and resolves approved paths;
`request-workspace SOURCE_ACTOR_ID` requests registration. These use Junction's
actor-authenticated `/a2a/workspaces` extension endpoint, not standard A2A methods.
Only the human owner can approve in the panel; an Agent cannot approve itself.

Registered live users block worktree/repository removal, with node lifecycle locks
serializing deletion and joining. These are Junction coordination rules, not an
OS-level sandbox. Native processes running as the same user may have wider file
access; this extension does not assert mandatory filesystem enforcement. Native
sandbox/tool approvals remain in force. Reading a Context grants no write access.

Changes are additive tables and private metadata. Deploy the full node bundle to
both gateway and device; older binaries can still use their original task tables
and sessions. Do not replace data directories or stop user tmux sessions during
upgrade or code rollback.
