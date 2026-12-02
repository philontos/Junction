import { readCodexMenu, projectCodexMenu } from "./codex-menu.js";

export function readTerminalMenu(agent, term) {
  return agent === "codex" ? readCodexMenu(term) : null;
}

export function projectTerminalMenu(menu, selected) {
  return menu.provider === "codex" ? projectCodexMenu(menu, selected) : null;
}
