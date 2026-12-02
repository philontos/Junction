import { OUTPUT_HIGH, OUTPUT_LOW } from "../../../../packages/node-transport/terminal.js";

// Credit is measured in UTF-16 code units on BOTH sides. It acknowledges xterm
// parsing, not receipt by a TCP/WS buffer. Output/ANSI bytes are never discarded.
export class TerminalOutput {
  private sent = 0;
  private parsed = 0;
  private paused = false;
  constructor(private send: (frame: object) => void, private pause: () => void, private resume: () => void) {}
  write(data: string) {
    this.sent += data.length;
    this.send({ type: "output", data, through: this.sent });
    if (!this.paused && this.sent - this.parsed >= OUTPUT_HIGH) { this.paused = true; this.pause(); }
  }
  acknowledge(through: number) {
    if (!Number.isSafeInteger(through) || through < this.parsed || through > this.sent) return false;
    this.parsed = through;
    if (this.paused && this.sent - this.parsed <= OUTPUT_LOW) { this.paused = false; this.resume(); }
    return true;
  }
}
