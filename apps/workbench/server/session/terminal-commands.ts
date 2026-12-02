import { createHash } from "node:crypto";
import type { InputCommand, Receipt } from "../../../../packages/node-transport/terminal.js";

type RecordEntry = { signature: string; receipt: Receipt; expires: number };

// Node-local receipts are deliberately separate from the PTY connection. A
// reconnect can QUERY an ambiguous operation, never replay it. A node restart
// or an expired receipt means unknown, not permission to execute it again.
export class TerminalCommands {
  private records = new Map<string, RecordEntry>();
  private queues = new Map<string, Promise<void>>();
  private counts = new Map<string, number>();
  private bytes = new Map<string, number>();
  private nextPrune = 0;
  constructor(private now = Date.now, private limit = 4096, private ttl = 300_000) {}

  status(scope: string, id: string): Receipt {
    this.prune();
    return this.records.get(scope + ":" + id)?.receipt ?? { type: "receipt", id, state: "unknown" };
  }

  submit(scope: string, command: InputCommand, run: () => Promise<void>, alive: () => boolean,
    notify: (receipt: Receipt) => void): void {
    this.prune();
    const key = scope + ":" + command.id;
    const signature = createHash("sha256").update(command.kind).update("\0").update(command.text).digest("hex");
    const old = this.records.get(key);
    if (old) {
      notify(old.signature === signature ? old.receipt : { type: "receipt", id: command.id, state: "failed" });
      return;
    }
    if (this.records.size >= this.limit) {
      // A completed receipt may be evicted; a later query reports unknown. Never
      // evict pending work or let a typing burst fill the ledger indefinitely.
      for (const [id, entry] of this.records) if (entry.receipt.state !== "pending") { this.records.delete(id); break; }
    }
    const bytes = Buffer.byteLength(command.text);
    if (this.records.size >= this.limit || (this.counts.get(scope) || 0) >= 256
      || (this.bytes.get(scope) || 0) + bytes > 1024 * 1024) {
      notify({ type: "receipt", id: command.id, state: "failed" }); return;
    }
    const entry: RecordEntry = {
      signature, receipt: { type: "receipt", id: command.id, state: "pending" }, expires: this.now() + this.ttl,
    };
    this.records.set(key, entry);
    this.counts.set(scope, (this.counts.get(scope) || 0) + 1);
    this.bytes.set(scope, (this.bytes.get(scope) || 0) + bytes);
    notify(entry.receipt);
    const done = (this.queues.get(scope) || Promise.resolve()).then(async () => {
      // A queued operation that hasn't started must not execute after its
      // browser has gone. An in-flight paste can have partial effects: unknown.
      let state: Receipt["state"] = "failed";
      if (alive()) {
        state = "unknown";
        try { await run(); state = "delivered"; } catch { /* queryable, never retried */ }
      }
      entry.receipt = { type: "receipt", id: command.id, state };
      entry.expires = this.now() + this.ttl;
      notify(entry.receipt);
    }).finally(() => {
      const count = (this.counts.get(scope) || 1) - 1;
      if (count) this.counts.set(scope, count); else this.counts.delete(scope);
      const remaining = (this.bytes.get(scope) || bytes) - bytes;
      if (remaining) this.bytes.set(scope, remaining); else this.bytes.delete(scope);
      if (this.queues.get(scope) === done) this.queues.delete(scope);
    });
    this.queues.set(scope, done);
  }

  private prune() {
    if (this.now() < this.nextPrune) return;
    this.nextPrune = this.now() + 1000;
    for (const [key, entry] of this.records) {
      if (entry.receipt.state !== "pending" && entry.expires <= this.now()) this.records.delete(key);
    }
  }
}
