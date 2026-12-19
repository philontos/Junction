// Long-press activates sorting; a swipe before the hold scrolls the strip.
// Both horizontal gestures have one owner, so a preceding compositor fling
// cannot cancel a newly picked-up tab. The actual buttons never move during a drag, preserving touch
// pointer capture and focus. A ghost and transforms preview the destination.
export function createAgentTabReorder({ tabs, commit, settled, announce }) {
  let press = null, timer, frame, flingFrame, suppressClickUntil = 0;
  const buttons = () => [...tabs.querySelectorAll('.agent-tab')];

  function clean() {
    const active = !!(press?.drag || press?.swiping);
    clearTimeout(timer); cancelAnimationFrame(frame);
    if (press) {
      const old = press; press = null;
      old.ghost?.remove();
      for (const button of buttons()) {
        button.classList.remove('is-drag-source');
        button.style.transform = ''; button.style.transition = '';
      }
      try { old.source.releasePointerCapture(old.pointer); } catch {}
    }
    tabs.classList.remove('is-reordering');
    if (active) suppressClickUntil = Date.now() + 600;
  }
  function cancel() { clean(); settled(); }
  function fling(velocity) {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let last = performance.now(), elapsed = 0;
    velocity = Math.max(-2, Math.min(2, velocity));
    const tick = now => {
      const dt = Math.min(32, now - last); last = now; elapsed += dt;
      const before = tabs.scrollLeft; tabs.scrollLeft += velocity * dt;
      velocity *= .9 ** (dt / 16);
      if (elapsed < 800 && Math.abs(velocity) > .04 && tabs.scrollLeft !== before) flingFrame = requestAnimationFrame(tick);
    };
    flingFrame = requestAnimationFrame(tick);
  }
  function render() {
    if (!press?.drag) return;
    const r = tabs.getBoundingClientRect(), x = press.x - r.left + tabs.scrollLeft;
    const others = press.items.filter(item => item.id !== press.id);
    let at = others.findIndex(item => x < item.left + item.width / 2);
    if (at < 0) at = others.length;
    const order = [...others]; order.splice(at, 0, press.items.find(item => item.id === press.id));
    press.order = order.map(item => item.id);
    let left = 0;
    for (const item of order) {
      item.button.style.transform = `translateX(${left - item.left}px)`;
      left += item.width + press.gap;
    }
    press.ghost.style.left = `${press.x - press.grab}px`;
    press.ghost.style.top = `${r.top}px`;
  }
  function scroll() {
    if (!press?.drag) return;
    const r = tabs.getBoundingClientRect(), edge = 28;
    const delta = press.x < r.left + edge ? -Math.min(9, (r.left + edge - press.x) / 3) : press.x > r.right - edge ? Math.min(9, (press.x - r.right + edge) / 3) : 0;
    if (delta) { tabs.scrollLeft += delta; render(); }
    frame = requestAnimationFrame(scroll);
  }
  function begin() {
    if (!press?.source.isConnected) return cancel();
    const r = tabs.getBoundingClientRect(), sourceRect = press.source.getBoundingClientRect();
    press.items = buttons().map(button => ({ id:Number(button.dataset.agent), button, left:button.getBoundingClientRect().left - r.left + tabs.scrollLeft, width:button.getBoundingClientRect().width }));
    press.gap = parseFloat(getComputedStyle(tabs).columnGap) || 0;
    press.grab = press.x - sourceRect.left;
    press.ghost = press.source.cloneNode(true); press.ghost.classList.add('agent-tab-ghost');
    press.ghost.tabIndex = -1; press.ghost.inert = true; press.ghost.setAttribute('aria-hidden', 'true');
    Object.assign(press.ghost.style, { width:`${sourceRect.width}px`, height:`${sourceRect.height}px` });
    document.body.append(press.ghost);
    press.drag = true; tabs.classList.add('is-reordering'); press.source.classList.add('is-drag-source');
    try { press.source.setPointerCapture(press.pointer); } catch {}
    announce('dragging'); render(); frame = requestAnimationFrame(scroll);
  }
  tabs.addEventListener('pointerdown', event => {
    cancelAnimationFrame(flingFrame);
    if (press) { if (event.pointerId !== press.pointer) cancel(); return; }
    if (event.button !== 0 || !event.isPrimary || buttons().length < 2) return;
    const button = event.target.closest('.agent-tab'), source = button || tabs;
    if (!button && event.pointerType !== 'touch') return;
    suppressClickUntil = 0;
    press = { source, id:Number(source.dataset.agent), pointer:event.pointerId, touch:event.pointerType === 'touch', x:event.clientX, y:event.clientY, startX:event.clientX, startY:event.clientY, drag:false,
      scroll:tabs.scrollLeft, lastScroll:tabs.scrollLeft, lastMove:performance.now(), velocity:0 };
    if (button) timer = setTimeout(begin, 420);
  });
  window.addEventListener('pointermove', event => {
    if (!press || event.pointerId !== press.pointer) return;
    press.x = event.clientX; press.y = event.clientY;
    if (!press.drag) {
      const dx = press.x - press.startX, dy = press.y - press.startY;
      if (!press.swiping && Math.hypot(dx, dy) > 8) {
        if (!press.touch || Math.abs(dy) > Math.abs(dx)) return cancel();
        clearTimeout(timer); press.swiping = true;
      }
      if (press.swiping) {
        event.preventDefault();
        tabs.scrollLeft = press.scroll - dx;
        const now = performance.now();
        press.velocity = (tabs.scrollLeft - press.lastScroll) / Math.max(1, now - press.lastMove);
        press.lastMove = now; press.lastScroll = tabs.scrollLeft;
      }
      return;
    }
    event.preventDefault(); render();
  });
  window.addEventListener('pointerup', event => {
    if (!press || event.pointerId !== press.pointer) return;
    const r = tabs.getBoundingClientRect(), ids = press.order;
    const velocity = press.swiping && performance.now() - press.lastMove < 100 ? press.velocity : 0;
    const save = press.drag && event.clientY >= r.top - 60 && event.clientY <= r.bottom + 60;
    clean();
    if (save) commit(ids); else settled();
    if (velocity) fling(velocity);
  });
  window.addEventListener('pointercancel', event => { if (press?.pointer === event.pointerId) cancel(); });
  tabs.addEventListener('lostpointercapture', () => { if (press?.drag) cancel(); });
  tabs.addEventListener('touchmove', event => { if ((press?.drag || press?.swiping) && event.cancelable) event.preventDefault(); }, { passive:false });
  tabs.addEventListener('touchstart', event => { if (event.touches.length > 1 && press) cancel(); }, { passive:true });
  tabs.addEventListener('contextmenu', event => { if (press) event.preventDefault(); });
  tabs.addEventListener('click', event => { if (Date.now() < suppressClickUntil) { event.preventDefault(); event.stopImmediatePropagation(); } }, true);
  document.addEventListener('keydown', event => { if (press?.drag && event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); cancel(); } }, true);
  window.addEventListener('blur', () => { cancelAnimationFrame(flingFrame); if (press) cancel(); });
  window.addEventListener('resize', () => { cancelAnimationFrame(flingFrame); if (press) cancel(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) { cancelAnimationFrame(flingFrame); if (press) cancel(); } });
  return { get busy() { return !!press; }, cancel() { cancelAnimationFrame(flingFrame); clean(); } };
}
