import { test } from "node:test";
import assert from "node:assert/strict";
import { readTranscriptTail } from "./transcript-tail.js";

test("bounded history pages preserve multibyte text and retry incomplete JSONL records", async () => {
  let bytes = Buffer.from((JSON.stringify({ text: "你好😀" }) + "\n").repeat(30000) + '{"partial":"中');
  const requests: number[] = [];
  const read = async (_file: string, offset: number, length: number) => {
    requests.push(length); return { bytes: bytes.subarray(offset, offset + length), size: bytes.length };
  };
  let cursor = 0, lines = 0;
  for (;;) {
    const page = (await readTranscriptTail(read, "fixture", cursor))!;
    lines += page.text.split("\n").filter(Boolean).length;
    assert.ok(!page.text.includes("�"));
    cursor = page.cursor;
    if (!page.more) break;
  }
  assert.equal(lines, 30000);
  assert.ok(requests.every(length => length <= 256 * 1024));
  const partial = (await readTranscriptTail(read, "fixture", cursor))!;
  assert.equal(partial.text, ""); assert.equal(partial.more, false);
  bytes = Buffer.concat([bytes, Buffer.from('文"}\n')]);
  assert.equal((await readTranscriptTail(read, "fixture", cursor))!.text, '{"partial":"中文"}\n');
});

test("rotation resets the cursor; a long complete record grows only its own window", async () => {
  const bytes = Buffer.from(JSON.stringify({ text: "x".repeat(300000) }) + "\n");
  const requests: number[] = [];
  const result = (await readTranscriptTail(async (_file, offset, length) => {
    requests.push(length); return { bytes: bytes.subarray(offset, offset + length), size: bytes.length };
  }, "fixture", 1000000))!;
  assert.equal(result.start, 0); assert.equal(result.cursor, bytes.length);
  assert.equal(JSON.parse(result.text).text.length, 300000);
  assert.ok(Math.max(...requests) <= 512 * 1024);
});
