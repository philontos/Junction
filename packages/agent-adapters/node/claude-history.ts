import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { AgentItem } from './session.js';
import { historyPageSize } from './session.js';

// An owner-local, rebuildable Context projection, separate from immutable native
// JSONL evidence. Only offsets/IDs stay in memory; full bodies are paged from disk.
export class ClaudeHistory {
  private index = new Map<string, { offset: number; length: number; signature: string }>();
  private order: string[] = [];
  private position = 0;
  private queue = Promise.resolve();
  private handle!: fs.FileHandle;
  private closing = false;
  constructor(private file: string) {}
  async open() {
    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    this.handle = await fs.open(this.file, 'a+', 0o600);
    const size = (await this.handle.stat()).size;
    const lines = createInterface({ input: createReadStream(this.file), crlfDelay: Infinity });
    for await (const line of lines) {
      const length = Buffer.byteLength(line) + 1;
      // No newline means an interrupted append, including otherwise valid JSON.
      if (this.position + length > size) { lines.close(); await this.handle.truncate(this.position); break; }
      try {
        const record = JSON.parse(line);
        if (record.projection !== 'junction.claude-context/1' || !record.item?.id) throw Error('Invalid projection');
        if (!this.index.has(record.item.id)) this.order.push(record.item.id);
        this.index.set(record.item.id, { offset: this.position, length, signature: createHash('sha256').update(JSON.stringify(record.item)).digest('hex') });
      } catch {
        // A crash may leave only the final projection line incomplete. It is
        // safe to discard that derived tail, never the source native JSONL.
        lines.close(); await this.handle.close(); throw Error('Context 投影已损坏；原始会话未修改。');
      }
      this.position += length;
    }
  }
  get size() { return this.order.length; }
  put(item: AgentItem) {
    if (this.closing) return Promise.reject(Error('历史存储已关闭。'));
    const signature = createHash('sha256').update(JSON.stringify(item)).digest('hex');
    const bytes = Buffer.from(JSON.stringify({ projection: 'junction.claude-context/1', item }) + '\n');
    this.queue = this.queue.then(async () => {
      if (this.index.get(item.id)?.signature === signature) return;
      await this.handle.writeFile(bytes);
      if (!this.index.has(item.id)) this.order.push(item.id);
      this.index.set(item.id, { offset: this.position, length: bytes.length, signature }); this.position += bytes.length;
    });
    return this.queue;
  }
  async item(id: string) {
    await this.queue;
    const where = this.index.get(id); if (!where) throw Error('未找到此条历史记录。');
    const bytes = Buffer.alloc(where.length);
    let read = 0;
    while (read < bytes.length) {
      const result = await this.handle.read(bytes, read, bytes.length - read, where.offset + read);
      if (!result.bytesRead) throw Error('历史记录未完整读取，请重试。');
      read += result.bytesRead;
    }
    return JSON.parse(bytes.toString()).item as AgentItem;
  }
  async history(cursor: string | null = null, limit = 48) {
    limit = historyPageSize(limit);
    await this.queue;
    const end = cursor == null ? this.order.length : Number(cursor);
    if (!Number.isSafeInteger(end) || end < 0 || end > this.order.length) throw Error('无效的历史位置。');
    const start = Math.max(0, end - limit);
    return { items: await Promise.all(this.order.slice(start, end).map(id => this.item(id))), cursor: start ? String(start) : null };
  }
  async close() { this.closing = true; try { await this.queue; } finally { await this.handle?.close(); } }
}
