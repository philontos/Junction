// Optimistic navigation is a disposable visual projection. Input is still sent
// exactly once by terminal-channel; this state machine never sends or replays it.
export function createMenuState({ draw, clear, schedule = setTimeout, cancel = clearTimeout }) {
  let menu = null, target = null, version = 0, inputVersion = 0, timer = null;
  const pending = new Set();
  function reset() {
    cancel(timer); timer = null; target = null; pending.clear(); clear();
  }
  function reconcile() {
    if (target === null || !menu) return;
    if (!pending.size && version > inputVersion && menu.selected === target) reset();
    else draw(menu, target);
  }
  return {
    update(next) {
      version++;
      if (!next || next.id !== menu?.id) reset();
      menu = next; reconcile();
    },
    receipt(result) {
      if (result.state === "pending") {
        const delta = result.kind === "input" && ({ "\x1b[A": -1, "\x1b[B": 1, "\x1bOA": -1, "\x1bOB": 1 })[result.text];
        if (delta && menu) {
          target = ((target ?? menu.selected) + delta + menu.items.length) % menu.items.length;
          inputVersion = version; pending.add(result.id);
          cancel(timer); timer = schedule(reset, 10000);
          draw(menu, target);
        } else if (target !== null && result.kind === "input" && result.text === "\r") {
          // Keep the last pointed-to item visible while Enter is in flight.
          pending.add(result.id);
        } else reset();
      } else if (pending.has(result.id)) {
        if (result.state === "failed" || result.state === "unknown") reset();
        else if (result.state === "delivered") { pending.delete(result.id); reconcile(); }
      }
    },
    reset,
    dispose: reset,
  };
}
