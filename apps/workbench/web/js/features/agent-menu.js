import { button, element } from "./agent-content.js";

// This menu only changes local focus/selection. Its owner executes an operation
// after an explicit choice, using the same async command channel as the composer.
export function createAgentMenu(host, field) {
  const node = element("div", "ag-menu"); node.hidden = true; node.setAttribute("role", "listbox"); host.append(node);
  let options = [], selected = 0, choose = null, buttons = [], mode = "";
  function highlight() {
    buttons.forEach((button, index) => { button.classList.toggle("on", index === selected); button.setAttribute("aria-selected", String(index === selected)); });
    buttons[selected]?.scrollIntoView({ block: "nearest" });
  }
  function hide() { node.hidden = true; mode = ""; field.removeAttribute("aria-expanded"); }
  function show(title, values, onChoose, kind, empty = "没有匹配的指令。/help 查看已接入的能力。") {
    options = values; choose = onChoose; selected = 0; mode = kind; node.replaceChildren(element("div", "ag-menu-title", title));
    buttons = options.map((option, index) => {
      const control = button("", () => { hide(); onChoose(option); });
      control.setAttribute("role", "option"); control.append(element("strong", "", option.label));
      if (option.description) control.append(element("span", "", option.description));
      control.addEventListener("pointerdown", event => event.preventDefault());
      control.addEventListener("pointermove", () => { selected = index; highlight(); });
      node.append(control); return control;
    });
    if (!options.length) node.append(element("div", "ag-menu-title", empty));
    node.hidden = false; field.setAttribute("aria-expanded", "true"); highlight();
  }
  return { show, hide, contains: target => node.contains(target), get mode() { return mode; }, get visible() { return !node.hidden; },
    key(event) {
      if (node.hidden) return false;
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); hide(); return true; }
      if (["ArrowDown", "ArrowUp"].includes(event.key)) {
        event.preventDefault(); selected = (selected + (event.key === "ArrowDown" ? 1 : -1) + options.length) % Math.max(1, options.length); highlight(); return true;
      }
      if ((event.key === "Enter" && !event.shiftKey) || (event.key === "Tab" && !event.shiftKey)) {
        event.preventDefault(); const value = options[selected], callback = choose; hide(); if (value) callback(value); return true;
      }
      return false;
    },
  };
}
