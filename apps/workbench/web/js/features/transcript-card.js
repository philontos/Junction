// Tool and reasoning rows share one bounded header and one scrollable body.
export function transcriptSummary(title, preview = "", status = "", tone = "") {
  const summary = document.createElement("summary"); summary.className = "rd-summary";
  for (const [className, text] of [["rd-caret", ""], ["rd-tname", title], ["rd-targ", preview], ["rd-tstatus " + tone, status]]) {
    const span = document.createElement("span"); span.className = className; span.textContent = text;
    if (className === "rd-caret") span.setAttribute("aria-hidden", "true");
    else if (className.startsWith("rd-tstatus") && (text === "✓" || text === "✗")) {
      span.textContent = "";
      const icon = document.createElement("span"); icon.className = "j-icon";
      icon.dataset.icon = text === "✓" ? "check" : "close"; icon.setAttribute("aria-hidden", "true");
      span.setAttribute("role", "img");
      span.setAttribute("aria-label", text === "✓" ? "成功 / Succeeded" : "失败 / Failed");
      span.title = span.getAttribute("aria-label"); span.append(icon);
    }
    else span.title = text;
    summary.append(span);
  }
  return summary;
}

export function transcriptBody(row) {
  const body = document.createElement("div"); body.className = "rd-blk-content";
  body.tabIndex = 0;
  body.addEventListener("scroll", () => { row.contentScrollTop = body.scrollTop; }, { passive: true });
  // A streamed item is re-rendered as its version changes. Keep the reader's
  // position inside its output instead of returning to the first line each time.
  if (row.contentScrollTop) {
    // Restore once mounted and laid out, before paint. A next-frame callback
    // briefly flashed the beginning of long output on every streamed update.
    const restore = new ResizeObserver(() => {
      if (body.isConnected) body.scrollTop = row.contentScrollTop;
      restore.disconnect();
    });
    restore.observe(body);
  }
  return body;
}
