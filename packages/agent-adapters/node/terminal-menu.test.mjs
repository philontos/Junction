import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { readTerminalMenu, projectTerminalMenu } from "./browser/terminal-menu.js";

const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/codex-menus-0.157.1.json", import.meta.url)));
function terminal(name) {
  const rows = fixture.frames[name].map(runs => runs.flatMap(([text, flags]) => Array.from(text, char => ({
    getChars: () => char, getWidth: () => 1,
    getFgColor: () => -1, getBgColor: () => -1,
    isFgRGB: () => false, isBgRGB: () => false, isFgPalette: () => false, isBgPalette: () => false,
    isBold: () => !!(flags & 1), isDim: () => !!(flags & 2), isInverse: () => !!(flags & 4),
    isItalic: () => false, isUnderline: () => false,
  }))));
  const lines = rows.map(row => ({ getCell: x => row[x], translateToString: () => row.map(c => c.getChars()).join("").trimEnd() }));
  return { cols: fixture.cols, rows: lines.length, buffer: { active: { baseY: 0, viewportY: 0, getLine: y => lines[y] } } };
}

test("real Codex model and reasoning screens provide stable menu identity and selection", () => {
  const first = readTerminalMenu("codex", terminal("model"));
  const second = readTerminalMenu("codex", terminal("model-down"));
  const third = readTerminalMenu("codex", terminal("model-down2"));
  const effort = readTerminalMenu("codex", terminal("effort"));
  assert.equal(first.items.length, 7);
  assert.deepEqual([first.selected, second.selected, third.selected], [0, 1, 2]);
  assert.equal(first.id, second.id); assert.equal(second.id, third.id);
  assert.notEqual(first.id, effort.id); assert.ok(effort.items.length >= 3);
});

test("local menu projection matches the next native Codex frame without changing the source", () => {
  const original = readTerminalMenu("codex", terminal("model"));
  const second = readTerminalMenu("codex", terminal("model-down"));
  const before = JSON.stringify(original);
  const predicted = projectTerminalMenu(original, 1);
  // Compare every visible glyph and its emphasis to the independently captured
  // remote frame. Attributes on empty cells have no visible text semantics.
  const visible = rows => rows.map(row => row.map(c => c.text.trim() ? [c.text, c.bold, c.dim, c.inverse] : [" "]));
  assert.deepEqual(visible(predicted), visible(second.rows));
  assert.equal(JSON.stringify(original), before);
});

test("unsupported agents, scrollback, plain quoted text and incomplete menus stay native", () => {
  assert.equal(readTerminalMenu("claude", terminal("model")), null);
  const scrolled = terminal("model"); scrolled.buffer.active.viewportY = 1;
  assert.equal(readTerminalMenu("codex", scrolled), null);
  const cropped = terminal("model"); cropped.rows--;
  assert.equal(readTerminalMenu("codex", cropped), null);
  const quoted = terminal("model"), get = quoted.buffer.active.getLine;
  quoted.buffer.active.getLine = y => {
    const line = get(y);
    return { ...line, getCell: x => ({ ...line.getCell(x), isBold: () => false, isInverse: () => false }) };
  };
  assert.equal(readTerminalMenu("codex", quoted), null);
});
