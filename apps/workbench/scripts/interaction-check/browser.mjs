import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
class Cdp {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (!message.id) return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result || {});
    });
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  async evaluate(expression, sessionId) {
    const result = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    }, sessionId);
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || "browser evaluation failed");
    }
    return result.result?.value;
  }
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForFile(file, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) return;
    await pause(50);
  }
  throw new Error(`timed out waiting for ${file}`);
}

async function waitForJson(url, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return response.json();
    } catch {}
    await pause(80);
  }
  throw new Error(`timed out waiting for ${url}`);
}

async function waitFor(cdp, condition, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) try {
    return await cdp.evaluate(`new Promise((resolve, reject) => {
    const deadline = Date.now() + ${Math.max(1, deadline - Date.now())};
    const tick = () => {
      try {
        if (${condition}) return resolve(true);
      } catch {}
      if (Date.now() > deadline) return reject(new Error("browser condition timed out"));
      setTimeout(tick, 50);
    };
    tick();
    })`);
  } catch (error) {
    // A real document navigation destroys the old wait, not the condition in
    // the destination. Keep the same deadline while its new context is created.
    if (!/Inspected target navigated|Execution context was destroyed|Cannot find context/.test(error.message)) throw error;
    await pause(50);
  }
  throw new Error('browser condition timed out');
}


export async function launchBrowser() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "junction-interaction-browser-"));
  const executable = process.env.CHROME_BIN || (process.platform === "darwin"
    ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    : process.platform === "win32" ? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" : "google-chrome");
  const chrome = spawn(executable, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
    "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-component-update", "--disable-sync", "about:blank"], { stdio: "ignore" });
  const exited = new Promise(resolve => { chrome.once("exit", resolve); chrome.once("error", resolve); });
  let socket;
  const close = async () => {
    socket?.close(); chrome.kill("SIGTERM"); await exited;
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  try {
    const portFile = path.join(profile, "DevToolsActivePort");
    await Promise.race([waitForFile(portFile), exited.then(() => { throw new Error("Chrome failed to start; set CHROME_BIN to its executable"); })]);
    const [port] = fs.readFileSync(portFile, "utf8").split(/\r?\n/);
    const pages = await waitForJson(`http://127.0.0.1:${port}/json/list`);
    socket = new WebSocket(pages.find(p => p.type === "page").webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.addEventListener("open", resolve); socket.addEventListener("error", reject); });
    const cdp = new Cdp(socket), errors = [];
    socket.addEventListener("message", event => { const m = JSON.parse(String(event.data)); if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails); });
    await cdp.send("Page.enable"); await cdp.send("Runtime.enable");
    return { cdp, errors, wait: (condition, timeoutMs = 20000) => waitFor(cdp, condition, timeoutMs), close };
  } catch (error) { await close(); throw error; }
}
