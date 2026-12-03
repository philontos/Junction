# Agent adapters

One toolkit with separate runtime boundaries:

- `node/`: launch arguments, exact native session lookup, reading-view records and image paste behavior. Workbench supplies a minimal task and command runner; adapters do not import its database.
- `node/browser/`: dependency-free, public terminal presentation adapters. Codex model/effort menu recognition and selection styling are separate from the workbench's rendering and asynchronous receipt state. Native 0.157.1 fixtures were captured with an isolated home and a loopback-only provider, without model requests or private logs.
- `python/`: portable context models, byte-level provenance and versioned JSONL normalization. Junction stores raw bytes separately from the normalized projection.

`context.generated.ts` is generated from `services/junction/schemas/context-v1.schema.json` with `node deploy/context-types.mjs`. Live `ContextMessage` reuses its content and source types without inventing archive sequence numbers or file positions. `content.ts` and `browser/context-model.js` derive bounded compatibility previews; full values stay on the node. The browser's `agent-content.js` and `context-markdown.js` are shared by live sessions, legacy reading and archived Context previews. Python still owns immutable byte provenance and archive envelopes.

`session.ts` describes execution capabilities, independent of content. `interactive.ts` registers trusted native session factories. Codex maps App Server events; Claude uses SDK 0.3.335 with installed CLI >= 2.1.335 in a task-owned `claude-host.ts` process. Reconnecting a node client never starts another native writer. The owner-only binding names the exact native session, cwd and socket; launch locks and immutable launch files protect concurrent starts. No browser or shared Context can provide those fields. Existing TUI tasks keep their entry until stopped and resumed explicitly.

Claude preserves native permission policy and settings. Its adapter exposes only implemented commands; fork/review are false, compaction follows the native command catalog. Its derived `junction.claude-context/1` journal is private and rebuildable from native messages, not the original evidence or a new cloud store. Unknown/unavailable data stays explicit; usage covers only observed messages in this process.

To add an Agent, register its Node adapter in `node/index.ts` and its native format in `python/src/junction_adapters/parsers/registry.py`. An executable may be supported before sharing is implemented: advertise `nativeFormat: null` until a parser exists. Keep unknown records and diagnostics, add sanitized fixtures, and verify exact session binding and duplicate/branch handling. Do not install or execute adapter code obtained from shared Context.

See the [normalization contract](../../services/junction/docs/adapter-contract.md). The portable schema remains `junction.context/1`; this extraction does not change archived data.

## Implementing another interactive Agent

1. Keep launch, exact-session lookup and native content mapping in this package. Define tested CLI versions and leave unsupported installations on their existing entry.
2. Map native records/events to `ContextMessage` blocks, retaining IDs, tool call IDs, branches and resource availability. Never infer hidden reasoning or rewrite source JSONL. Extend the schema generator only when the portable schema changes.
3. Implement `AgentSession`, declare truthful capabilities and commands, then register a trusted factory in `interactive.ts`. Maintain native execution independently of browser connections. Preserve permissions and use native control channels for writes.
4. Add sanitized shared fixtures under `fixtures/`, native protocol checks with temporary homes and loopback providers, and browser checks for the existing common controls. Test missing information, long outputs, exact resume, concurrent launch, approvals and reconnect deduplication.
5. Run targeted Node/Python tests and `npm run typecheck`; package and deploy the complete release. A skill may automate this development checklist, but runtime loading remains reviewed adapter code, never code from shared Context.
