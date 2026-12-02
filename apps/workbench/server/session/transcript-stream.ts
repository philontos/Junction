import type { TranscriptResult } from "./transcript.js";

// One page in flight, one read at a time. The browser acknowledges a page only
// after applying it. PTY activity wakes an idle subscription; an idle poll also
// catches writes that do not repaint the terminal. No work for hidden readers.
export class TranscriptStream {
  private watch: { id: number; source: string | null; cursor: number } | null = null;
  private timer?: ReturnType<typeof setTimeout>;
  private pending: TranscriptResult | null = null;
  private busy = false;
  private stopped = false;
  private deadline = Infinity;
  constructor(private read: (cursor: number, source: string | null) => Promise<TranscriptResult>,
    private send: (frame: object) => void) {}

  subscribe(id: number, cursor: number, source: string | null) {
    this.watch = { id, cursor, source }; this.pending = null;
    this.schedule(0);
  }
  unsubscribe() { this.watch = null; this.pending = null; clearTimeout(this.timer); this.timer = undefined; this.deadline = Infinity; }
  wake() { if (!this.pending) this.schedule(120); }
  acknowledge(id: number, cursor: number, source: string | null) {
    if (!this.watch || this.watch.id !== id || !this.pending
      || this.pending.cursor !== cursor || this.pending.source !== source) return;
    const more = this.pending.hasMore;
    this.watch.cursor = cursor; this.watch.source = source; this.pending = null;
    this.schedule(more ? 0 : 1500);
  }
  close() { this.stopped = true; this.unsubscribe(); }
  private schedule(ms: number) {
    if (this.stopped || !this.watch) return;
    if (this.timer && this.deadline <= Date.now() + ms) return;
    clearTimeout(this.timer);
    this.deadline = Date.now() + ms;
    this.timer = setTimeout(() => { this.timer = undefined; this.deadline = Infinity; void this.tick(); }, ms);
    this.timer.unref?.();
  }
  private async tick() {
    if (this.busy) { this.schedule(120); return; }
    const watch = this.watch;
    if (this.stopped || !watch || this.pending) return;
    this.busy = true;
    try {
      const data = await this.read(watch.cursor, watch.source);
      if (this.watch !== watch || this.stopped) return;
      this.pending = data;
      this.send({ type: "transcript", watch: watch.id, data });
    } catch {
      if (this.watch === watch && !this.stopped) {
        this.send({ type: "transcript-error", watch: watch.id }); this.schedule(3000);
      }
    } finally { this.busy = false; }
  }
}
