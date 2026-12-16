// Transient, app-wide user feedback: toast notifications + the global loading
// overlay. The portal shares notifications without requiring workbench markup.
import { $ } from "./dom.js";

// ---- toast ----
export function toast(msg, type = "info", ms = 3500) {
  const el = document.createElement("div");
  el.className = "toast " + type;
  el.textContent = msg;
  let container = $("toasts");
  if (!container) {
    container = document.createElement('div'); container.id = 'toasts';
    container.setAttribute('role', 'status'); container.setAttribute('aria-live', 'polite');
    document.body.append(container);
  }
  container.appendChild(el);
  let closed = false;
  const close = () => { if (closed) return; closed = true; clearTimeout(timer); el.classList.add("out"); setTimeout(() => el.remove(), 250); };
  el.addEventListener("click", close);
  const timer = setTimeout(close, ms);
  return close;
}

// ---- global loading overlay ----
export function showLoading(text) {
  const loading = $("loading");
  $("loading-text").textContent = text || t("loading.default");
  loading.oncancel = event => event.preventDefault();
  loading.onkeydown = event => event.stopPropagation();
  loading.classList.add("on");
  if (!loading.open) loading.showModal();
}
export function hideLoading() { const loading = $("loading"); loading.close(); loading.classList.remove("on"); }
