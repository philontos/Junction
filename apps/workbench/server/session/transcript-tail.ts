type ReadRange = (file: string, offset: number, length: number) => Promise<{ bytes: Buffer; size: number } | null>;
const WINDOW = 256 * 1024, MAX_LINE = 64 * 1024 * 1024;

// Read complete UTF-8 JSONL lines without loading the entire unread history or
// spawning wc/tail for each live update. A single oversized line can grow the
// window; incomplete lines are retried later and never advance the cursor.
export async function readTranscriptTail(read: ReadRange, file: string, since: number) {
  let from = since, length = WINDOW;
  for (;;) {
    const chunk = await read(file, from, length);
    if (!chunk) return null;
    if (from > chunk.size) { from = 0; continue; }
    const last = chunk.bytes.lastIndexOf(10);
    if (last >= 0) return {
      text: chunk.bytes.subarray(0, last + 1).toString("utf8"), start: from, cursor: from + last + 1,
      more: from + chunk.bytes.length < chunk.size,
    };
    if (from + chunk.bytes.length >= chunk.size) return { text: "", start: from, cursor: from, more: false };
    if (length >= MAX_LINE) throw new Error("Transcript line exceeds the bounded reader limit");
    length *= 2;
  }
}
