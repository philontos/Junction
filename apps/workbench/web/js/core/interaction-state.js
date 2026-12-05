// Command-backed interactions resolve asynchronously, so the card has to show
// where an answer is between "sent" and "applied". Short labels fit the
// reserved status slot without moving the prompt or its actions.
export const interactionStatus = state => ({
  pending: "发送中",
  delivered: "已送达",
  failed: "未发送",
  unknown: "待确认",
}[state] || "");

// Only transport states get an indicator; idle and superseded stay neutral.
export const interactionTone = state =>
  ["pending", "delivered", "failed", "unknown"].includes(state) ? state : "";
