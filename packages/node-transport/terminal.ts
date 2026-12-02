// Opt-in framing; an old browser/node continues to use the raw /pty stream.
export const TERMINAL_PROTOCOL = "junction-terminal/1";
export const INPUT_LIMIT = 256 * 1024;
export const OUTPUT_HIGH = 128 * 1024;
export const OUTPUT_LOW = 32 * 1024;

export type InputCommand = { id: string; kind: "input" | "submit" | "complete"; text: string };
export type Receipt = { type: "receipt"; id: string; state: "pending" | "delivered" | "failed" | "unknown" };

export function inputCommand(value: any): InputCommand | null {
  return value && typeof value.id === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(value.id)
    && (value.kind === "input" || value.kind === "submit" || value.kind === "complete")
    && typeof value.text === "string" && Buffer.byteLength(value.text) <= INPUT_LIMIT
    ? { id: value.id, kind: value.kind, text: value.text } : null;
}
