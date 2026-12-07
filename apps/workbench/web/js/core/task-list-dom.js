// Polling changes status, titles and membership. Keep existing groups/cards in
// place so an unrelated update does not restart selection/hover animations.
const key = node => {
  if (node.nodeType !== 1) return null;
  for (const name of ['data-list-key', 'data-pane', 'data-id', 'data-pending', 'id']) {
    if (node.hasAttribute(name)) return `${node.nodeName}:${name}:${node.getAttribute(name)}`;
  }
  return null;
};

function patch(node, next) {
  if (node.nodeType !== 1) {
    if (node.nodeValue !== next.nodeValue) node.nodeValue = next.nodeValue;
    return;
  }
  // Selection belongs to navigation; the generated list markup omits it.
  if (node.matches('.task.selected')) next.classList.add('selected');
  if (node.matches('details[open]')) next.setAttribute('open', '');
  for (const attr of [...node.attributes]) if (!next.hasAttribute(attr.name)) node.removeAttribute(attr.name);
  for (const attr of next.attributes) if (node.getAttribute(attr.name) !== attr.value) node.setAttribute(attr.name, attr.value);
  reconcile(node, next);
}

function reconcile(parent, next) {
  const old = [...parent.childNodes], used = new Set();
  const keyed = new Map(old.filter(node => key(node)).map(node => [key(node), node]));
  for (const [index, desired] of [...next.childNodes].entries()) {
    const id = key(desired);
    const existing = id ? keyed.get(id) : old.find(node => !used.has(node) && !key(node) && node.nodeName === desired.nodeName);
    const node = existing || desired;
    if (existing) { used.add(existing); patch(existing, desired); }
    if (parent.childNodes[index] !== node) parent.insertBefore(node, parent.childNodes[index] || null);
  }
  for (const node of old) if (!used.has(node)) node.remove();
}

export function patchTaskList(list, html) {
  const template = list.ownerDocument.createElement('template');
  template.innerHTML = html;
  reconcile(list, template.content);
}
