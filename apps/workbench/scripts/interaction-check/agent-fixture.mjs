// Deterministic protocol peer. No model, user log, filesystem task or tmux runs.
export function createAgentFixture(tasks, latency, writes) {
  const sessions = new Map(), clients = new Map(), historyRequests = [], statusRequests = [], connections = []; let drop = false, failHistory = false, failStatus = false, modelsDelay = 0;
  const heldCommands = new Set();
  const models = ["model-a", "model-b"].map(id => ({ id, name: id, description: "Fixture model", efforts: ["low", "high"], defaultEffort: "low" }));
  const commands = ["model", "status", "compact", "review", "stop", "help", "btw"].map(name => ({ name, description: name + " fixture", kind: name === "stop" ? "interrupt" : name === "btw" ? "side" : name }));
  function session(id, side = false) {
    if (!sessions.has(id)) sessions.set(id, {
      state: { threadId: "thread-" + id, model: "model-a", effort: "low", status: "idle", turnId: null },
      items: Array.from({ length: side ? 0 : 5000 }, (_, i) => ({ id: "item-" + i, turnId: "turn-" + i,
        kind: i % 5 ? "assistant" : "user", nativeType: "fixture", text: `Message ${i}: 本地输入、滚动、框选和菜单。` + "Browser-owned interaction. ".repeat(8) })),
      interactions: new Map(), receipts: new Map(), selection: null,
    });
    return sessions.get(id);
  }
  const preview = item => ({ ...item, text: item.text.slice(0, 16000), textLength: item.text.length,
    detail: item.detail?.slice(0, 16000), detailLength: item.detail?.length || 0 });
  function broadcast(id, frame) { for (const client of clients.get(id) || []) client.send(frame); }
  return {
    historyRequests, statusRequests, connections,
    state(id, patch, silent = false) { const s = session(id); s.state = { ...s.state, ...patch }; if (!silent) broadcast(id, { type: 'state', state: s.state }); },
    failStatus() { failStatus = true; },
    offline(id, message) { broadcast(id, { type: 'offline', message }); },
    holdCommands(...operations) { operations.forEach(operation => heldCommands.add(operation)); },
    receipt(id, commandId, state, error) {
      const receipt = { type: "receipt", id: commandId, state, ...(error ? { error } : {}) };
      session(id).receipts.set(commandId, receipt); broadcast(id, receipt);
    },
    resolveInteraction(id, interactionId) { session(id).interactions.delete(interactionId); broadcast(id, { type: "resolved", id: interactionId }); },
    delayModels(ms) { modelsDelay = ms; },
    disconnect(id) { for (const client of clients.get(id) || []) client.ws.terminate(); },
    replaceHistory(id, items) { session(id).items = items; },
    failHistory() { failHistory = true; },
    connect(ws, query) {
      const parentId = tasks.find(t => t.session === query.get("session"))?.id, sideId = query.get("side");
      if (sideId && session(parentId).side?.id !== sideId) { ws.close(1008, "unknown side"); return; }
      const id = sideId ? session(parentId).side.key : parentId, s = session(id);
      const connection = { id, opened: Date.now(), closed: null }; connections.push(connection);
      const send = frame => { const timer = setTimeout(() => { if (ws.readyState === 1) ws.send(JSON.stringify(frame)); }, latency / 2); timer.unref(); };
      const client = { ws, send }; if (!clients.has(id)) clients.set(id, new Set()); clients.get(id).add(client);
      send({ type: "hello", protocol: "junction-agent/1" });
      send({ type: "ready", state: s.state, models: modelsDelay ? [] : models, modelsLoading: !!modelsDelay, commands: commands.filter(command => (!sideId || command.kind !== "side") && (tasks.find(t => t.id === parentId)?.agent !== "claude" || !["side", "review"].includes(command.kind))), selection: s.selection, interactions: [...s.interactions.values()] });
      if (modelsDelay) setTimeout(() => send({ type: "selection", selection: s.selection, models, modelsLoading: false }), modelsDelay).unref();
      ws.on("close", () => { connection.closed = Date.now(); clients.get(id).delete(client); });
      ws.on("message", raw => {
        const frame = JSON.parse(String(raw));
        const timer = setTimeout(() => {
          if (ws.readyState !== 1) return;
          if (frame.type === "status") for (const operation of frame.ids) send(s.receipts.get(operation) || { type: "receipt", id: operation, state: "unknown" });
          if (frame.type === "request") {
            let result;
            if (frame.operation === "history") {
              historyRequests.push({ id, cursor: frame.args.cursor, limit: frame.args.limit, at: Date.now() });
              if (failHistory) { failHistory = false; send({ type: "response", id: frame.id, error: "历史读取失败，请重试" }); return; }
              const end = frame.args.cursor == null ? s.items.length : Number(frame.args.cursor), start = Math.max(0, end - (frame.args.limit || 48));
              result = { items: s.items.slice(start, end).map(preview), cursor: start ? String(start) : null };
            } else if (frame.operation === "models") {
              setTimeout(() => send({ type: "response", id: frame.id, result: { models, selection: s.selection } }), Math.max(0, connection.opened + modelsDelay - Date.now())).unref(); return;
            } else if (frame.operation === "status") {
              statusRequests.push({ id, at: Date.now(), args: frame.args });
              if (failStatus) { failStatus = false; send({ type: 'response', id: frame.id, error: 'Fixture status unavailable' }); return; }
              result = { ...s.state, agent: "Codex", cwd: "/fixture/task-" + id, nextModel: s.selection, usage: s.usage || null,
                ...(frame.args?.quota && s.quota ? { quota: s.quota } : {}) };
            }
            else if (frame.operation === "detail") {
              const item = s.items.find(item => item.id === frame.args.id), text = item?.[frame.args.field] || "";
              result = { text: text.slice(frame.args.offset, frame.args.offset + 64000), total: text.length, offset: frame.args.offset };
            }
            send({ type: "response", id: frame.id, result });
          }
          if (frame.type === "command") {
            if (s.receipts.has(frame.id)) { send(s.receipts.get(frame.id)); return; }
            writes.push({ session: query.get("session"), sideId, ...frame });
            if (heldCommands.has(frame.operation)) {
              const pending = { type: "receipt", id: frame.id, state: "pending" };
              s.receipts.set(frame.id, pending); send(pending); return;
            }
            const receipt = { type: "receipt", id: frame.id, state: "delivered" }; s.receipts.set(frame.id, receipt);
            if (frame.operation === "submit") {
              const item = { id: "echo-" + frame.id, turnId: "latest", kind: "user", nativeType: "userMessage", clientId: frame.id,
                text: frame.args.text, images: frame.args.images.map(() => ({})) };
              s.items.push(item); broadcast(id, { type: "item", item: preview(item) });
            } else if (frame.operation === "side") {
              if (!s.side) s.side = { id: frame.id, key: id + ':side:' + frame.id };
              const child = session(s.side.key, true);
              if (frame.args.text || frame.args.images.length) {
                child.items.push({ id: 'side-user-' + frame.id, clientId: frame.id, turnId: 'side-turn', kind: 'user', nativeType: 'userMessage', text: frame.args.text },
                  { id: 'side-answer-' + frame.id, turnId: 'side-turn', kind: 'assistant', nativeType: 'agentMessage', text: 'Fixture side answer: ' + frame.args.text });
              }
              receipt.result = { sideId: s.side.id };
              broadcast(id, { type: 'side', id: frame.id, sideId: s.side.id });
            } else if (frame.operation === "model") { s.selection = frame.args; broadcast(id, { type: "selection", selection: s.selection, models }); }
            else if (frame.operation === "answer") { s.interactions.delete(frame.args.id); broadcast(id, { type: "resolved", id: frame.args.id }); }
            else if (frame.operation === "interrupt") { s.state.status = "idle"; broadcast(id, { type: "state", state: s.state }); }
            if (drop) { drop = false; ws.terminate(); } else send(receipt);
          }
        }, latency / 2); timer.unref();
      });
    },
    item(id, item, silent = false) { session(id).items.push(item); if (!silent) broadcast(id, { type: "item", item: preview(item) }); },
    delta(id, itemId, text, field = "text") {
      const item = session(id).items.find(item => item.id === itemId);
      if (!item) throw new Error("unknown fixture item: " + itemId);
      item[field] = (item[field] || "") + text;
      broadcast(id, { type: "delta", id: itemId, turnId: item.turnId, kind: item.kind, field, text, length: item[field].length });
    },
    interaction(id, interaction) { session(id).interactions.set(interaction.id, interaction); broadcast(id, { type: "interaction", interaction }); },
    active(id) { const s = session(id); s.state.status = "active"; s.state.turnId = "latest"; broadcast(id, { type: "state", state: s.state }); },
    usage(id, usage) { session(id).usage = usage; },
    quota(id, quota) { session(id).quota = quota; },
    side(id) { return session(id).side?.key; },
    drop() { drop = true; },
  };
}
