// Shared by the portal, login transitions and workbench. Load before styles so
// the first paint uses the incoming theme, even across cloud/loopback origins.
// Colors live in design/tokens.css; Theme.onChange also re-skins the xterm canvases.

(function () {
  const KEY = "theme";
  const DEFAULT = "dark";
  let initialized = false;
  let memoryTheme = null;
  let chromePixel = null;
  const valid = value => value === "light" || value === "dark";

  function current() {
    return document.documentElement.dataset.theme === "light" ? "light" : "dark";
  }

  // Browser chrome sits outside our backdrop. Give it the same opaque, composited
  // color as the page edge, including while a header menu is open.
  function applyChrome() {
    const m = document.querySelector('meta[name="theme-color"]');
    let background = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
    if (!m || !background) return;
    const backdrop = [...document.querySelectorAll('header details[open] > .header-menu-backdrop')]
      .find(element => element.getClientRects().length);
    const confirmation = document.querySelector('dialog.confirmation-dialog[open]');
    if (backdrop || confirmation) {
      if (!chromePixel) {
        const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
        chromePixel = canvas.getContext('2d', { willReadFrequently: true });
      }
      if (chromePixel) {
        chromePixel.clearRect(0, 0, 1, 1);
        chromePixel.fillStyle = background; chromePixel.fillRect(0, 0, 1, 1);
        chromePixel.fillStyle = getComputedStyle(document.querySelector('body > header')).backgroundColor;
        chromePixel.fillRect(0, 0, 1, 1);
        chromePixel.fillStyle = confirmation ? getComputedStyle(confirmation, '::backdrop').backgroundColor : getComputedStyle(backdrop).backgroundColor;
        chromePixel.fillRect(0, 0, 1, 1);
        background = '#' + [...chromePixel.getImageData(0, 0, 1, 1).data].slice(0, 3)
          .map(value => value.toString(16).padStart(2, '0')).join('');
      }
    }
    if (m.content !== background) m.content = background;
  }

  function apply(next) {
    const changed = next !== current();
    document.documentElement.dataset.theme = next;
    applyChrome();
    refreshLinks();
    if (changed && typeof Theme.onChange === "function") Theme.onChange(next);
  }

  function set(next) {
    if (!valid(next)) return;
    try { localStorage.setItem(KEY, next); memoryTheme = null; } catch (_) { memoryTheme = next; }
    apply(next);
  }

  function toggle() { set(current() === "light" ? "dark" : "light"); }

  function savedTheme() {
    if (memoryTheme) return memoryTheme;
    try {
      const saved = localStorage.getItem(KEY);
      return valid(saved) ? saved : DEFAULT;
    } catch (_) { return current(); }
  }

  // Carry only a display preference. Keep login codes, confirmation nonces and
  // task selections intact; none of these URLs grant additional permissions.
  function url(target) {
    const next = new URL(target, location.href);
    const fragment = new URLSearchParams(next.hash.slice(1));
    fragment.set(KEY, current());
    next.hash = fragment.toString();
    return next.href;
  }

  function refreshLinks() {
    for (const link of document.querySelectorAll("a[data-theme-link][href]")) link.href = url(link.href);
  }

  function init() {
    if (initialized) return;
    initialized = true;
    const fragment = new URLSearchParams(location.hash.slice(1));
    const incoming = fragment.get(KEY);
    if (fragment.has(KEY)) {
      fragment.delete(KEY);
      const remaining = fragment.toString();
      history.replaceState(history.state, "", location.pathname + location.search + (remaining ? "#" + remaining : ""));
    }
    if (valid(incoming)) set(incoming);
    else apply(savedTheme());
  }

  const Theme = {
    set,
    toggle,
    init,
    url,
    syncChrome: applyChrome,
    onChange: null, // app sets this to re-skin terminals on switch
    get theme() { return current(); },
  };
  window.Theme = Theme;
  init();
  document.addEventListener("DOMContentLoaded", refreshLinks);
  document.addEventListener("DOMContentLoaded", applyChrome);
  // Include new-tab and context-menu navigation, including dynamically added
  // device links, without intercepting the browser's normal navigation.
  for (const event of ["click", "auxclick", "contextmenu"]) document.addEventListener(event, e => {
    const link = e.target.closest?.("a[data-theme-link][href]");
    if (link) link.href = url(link.href);
  }, true);
  window.addEventListener("storage", event => {
    try { if (event.storageArea !== localStorage) return; } catch (_) { return; }
    if (event.key === KEY || event.key === null) { memoryTheme = null; apply(savedTheme()); }
  });
  window.addEventListener("pageshow", () => apply(savedTheme()));
})();
