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

// Animate only the card's height, with a fixed short duration even for a long
// result. The transcript keeps the heading anchored while layout changes.
export function animateTranscriptDisclosure(details, row, fill) {
  const summary = details.querySelector('summary');
  let animation = null, expanded = details.open;
  summary.addEventListener('click', event => {
    if (event.defaultPrevented || event.target.closest('a,button,input,select,textarea')) return;
    event.preventDefault();
    const from = details.getBoundingClientRect().height;
    expanded = !(animation ? expanded : details.open);
    row.open = expanded;
    animation?.cancel(); animation = null;
    // Keep the native body available during closing; commit the closed state
    // after the effect, so keyboard focus and the native toggle remain usable.
    details.open = true; fill();
    const to = expanded ? details.getBoundingClientRect().height : summary.getBoundingClientRect().height
      + details.offsetHeight - details.clientHeight;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches || Math.abs(to - from) < 1) {
      details.open = expanded; return;
    }
    animation = details.animate([{ height: from + 'px' }, { height: to + 'px' }],
      { duration: 140, easing: 'cubic-bezier(.2, .8, .2, 1)', fill: 'both' });
    animation.id = 'transcript-disclosure';
    const current = animation;
    current.onfinish = () => {
      if (animation !== current) return;
      details.open = expanded; animation = null; current.cancel();
      // The last animation frame may already have the final height, so a
      // ResizeObserver alone cannot reliably release retained reading space.
      details.dispatchEvent(new Event('disclosureend', { bubbles: true }));
    };
  });
  details.addEventListener('toggle', () => {
    if (!animation) { expanded = details.open; row.open = expanded; }
    if (details.open) fill();
  });
}
