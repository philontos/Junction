// Tool and reasoning rows share one bounded header and one scrollable body.
export function transcriptSummary(title, preview = "", status = "", tone = "") {
  const summary = document.createElement("summary"); summary.className = "rd-summary";
  for (const [className, text] of [["rd-caret", "▶"], ["rd-tname", title], ["rd-targ", preview], ["rd-tstatus " + tone, status]]) {
    const span = document.createElement("span"); span.className = className; span.textContent = text;
    if (className === "rd-caret") span.setAttribute("aria-hidden", "true");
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
  if (row.contentScrollTop) requestAnimationFrame(() => {
    if (body.isConnected) body.scrollTop = row.contentScrollTop;
  });
  return body;
}
