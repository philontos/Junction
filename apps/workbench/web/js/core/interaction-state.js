// Command-backed interactions resolve asynchronously, so the card has to show
// where an answer is between "sent" and "applied". Labels stay at three
// characters: the status rail is a fixed-width slot, and longer text would
// either ellipsize or reflow the action row under the user's finger.
export const interactionStatus = state => ({
  pending: "发送中",
  delivered: "已送达",
  failed: "未发送",
  unknown: "待确认",
}[state] || "");

// Only these four states may repaint the card border. Anything else (idle,
// superseded, a missing command) leaves the neutral border untouched.
export const interactionTone = state =>
  ["pending", "delivered", "failed", "unknown"].includes(state) ? state : "";
