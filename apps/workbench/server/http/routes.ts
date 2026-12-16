import { legacyPanelIds, legacyPanelRecord, legacyMigrationStatus, migrateLegacyWorkbench } from "../cloud/legacy-workbench.js";
// Every JSON API route, registered onto the shared express app. Pure HTTP glue:
// validate the request, call into a domain module (repo/task/fleet/…), shape the
// response. Bodies are lifted verbatim from index.ts; only this header + the
// registerRoutes() wrapper are new.
import express, { type Express, type Request, type Response } from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn as spawnChild } from "node:child_process";
import QRCode from "qrcode";
import { db, Repo, Task, Host, Provider } from "../core/db.js";
import { renameTask } from "../task/tasks.js";
import { readContinuationReport, reportSummary } from "../task/preparation-report.js";
import { removeWorktree } from "../repo/git.js";
import { startShellSession, hasSession, killSession, listSessions } from "../session/tmux.js";
import { asAgentKind, isAgentKind, agentCatalog } from "../session/agent.js";
import {
  isTranscriptReadRequest,
  isTranscriptResult,
  readTranscript,
  type TranscriptReadRequest,
} from "../session/transcript.js";
import { syncReposManifest } from "../repo/manifest.js";
import { removeTaskManifest } from "../task/taskmanifest.js";
import { localRunner, RemoteRunner, transportRunnerFor, SSH_BASE_ARGS } from "../fleet/runner.js";
import {
  aggregateNodes,
  NODE_CONTROL_CAPABILITY,
  isUnknownTdspCommand,
  taskListPayload,
} from "../task/cli.js";
import { fleetTargets, type FleetTarget } from "../fleet/fleet.js";
import { bootstrapMachine, validProfileName } from "../fleet/bootstrap.js";
import { createLocalTask, type RepoTaskEnv } from "../task/createtask.js";
import { TaskPreparations } from "../task/preparation.js";
import { taskLiveness } from "../task/runtime.js";
import { restartTaskSession } from "../task/restart.js";
import { buildDirectoryEnv, createDirectoryTask } from "../task/directory.js";
import { createPanel, listPanels, panelById, panelAgentCount, panelWorkspaceError, updatePanel, deletePanel,
  MAX_AGENTS_PER_PANEL } from "../task/panels.js";
import { taskControlDir, taskCwd } from "../task/workspace.js";
import { workspaceLayout } from "../task/workspace-layout.js";
import { addTaskReference, type AddTaskReferenceResult } from "../task/addreference.js";
import {
  listTaskReferences,
  publicTaskReferences,
  referenceRootPaths,
  referenceWorktreePaths,
  removeTaskReferenceRows,
} from "../task/references.js";
import { buildRepoTaskEnv } from "../repo/repoenv.js";
import { probeHost } from "../fleet/liveness.js";
import { NS, DATA_DIR, ROOT } from "../core/paths.js";
import { tr, langFromReq } from "../core/i18n.js";
import {
  getRepo, getTask, getHost, getProvider, offline,
  syncTaskManifest, providerEnv, checkProvider, SESSION_RE, SSH_BIN,
} from "./context.js";
import {
  clearProviderFromOwnedTasks,
  getOwnedTask,
  listOwnedRepos,
  listOwnedTasks,
  localHostId,
} from "../core/ownership.js";
import { branchesForOwnedRepo, deleteOwnedRepo, fetchOwnedRepo, registerOwnedRepo, type OwnedRepoEnv } from "../repo/owned.js";
import { pasteImageIntoOwnedTask, uploadImageIntoOwnedTask } from "../task/paste-service.js";
import { parseNodeJson, runNodeCommand } from "../fleet/nodeclient.js";
import { insertCheckedProvider, providerSummaries, providersForList } from "../provider/providers.js";
import {
  codeErrorStatus,
  inspectOwnedCode,
  isCodeInspectRequest,
  type CodeInspectRequest,
} from "../codeview/codeview.js";
import { setupTailscale, tailscaleStatus } from "../network/tailscale.js";
import { recordOwnedServeRoute } from "../network/serve-ownership.js";
import {
  descriptorMatchesPeer,
  discoveryPorts,
  isNodeDescriptor,
  localNodeDescriptor,
  probeSwitchyardPeer,
  requestPeerJson,
  sameLogin,
  trustedServeIdentity,
  upsertTailscaleHost,
} from "../network/peering.js";
import { authorizeSwitchyardKey, removeSwitchyardKey } from "../network/ssh-identity.js";
import {
  onboardingPorts,
  readOnboardingStatus,
  recordMobileCheckin,
} from "../onboarding/status.js";
import { setKeepAwake } from "../onboarding/power.js";
import { ReleaseManager } from '../cloud/release-manager.js';
import { WebUpgrade } from '../cloud/web-upgrade.js';

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

const taskPreparations = new TaskPreparations();

function restartArgs(): string[] {
  try {
    const parsed = JSON.parse(process.env.TDSP_RESTART_ARGS || "[]");
    if (Array.isArray(parsed) && parsed.every((v) => typeof v === "string")) return parsed;
  } catch { /* fall through */ }
  return ["serve"];
}

function installedPaths() {
  const root = path.join(os.homedir(), ".task-dispatcher");
  const src = process.env.TDSP_SOURCE_DIR?.trim() || path.join(root, "src");
  // New launchers pass their exact command path. Deriving bin beside src keeps
  // already-installed profile launchers safe until `tdsp install` refreshes
  // them: profiles/<name>/src -> profiles/<name>/bin/tdsp.
  const bin = process.env.TDSP_BIN?.trim() || path.join(path.dirname(src), "bin", "tdsp");
  return {
    src,
    bin,
  };
}

async function updateInstalledCode(): Promise<{ ok: true; clone: string; head: string; log: string } | { ok: false; error: string }> {
  const { src } = installedPaths();
  let clone: string;
  try {
    clone = fs.realpathSync(src);
  } catch {
    return { ok: false, error: `no install at ${src} - run \`tdsp install\` from a clone first` };
  }
  try {
    const pull = await localRunner.exec("git", ["-C", clone, "pull", "--ff-only"]);
    await localRunner.exec("npm", ["install", "--no-fund", "--no-audit"], { cwd: clone });
    const head = (await localRunner.exec("git", ["-C", clone, "log", "-1", "--format=%h %s"])).trim();
    return { ok: true, clone, head, log: pull.trim() };
  } catch (e: any) {
    return { ok: false, error: String(e?.stderr || e?.message || e).trim() };
  }
}

function scheduleSelfRestart(args: string[]) {
  const { bin, src } = installedPaths();
  if (!fs.existsSync(bin)) throw new Error(`no tdsp wrapper at ${bin} - run \`tdsp install\` first`);
  const script =
    `sleep 1\n` +
    `cd ${shellQuote(src)} 2>/dev/null || true\n` +
    `exec ${shellQuote(bin)} "$@"`;
  const child = spawnChild("sh", ["-c", script, "tdsp-restart", ...args], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();
}

const ownedRepoEnv: OwnedRepoEnv = {
  db,
  runner: localRunner,
  syncRepos: syncReposManifest,
  removeTaskManifest: (id) => removeTaskManifest(DATA_DIR, id),
  killSession: (session) => killSession(localRunner, session),
  syncTaskManifest: (id) => syncTaskManifest(id),
  removeReferenceRoots: async (id, taskWorktree) => {
    for (const root of referenceRootPaths(DATA_DIR, id, taskWorktree)) await localRunner.rmrf(root);
  },
};

function sendRepoFailure(req: Request, res: Response, result: any) {
  const lang = langFromReq(req);
  if (result?.error === "timedOut") return res.status(504).json({ code: "repoTimeout", error: tr(lang, "repo.timeout") });
  if (result?.error === "cancelled") return res.status(409).json({ code: "repoCancelled", error: tr(lang, "repo.cancelled") });
  if (result?.error === "fieldsRequired") return res.status(400).json({ error: tr(lang, "repo.fieldsRequired") });
  if (result?.error === "notFound") return res.status(404).json({ error: tr(lang, "notFound") });
  if (result?.error === "notReady") return res.status(409).json({ error: result.message === "cloning"
    ? tr(lang, "repo.checking") : tr(lang, "repo.status", { status: result.message || "unknown" }) });
  if (result?.error === "hasLiveTasks") {
    return res.status(409).json({
      error: tr(lang, "repo.hasLiveTasks", { count: result.liveCount || 0 }),
      liveCount: result.liveCount || 0,
    });
  }
  return res.status(500).json({ error: result?.message || result?.error || "repository operation failed" });
}

// A completed request body is not a cancellation. The response closes early
// when the browser aborts, including through the local/cloud HTTP proxies.
function repoRequestCancellation(req: Request, res: Response) {
  const controller = new AbortController();
  const cancel = () => { if (!res.writableEnded) controller.abort(); };
  req.once("aborted", cancel);
  res.once("close", cancel);
  if (req.aborted || res.destroyed) cancel();
  return { signal: controller.signal, dispose() {
    req.off("aborted", cancel);
    res.off("close", cancel);
  } };
}

function sendPasteFailure(req: Request, res: Response, result: any) {
  const lang = langFromReq(req);
  if (result?.error === "badType") return res.status(400).json({ error: tr(lang, "paste.badType") });
  if (result?.error === "empty") return res.status(400).json({ error: tr(lang, "paste.empty") });
  if (result?.error === "notFound") return res.status(404).json({ error: tr(lang, "notFound") });
  if (result?.error === "noTarget") return res.status(409).json({ error: tr(lang, "paste.noTarget") });
  return res.status(500).json({ error: result?.message || result?.error || "image paste failed" });
}

function sendReferenceFailure(req: Request, res: Response, result: Exclude<AddTaskReferenceResult, { ok: true }>) {
  const lang = langFromReq(req);
  if (result.error === "notFound") return res.status(404).json({ error: tr(lang, "notFound") });
  if (result.error === "notRepoTask" || result.error === "invalidReference") {
    return res.status(400).json({ error: result.message });
  }
  if (result.error === "notReady" || result.error === "limit") {
    return res.status(409).json({ error: result.message });
  }
  if (result.error === "materializeTimeout") {
    return res.status(504).json({ error: tr(lang, "reference.timeout") });
  }
  return res.status(500).json({ error: result.message });
}

export function registerRoutes(app: Express) {
// ---------- system ----------
const webUpgrade=new WebUpgrade({nodeHome:path.resolve(DATA_DIR,'../..'),root:ROOT});
app.get('/api/system/upgrade',async(_req,res)=>{
  if(process.env.SWITCHYARD_CLOUD_MANAGED!=='1')return res.status(409).json({error:'请使用云端节点升级引导。'});
  try{res.json({upgrade:await webUpgrade.status()});}catch{res.status(503).json({error:'无法检查本机升级状态，请稍后重试。'});}
});
app.post('/api/system/upgrade',async(req,res)=>{
  if(process.env.SWITCHYARD_CLOUD_MANAGED!=='1')return res.status(409).json({error:'请使用云端节点升级引导。'});
  try{res.status(202).json(await webUpgrade.start(req.body?.code));}catch(error:any){res.status(409).json({error:error.message});}
});
const releases = new ReleaseManager({ nodeHome:path.resolve(DATA_DIR,'../..'), currentRoot:ROOT, dataDir:DATA_DIR,
  tasks:() => listOwnedTasks(db).map(task => ({ id:task.id, session:task.session, title:task.title })) });
app.get('/api/system/releases', async (_req,res) => {
  if(process.env.SWITCHYARD_CLOUD_MANAGED!=='1')return res.status(409).json({error:'请通过云端安装引导接入此节点。'});
  try { res.json(await releases.list()); } catch(error:any) { res.status(503).json({error:error.message}); }
});
app.get('/api/system/releases/cleanup', (_req,res) => {
  if(process.env.SWITCHYARD_CLOUD_MANAGED!=='1')return res.status(409).json({error:'此节点不支持版本管理。'});
  res.json({cleanup:releases.cleanupStatus()});
});
app.post('/api/system/releases/cleanup', (req,res) => {
  if(process.env.SWITCHYARD_CLOUD_MANAGED!=='1')return res.status(409).json({error:'此节点不支持版本管理。'});
  try { res.status(202).json({cleanup:releases.startCleanup(req.body?.ids)}); }
  catch(error:any) { res.status(409).json({error:error.message}); }
});
app.delete('/api/system/releases/:id', async (req,res) => {
  if(process.env.SWITCHYARD_CLOUD_MANAGED!=='1')return res.status(409).json({error:'此节点不支持版本管理。'});
  try { res.json(await releases.remove(req.params.id)); } catch(error:any) { res.status(409).json({error:error.message}); }
});
app.post("/api/system/update", async (_req, res) => {
  if (process.env.SWITCHYARD_CLOUD_MANAGED === '1') return res.status(409).json({ error: '请在设备管理中查看正式版本并按升级指引更新节点。', action: 'device-settings' });
  const updated = await updateInstalledCode();
  if (!updated.ok) return res.status(500).json({ error: updated.error });
  try {
    const args = restartArgs();
    scheduleSelfRestart(args);
    res.json({ ok: true, clone: updated.clone, head: updated.head, log: updated.log, restart: { args } });
    setTimeout(() => process.exit(0), 250).unref();
  } catch (e: any) {
    res.status(500).json({ error: String(e?.message || e) });
  }
});

// ---------- Tailscale node discovery + SSH pairing ----------
function publicHost(host: Host) {
  const { data_dir: _dataDir, tdsp_bin: _tdspBin, ...safe } = host;
  return safe;
}

async function trustedPeerRequest(req: Request, res: Response) {
  if (process.env.TDSP_TAILSCALE_SERVE !== "1") {
    res.status(404).json({ error: "Tailscale node discovery is not enabled" });
    return null;
  }
  const status = await tailscaleStatus();
  const login = req.get("tailscale-user-login") || undefined;
  if (!trustedServeIdentity(req.socket.remoteAddress, login, status)) {
    res.status(403).json({ error: "the request is not from this node's Tailscale user" });
    return null;
  }
  return status;
}

// ---------- first-run / device onboarding ----------
// Status is evidence-backed and re-derived on every request: a successful
// historical wizard click can never hide a stopped VPN, removed Serve route,
// disabled SSH service, or unreachable peer.
app.get("/api/onboarding/status", async (_req, res) => {
  res.setHeader("cache-control", "no-store");
  try {
    res.json(await readOnboardingStatus(db));
  } catch (error: any) {
    res.status(500).json({ error: String(error?.message || error) });
  }
});

// Idempotently take the one safe automated network action: join/start
// Tailscale when possible and configure one private Serve listener. Installation,
// browser login, HTTPS consent and OS Remote Login remain explicit user actions.
app.post("/api/onboarding/network/setup", async (req, res) => {
  res.setHeader("cache-control", "no-store");
  const { localPort, httpsPort: defaultHttpsPort } = onboardingPorts();
  const requested = req.body?.https_port == null ? defaultHttpsPort : Number(req.body.https_port);
  if (!Number.isInteger(requested) || requested < 1 || requested > 65535) {
    return res.status(400).json({ error: "https_port must be an integer between 1 and 65535" });
  }
  try {
    const result = await setupTailscale({ localPort, httpsPort: requested });
    if (result.ok) {
      recordOwnedServeRoute(DATA_DIR, {
        httpsPort: result.httpsPort,
        localPort: result.localPort,
      });
      process.env.TDSP_TAILSCALE_SERVE = "1";
      process.env.TDSP_TAILSCALE_PORT = String(result.httpsPort);
      if (result.url) process.env.TDSP_TAILSCALE_URL = result.url;
    }
    const onboarding = await readOnboardingStatus(db);
    const payload = {
      ok: result.ok,
      error: result.error || null,
      auth_url: result.status.authUrl,
      consent_url: result.serveConsentUrl || null,
      onboarding,
    };
    return result.ok ? res.json(payload) : res.status(409).json(payload);
  } catch (error: any) {
    res.status(500).json({ error: String(error?.message || error) });
  }
});

app.post("/api/onboarding/power/keep-awake", async (req, res) => {
  if (typeof req.body?.enabled !== "boolean") {
    return res.status(400).json({ error: "enabled must be a boolean" });
  }
  try {
    setKeepAwake(db, req.body.enabled);
    res.json({ ok: true, onboarding: await readOnboardingStatus(db) });
  } catch (error: any) {
    res.status(500).json({ error: String(error?.message || error) });
  }
});

app.get("/api/onboarding/mobile-qr.svg", async (_req, res) => {
  res.setHeader("cache-control", "no-store");
  try {
    let baseUrl = process.env.TDSP_TAILSCALE_URL || null;
    if (!baseUrl) baseUrl = (await readOnboardingStatus(db)).network.serve.url;
    if (!baseUrl) {
      return res.status(409).type("text/plain").send("Tailscale Serve is not ready");
    }
    const target = new URL(baseUrl);
    target.searchParams.set("onboarding", "mobile");
    const svg = await QRCode.toString(target.toString(), {
      type: "svg",
      errorCorrectionLevel: "M",
      margin: 2,
      width: 256,
      color: { dark: "#1a1613", light: "#ffffff" },
    });
    res.type("image/svg+xml").send(svg);
  } catch (error: any) {
    res.status(500).type("text/plain").send(String(error?.message || error));
  }
});

// A QR arrival is accepted only through Tailscale Serve under this node's own
// login. The stored row is merely evidence ("verified at"), not authentication
// and not a substitute for current network checks.
app.post("/api/onboarding/mobile/check-in", async (req, res) => {
  res.setHeader("cache-control", "no-store");
  const status = await trustedPeerRequest(req, res);
  if (!status) return;
  const login = req.get("tailscale-user-login") || status.self?.loginName || "";
  recordMobileCheckin(db, {
    login,
    userAgent: req.get("user-agent") || "",
  });
  res.json({ ok: true, verified_at: new Date().toISOString() });
});

// Minimal same-user descriptor. This endpoint is available only through a
// loopback-backed Tailscale Serve route; spoofable direct/LAN header traffic is
// rejected by trustedServeIdentity.
app.get("/.well-known/switchyard", async (req, res) => {
  res.setHeader("cache-control", "no-store");
  const status = await trustedPeerRequest(req, res);
  if (!status) return;
  try {
    res.json(await localNodeDescriptor(status));
  } catch (error: any) {
    res.status(503).json({ error: String(error?.message || error) });
  }
});

// The accepting half of a bilateral connection. The requester's Tailscale
// identity is verified by Serve, then bound to the descriptor Tailscale already
// reports for that peer before its key can enter authorized_keys.
app.post("/api/network/handshake", async (req, res) => {
  res.setHeader("cache-control", "no-store");
  const status = await trustedPeerRequest(req, res);
  if (!status) return;
  const descriptor = req.body;
  if (!isNodeDescriptor(descriptor)) {
    return res.status(400).json({ error: "invalid Switchyard node descriptor" });
  }
  if (descriptor.instance_id === NS) {
    return res.status(409).json({ error: "cannot connect a Switchyard instance to itself" });
  }
  const peer = status.peers.find((candidate) => candidate.id === descriptor.tailscale.id);
  if (!peer || !peer.online || !status.self?.loginName
      || !descriptorMatchesPeer(descriptor, peer, status.self.loginName)) {
    return res.status(403).json({ error: "the descriptor does not match the authenticated Tailscale peer" });
  }
  try {
    authorizeSwitchyardKey(descriptor.ssh.public_key, descriptor.instance_id);
    const host = upsertTailscaleHost(db, descriptor);
    // SSH readiness is deliberately a separate state. Key exchange/registration
    // succeeds even when Remote Login is still disabled; the onboarding state
    // machine can guide that one OS step later.
    void probeHost(host).catch(() => {});
    res.json({ ok: true, node: await localNodeDescriptor(status), host: publicHost(host) });
  } catch (error: any) {
    res.status(500).json({ error: String(error?.message || error) });
  }
});

// Scan only online devices owned by the same Tailscale login. Non-Switchyard
// devices remain visible as unavailable candidates so the future onboarding UI
// has an honest place to offer installation.
app.get("/api/network/discovery", async (_req, res) => {
  res.setHeader("cache-control", "no-store");
  if (process.env.TDSP_TAILSCALE_SERVE !== "1") {
    return res.status(409).json({ code: "tailscaleServeRequired", error: "start Switchyard with tdsp serve --tailscale" });
  }
  const status = await tailscaleStatus();
  const login = status.self?.loginName;
  if (status.state !== "running" || !login) {
    return res.status(409).json({ code: "tailscaleRequired", error: status.error || "Tailscale is not connected" });
  }
  const candidates = status.peers.filter((peer) => peer.online && sameLogin(peer.loginName, login));
  const known = db.prepare("SELECT * FROM hosts WHERE kind!='local'").all() as Host[];
  const ports = discoveryPorts();
  const peers = await Promise.all(candidates.map(async (peer) => {
    const probe = await probeSwitchyardPeer(peer, ports);
    const valid = !!probe.descriptor && descriptorMatchesPeer(probe.descriptor, peer, login);
    const descriptor = valid ? probe.descriptor : null;
    const connected = known.some((host) =>
      host.tailscale_id === peer.id || (!!descriptor && host.node_id === descriptor.instance_id),
    );
    return {
      id: peer.id,
      name: peer.hostName || peer.dnsName,
      dns_name: peer.dnsName,
      ip: peer.ips.find((ip) => ip.startsWith("100.")) || peer.ips[0] || null,
      os: peer.os,
      connection: peer.connection,
      switchyard: !!descriptor,
      compatible: !!descriptor,
      connected,
      serve_port: descriptor?.tailscale.serve_port ?? probe.port,
      error: descriptor ? null : (valid ? null : probe.error || "Switchyard was not found"),
    };
  }));
  res.json({
    ok: true,
    self: {
      id: status.self?.id,
      name: status.self?.hostName,
      login_name: login,
    },
    peers,
  });
});

// One click on A: re-resolve B from the live Tailscale map, have B record A and
// authorize A's dedicated key, then mirror B's returned descriptor into A.
app.post("/api/network/connect", async (req, res) => {
  res.setHeader("cache-control", "no-store");
  if (process.env.TDSP_TAILSCALE_SERVE !== "1") {
    return res.status(409).json({ code: "tailscaleServeRequired", error: "start Switchyard with tdsp serve --tailscale" });
  }
  const peerId = typeof req.body?.peer_id === "string" ? req.body.peer_id : "";
  if (!peerId) return res.status(400).json({ error: "peer_id required" });
  const status = await tailscaleStatus();
  const login = status.self?.loginName;
  const peer = status.peers.find((candidate) => candidate.id === peerId);
  if (status.state !== "running" || !login || !peer || !peer.online || !sameLogin(peer.loginName, login)) {
    return res.status(404).json({ error: "the Tailscale peer is not online under this user" });
  }
  try {
    const probe = await probeSwitchyardPeer(peer, discoveryPorts());
    if (!probe.ok || !probe.descriptor || !probe.port
        || !descriptorMatchesPeer(probe.descriptor, peer, login)) {
      return res.status(409).json({ code: "switchyardUnavailable", error: probe.error || "Switchyard is not available on this peer" });
    }
    if (probe.descriptor.instance_id === NS) {
      return res.status(409).json({ error: "cannot connect a Switchyard instance to itself" });
    }
    const local = await localNodeDescriptor(status);
    const handshake = await requestPeerJson(
      peer,
      probe.port,
      "/api/network/handshake",
      "POST",
      local,
    );
    const remote = handshake.body?.node;
    if (!handshake.ok || !isNodeDescriptor(remote)
        || !descriptorMatchesPeer(remote, peer, login)) {
      return res.status(502).json({ error: handshake.error || "peer handshake failed" });
    }
    authorizeSwitchyardKey(remote.ssh.public_key, remote.instance_id);
    const host = upsertTailscaleHost(db, remote);
    void probeHost(host).catch(() => {});
    res.json({ ok: true, host: publicHost(host), bilateral: true, ssh_ready: host.ssh_ready });
  } catch (error: any) {
    res.status(500).json({ error: String(error?.message || error) });
  }
});

// ---------- repos ----------
app.get("/api/repos", (_req, res) => {
  res.json(listOwnedRepos(db).map(({ token: _token, mirror_path: _mirror, ...repo }) => repo));
});

app.post("/api/repos", async (req, res) => {
  const requestedHost = req.body?.host_id;
  if (requestedHost != null && Number(requestedHost) !== localHostId(db)) {
    return res.status(409).json({ error: "remote repositories must be registered through the target node" });
  }
  const request = repoRequestCancellation(req, res);
  try {
    const result = await registerOwnedRepo(ownedRepoEnv, req.body ?? {}, request.signal);
    if (res.destroyed) return;
    if (!result.ok) return sendRepoFailure(req, res, result);
    res.json(result);
  } finally { request.dispose(); }
});

app.post("/api/repos/:id/fetch", async (req, res) => {
  const result = await fetchOwnedRepo(ownedRepoEnv, Number(req.params.id));
  if (!result.ok) return sendRepoFailure(req, res, result);
  res.json({ ok: true });
});

app.get("/api/repos/:id/branches", async (req, res) => {
  const request = repoRequestCancellation(req, res);
  try {
    const result = await branchesForOwnedRepo(ownedRepoEnv, Number(req.params.id), request.signal);
    if (res.destroyed) return;
    if (!result.ok) return sendRepoFailure(req, res, result);
    res.json(result.branches);
  } finally { request.dispose(); }
});

// Delete a repo and everything bound to it — so the per-machine task view never
// strands an invisible orphan. Live tasks (status != cleaned) block a plain
// delete; ?force=1 tears them down too. Archived tasks (cleaned, worktree kept
// or not) are always cleaned up with the repo — no unknown worktree left behind.
app.delete("/api/repos/:id", async (req, res) => {
  const force = req.query.force === "1" || req.query.force === "true";
  const result = await deleteOwnedRepo(ownedRepoEnv, Number(req.params.id), force);
  if (!result.ok) return sendRepoFailure(req, res, result);
  res.json({ ok: true });
});

// ---------- tasks ----------
app.get("/api/tasks/options", (_req, res) => res.json({ node_authority: true, local_context_tools: true, directory_tasks: true, managed_workspaces: true, context_preparation_report: true, directory_references: true, workspace: workspaceLayout(DATA_DIR, localRunner.workspaceRoot), agents: agentCatalog(), home: os.homedir() }));
app.get("/api/tasks", async (_req, res) => {
  const tasks = listOwnedTasks(db);
  const live = await taskLiveness(localRunner, tasks);
  const withLive = await Promise.all(
    tasks.map(async (t) => {
      const runner = localRunner;
      const observation = live.get(t.id)!;
      const hasWt = observation.hasWorktree;
      // Claude session id: the SessionStart hook writes it to <wt>/.claude/session-id;
      // read it back the same way the yellow light reads .claude/waiting, and persist
      // it so the value survives once the worktree is gone (e.g. archived). It only
      // changes on /clear (a fresh conversation), so refreshing each poll keeps it
      // accurate; we fall back to the stored value when the worktree isn't there.
      const hasDirectory = observation.hasDirectory;
      const control = taskControlDir(DATA_DIR, t);
      let claudeSession = t.claude_session ?? null;
      if ((hasWt || hasDirectory) && t.agent === "claude" && t.status !== "cleaned") {
        const sid = (await runner.readText(path.join(control, ".claude/session-id")).catch(() => null))?.trim();
        if (sid && sid !== claudeSession) {
          db.prepare("UPDATE tasks SET claude_session=? WHERE id=?").run(sid, t.id);
          claudeSession = sid;
          syncTaskManifest(t.id);
        }
      }
      return {
        ...t,
        preparation: taskPreparations.progress(t.id),
        handoff: reportSummary(readContinuationReport(db, t.id)),
        references: publicTaskReferences(db, t.id),
        claude_session: claudeSession,
        ...observation,
      };
    })
  );
  res.json(withLive);
});

// Read-only access to reports already owned by this node. This does not enable
// Context creation, uploading or continuation.
app.get('/api/tasks/:id/handoff', (req,res) => {
  const task=getOwnedTask(db,Number(req.params.id));
  if (!task) return res.status(404).json({error:'任务不存在。'});
  const report=readContinuationReport(db,task.id);
  if (!report) return res.status(404).json({error:'此任务没有环境准备记录。'});
  res.json(report);
});

// Bind createRepoTask to this owning node's local runner and manifest writer.
function repoTaskEnvFor(): RepoTaskEnv {
  return buildRepoTaskEnv({ db, ns: NS, runner: localRunner, writeManifest: (tid) => syncTaskManifest(tid) });
}

async function addReferenceOnThisNode(taskId: number, input: any) {
  const repoEnv = repoTaskEnvFor();
  return addTaskReference({
    db, dataDir: DATA_DIR,
    exists: (target) => localRunner.exists(target),
    setupReference: repoEnv.setupReference,
    removeReference: repoEnv.removeReference,
    writeManifest: (id) => syncTaskManifest(id),
  }, taskId, input);
}

// A panel groups agents (tasks) that work on one thing. It has no worktree and
// no session of its own; adding an agent is still the normal task creation flow,
// carrying panel_id. Agents outside a panel see only themselves.
// `max_agents` travels with the list so the UI can render "3/10" and hide the add
// button itself — a client-side copy of the cap would drift from the real check.
app.get("/api/panels", (_req, res) => {
  const legacy=legacyPanelIds(db);
  res.json({panels:listPanels(db).map(panel=>({...panel,legacy:legacy.has(panel.id)})),max_agents:MAX_AGENTS_PER_PANEL,migration:legacyMigrationStatus});
});
app.get("/api/panels/:id/legacy", (req,res) => {
  const record=legacyPanelRecord(db,Number(req.params.id));
  if (!record) return res.status(404).json({error:'没有旧记录。'});
  res.json(record);
});
app.post("/api/migration/retry", async (_req,res) => {
  await migrateLegacyWorkbench(db);
  for (const {id} of listOwnedTasks(db)) syncTaskManifest(id);
  res.json(legacyMigrationStatus);
});

app.post("/api/panels", (req, res) => {
  try {
    return res.status(201).json(createPanel(db, req.body?.title, req.body?.description, req.body?.repo_id));
  } catch (error: any) { return res.status(400).json({ error: error.message }); }
});

// Rename / re-describe. The panel's agents keep their sessions; this only edits
// the grouping the sidebar shows.
app.patch("/api/panels/:id", (req, res) => {
  try { return res.json(updatePanel(db, req.params.id, req.body ?? {})); }
  catch (error: any) { return res.status(400).json({ error: error.message }); }
});

// Removing a panel frees its agents into panels of their own instead of deleting
// work, so there is nothing to force here.
app.delete("/api/panels/:id", (req, res) => {
  try { deletePanel(db, req.params.id); return res.json({ ok: true }); }
  catch (error: any) { return res.status(400).json({ error: error.message }); }
});

app.post("/api/tasks", async (req, res) => {
  const { repo_id, base_branch, title, prompt, provider_id, agent, agent_model, references, panel_id } = req.body ?? {};
  const panelId = panel_id == null ? null : Number(panel_id);
  const panel = panel_id == null ? null : panelById(db, panelId);
  if (panel_id != null && !panel) return res.status(400).json({ error: "面板不存在。" });
  // An agent works in its panel's workspace. Without this a repo panel could take
  // a directory task (or the reverse) and appear in two places in the sidebar.
  // repo_id 0 is how a directory task names its workspace, so it maps to "no repo".
  const workspaceError = panel && panelWorkspaceError(panel, Number(repo_id) || null);
  if (workspaceError) return res.status(400).json({ error: workspaceError });
  // The cap is a property of the panel, not of the request, so it is checked
  // here rather than only in the UI that offers the button.
  if (panelId != null && panelAgentCount(db, panelId) >= MAX_AGENTS_PER_PANEL) {
    return res.status(409).json({ error: `一个面板最多 ${MAX_AGENTS_PER_PANEL} 个 agent。` });
  }
  if (agent != null && !isAgentKind(agent)) return res.status(400).json({ error: "请选择有效的 Agent。" });
  const lang = langFromReq(req);
  const requestedHost = req.body?.host_id;
  if (requestedHost != null && Number(requestedHost) !== localHostId(db)) {
    return res.status(409).json({ error: "remote tasks must be created through the target node" });
  }
  if (!repo_id) {
    const kind = asAgentKind(agent);
    const provider = kind === "claude" && provider_id ? getProvider.get(provider_id) as Provider | undefined : undefined;
    if (provider_id && !provider) return res.status(400).json({ error: "模型后端不存在。" });
    try {
      return res.status(201).json(await createDirectoryTask(buildDirectoryEnv(db, NS, localRunner), {
        cwd: req.body?.cwd, cwdMode: req.body?.cwd_mode, title, prompt, agent: kind, model: agent_model,
        providerId: provider?.id, env: providerEnv(provider), references, panelId,
      }));
    } catch (error: any) { return res.status(400).json({ error: error.message }); }
  }
  if (!repo_id || !base_branch || !title) {
    return res.status(400).json({ error: tr(lang, "task.fieldsRequired") });
  }
  const repo = getRepo.get(repo_id) as Repo | undefined;
  if (!repo || !repo.mirror_path) return res.status(404).json({ error: tr(lang, "repo.notFound") });
  if (repo.status !== "ready") return res.status(409).json({ error: tr(lang, "repo.status", { status: repo.status }) });
  const agentKind = asAgentKind(agent);
  // Alternate model backend (optional, claude-only), resolved only from this
  // node's provider catalog.
  const provider = agentKind === "claude" && provider_id
    ? (getProvider.get(provider_id) as Provider | undefined)
    : undefined;
  const r = await taskPreparations.create(
    (signal, onProgress) => buildRepoTaskEnv({ db, ns: NS, runner: localRunner, signal, onProgress, writeManifest: tid => syncTaskManifest(tid) }),
    { id: repo.id, name: repo.name, mirror_path: repo.mirror_path },
    {
      baseBranch: base_branch,
      title,
      prompt,
      providerId: provider ? provider.id : null,
      env: providerEnv(provider),
      agent: agentKind,
      model: agent_model ?? null,
      references,
      panelId,
    },
    req.body?.background === true ? task => res.status(202).json({ id: task.id, status: "creating", session: task.session, work_branch: task.workBranch }) : undefined,
  );
  if (res.headersSent) return;
  if (r.ok) return res.json({ id: r.id, session: r.session, work_branch: r.workBranch });
  if (r.error === "invalidReference") return res.status(400).json({ error: r.message });
  return res.status(500).json({ error: r.message });
});

// Add a pinned task-local repository snapshot and update .tdsp/refs.json. The
// live tmux pane is deliberately untouched, even while an agent is responding.
app.post("/api/tasks/:id/references", async (req, res) => {
  const taskId = Number(req.params.id);
  if (!Number.isInteger(taskId)) return res.status(400).json({ error: "invalid task id" });
  const result = await addReferenceOnThisNode(taskId, req.body ?? {});
  if (!result.ok) return sendReferenceFailure(req, res, result);
  res.json(result);
});

// repo-less shell task: skip the mirror/worktree machinery and just open a
// bare tmux shell in a plain dir (default this node's home). A remote controller
// must invoke the target node's create-local verb instead of selecting host_id
// here. Stored with kind='local', repo_id=0 and empty branch/worktree columns.
app.post("/api/tasks/local", async (req, res) => {
  const lang = langFromReq(req);
  const requestedHost = req.body?.host_id;
  if (requestedHost != null && Number(requestedHost) !== localHostId(db)) {
    return res.status(409).json({ error: "remote shells must be created through the target node" });
  }
  const result = await createLocalTask({
    db,
    home: os.homedir(),
    ns: NS,
    dataDir: DATA_DIR,
    cwdExists: (cwd) => localRunner.exists(cwd),
    startShell: (session, cwd) => startShellSession(localRunner, session, cwd),
  }, { cwd: req.body?.cwd ?? null, title: req.body?.title ?? null });
  if (result.ok) return res.json(result);
  if (result.error === "cwdMissing") return res.status(400).json({ error: tr(lang, "task.cwdMissing", { cwd: String(req.body?.cwd ?? "") }) });
  res.status(500).json({ error: result.message || result.error });
});

// Local tasks are handled by this node's own task service.
app.post("/api/tasks/:id/paste-image", express.raw({ type: "image/*", limit: "25mb" }), async (req, res) => {
  const result = await pasteImageIntoOwnedTask(
    db, localRunner, NS, Number(req.params.id), req.headers["content-type"], req.body as Buffer,
  );
  if (!result.ok) return sendPasteFailure(req, res, result);
  res.json(result);
});

app.post("/api/tasks/:id/upload-image", express.raw({ type: "image/*", limit: "25mb" }), async (req, res) => {
  const result = await uploadImageIntoOwnedTask(db, localRunner, NS, Number(req.params.id), req.headers["content-type"], req.body as Buffer);
  if (!result.ok) return sendPasteFailure(req, res, result);
  res.json(result);
});

app.get("/api/tasks/:id/agent-image", async (req, res) => {
  const task = getTask.get(req.params.id) as Task | undefined;
  if (!task || ["archived", "stopped", "cleaned", "creating", "error"].includes(task.status)) return res.status(404).json({ error: "任务不可用。" });
  if (typeof req.query.item !== "string" || req.query.item.length > 256 || typeof req.query.turn !== "string"
    || req.query.turn.length > 256 || !/^\d{1,2}$/.test(String(req.query.index))) return res.status(400).end();
  try {
    const { ownedAgentSession } = await import("../session/agent-runtime.js");
    const { agentImage } = await import("../session/agent-image.js");
    const main = await ownedAgentSession(task);
    if (req.query.side != null && (typeof req.query.side !== "string" || !/^[\w-]{1,80}$/.test(req.query.side))) return res.status(400).end();
    const session = typeof req.query.side === "string" ? main.sideSession(req.query.side) : main;
    const result = await agentImage(await session.item(req.query.item, req.query.turn), Number(req.query.index));
    res.set({ "cache-control": "no-store", "x-content-type-options": "nosniff", "content-type": result.mime }).send(result.data);
  } catch { res.status(404).json({ error: "图片不可用。" }); }
});

function transcriptRequest(taskIdValue: string, req: Request): TranscriptReadRequest | null {
  const request = {
    taskId: Number(taskIdValue),
    since: req.query.since == null ? 0 : Number(req.query.since),
    source: req.query.source ? String(req.query.source) : null,
    userOnly: req.query.user_only === "1",
  };
  return isTranscriptReadRequest(request) ? request : null;
}

// Read a task's agent conversation as normalized entries — the data behind the mobile
// "阅读 / Reading" view. Incremental: pass the previous ?since byte cursor + ?source id
// to get only what's new; a changed source (e.g. /clear started a fresh Claude session)
// makes the client reload from the top. Read-only + best-effort: a task with no
// transcript yet returns an empty stream. `user_only=1` uses the agent's strongest
// submitted-input event (Codex user_message) and is consumed by the live terminal's
// fail-closed user-turn locator. Remote tasks use the owner-node relay below and
// never fall back to controller-side filesystem access.
app.get("/api/tasks/:id/transcript", async (req, res) => {
  const lang = langFromReq(req);
  const request = transcriptRequest(req.params.id, req);
  if (!request) return res.status(400).json({ error: "Invalid transcript request" });
  const task = getTask.get(request.taskId) as Task | undefined;
  if (!task) return res.status(404).json({ error: tr(lang, "notFound") });
  res.setHeader("cache-control", "no-store");
  try {
    res.json(await readTranscript(localRunner, task, request.since, request.source, {
      userOnly: request.userOnly,
    }));
  } catch (e: any) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// archive: end the tmux session but KEEP the worktree (moves task to archived tab)
app.post("/api/tasks/:id/archive", async (req, res) => {
  const lang = langFromReq(req);
  const task = getTask.get(req.params.id) as Task | undefined;
  if (!task) return res.status(404).json({ error: tr(lang, "notFound") });
  if (task.status === "creating" && !(await taskPreparations.cancel(task.id))) return res.status(409).json({ error: "任务正在准备中，请稍后重试。" });
  try {
    await killSession(localRunner, task.session);
    db.prepare("UPDATE tasks SET status='cleaned' WHERE id=?").run(task.id);
    syncTaskManifest(task.id);
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// remove the worktree (frees disk) without deleting the task record
app.post("/api/tasks/:id/cleanup", async (req, res) => {
  const lang = langFromReq(req);
  let task = getTask.get(req.params.id) as Task | undefined;
  if (!task) return res.status(404).json({ error: tr(lang, "notFound") });
  if (task.status === "creating") {
    if (!(await taskPreparations.cancel(task.id))) return res.status(409).json({ error: "任务正在准备中，请稍后重试。" });
    task = getTask.get(req.params.id) as Task;
  }
  const repo = getRepo.get(task.repo_id) as Repo | undefined;
  try {
    await killSession(localRunner, task.session);
    for (const reference of listTaskReferences(db, task.id)) {
      const referenceRepo = getRepo.get(reference.repo_id) as Repo | undefined;
      if (referenceRepo?.mirror_path) {
        await removeWorktree(localRunner, referenceRepo.mirror_path, reference.worktree_path);
      }
    }
    if (repo?.mirror_path) await removeWorktree(localRunner, repo.mirror_path, task.worktree_path, task.work_branch);
    for (const root of referenceRootPaths(DATA_DIR, task.id, task.worktree_path)) {
      await localRunner.rmrf(root);
    }
    removeTaskReferenceRows(db, task.id);
    db.prepare("UPDATE tasks SET status='cleaned' WHERE id=?").run(task.id);
    syncTaskManifest(task.id);
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// resume: bring a task's tmux session back when it died (mis-kill, host reboot,
// claude crash) but its worktree is still on disk. Relaunches `claude --continue`
// in the SAME worktree, which reopens the prior conversation (claude keys the
// transcript by cwd). Idempotent: if the session is somehow already live, just
// flip the row back to running.
app.post("/api/tasks/:id/resume", async (req, res) => {
  const lang = langFromReq(req);
  const task = getTask.get(req.params.id) as Task | undefined;
  if (!task) return res.status(404).json({ error: tr(lang, "notFound") });
  const cwd = taskCwd(task);
  if (task.status === "creating" || task.kind === "local" || !task.session || !cwd) return res.status(409).json({ error: tr(lang, "task.notResumable") });
  if (!(await localRunner.exists(cwd).catch(() => false))) {
    return res.status(409).json({ error: tr(lang, "task.worktreeGone") });
  }
  const referencePaths = referenceWorktreePaths(db, task.id);
  for (const referencePath of referencePaths) {
    if (!(await localRunner.exists(referencePath).catch(() => false))) {
      return res.status(409).json({ error: tr(lang, "task.worktreeGone") });
    }
  }
  try {
    const alreadyAlive = await hasSession(localRunner, task.session);
    if (!alreadyAlive) await restartTaskSession(db, localRunner, task);
    db.prepare("UPDATE tasks SET status='running' WHERE id=?").run(task.id);
    syncTaskManifest(task.id);
    res.json({ ok: true, alreadyAlive });
  } catch (e: any) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// rename a task's display title only — pure DB update, no host/session touched
app.patch("/api/tasks/:id", (req, res) => {
  const lang = langFromReq(req);
  if (!getTask.get(req.params.id)) return res.status(404).json({ error: tr(lang, "notFound") });
  const r = renameTask(db, Number(req.params.id), req.body?.title);
  if ("error" in r) {
    if (r.error === "empty") return res.status(400).json({ error: tr(lang, "task.titleRequired") });
    return res.status(404).json({ error: tr(lang, "notFound") });
  }
  syncTaskManifest(Number(req.params.id));
  res.json(r);
});

// delete the task record — refused while its worktree still exists on disk
app.delete("/api/tasks/:id", async (req, res) => {
  const task = getTask.get(req.params.id) as Task | undefined;
  if (!task) return res.status(404).json({ error: tr(langFromReq(req), "notFound") });
  if (task.status === "creating") return res.status(409).json({ error: "请先停止正在创建的任务。" });
  if (task.kind === "directory" && task.status !== "cleaned") return res.status(409).json({ error: "请先停止任务，再删除记录。" });
  if (task.worktree_path && (await localRunner.exists(task.worktree_path).catch(() => false))) {
    return res.status(409).json({ error: tr(langFromReq(req), "task.worktreeExists") });
  }
  for (const reference of listTaskReferences(db, task.id)) {
    if (reference.worktree_path && (await localRunner.exists(reference.worktree_path).catch(() => false))) {
      return res.status(409).json({ error: tr(langFromReq(req), "task.worktreeExists") });
    }
  }
  removeTaskReferenceRows(db, task.id);
  db.prepare("DELETE FROM tasks WHERE id=?").run(req.params.id);
  removeTaskManifest(DATA_DIR, Number(req.params.id));
  res.json({ ok: true });
});

// ---------- fleet (cross-node task view) ----------
// Fetch one node's OWN task list live: `ssh <node> <wrapper> list --json`. A
// wall-clock timeout bounds a half-dead node so it degrades to "unreachable"
// (aggregateNodes catches the throw) instead of stalling the whole fleet view.
async function nodeListFetch(t: FleetTarget): Promise<string> {
  const out = await runNodeCommand(t, ["list", "--json"], { timeoutMs: 8000 });
  if (!out.ok) throw new Error(out.stderr || "node list failed");
  return out.stdout;
}

// One read-only code-inspection endpoint for both contexts used by the UI:
// owner-local repo/tasks are inspected here; node-owned fleet items relay the
// same typed request to `tdsp inspect-code` on that owner. The browser never
// supplies mirror/worktree paths.
app.post("/api/code/inspect", async (req, res) => {
  const lang = langFromReq(req);
  const request = req.body as CodeInspectRequest & { node_id?: number };
  if (!isCodeInspectRequest(request)) {
    return res.status(400).json({ code: "invalidRequest", error: "Invalid code inspection request" });
  }
  if (request.node_id != null && (!Number.isInteger(request.node_id) || request.node_id <= 0)) {
    return res.status(400).json({ code: "invalidRequest", error: "Invalid code inspection node" });
  }
  res.setHeader("cache-control", "no-store");

  if (request.node_id != null) {
    const host = getHost.get(request.node_id) as Host | undefined;
    if (!host || host.kind === "local") return res.status(404).json({ error: tr(lang, "notFound") });
    if (!host.tdsp_bin) return res.status(409).json({ code: "nodeUpdateRequired", error: tr(lang, "host.nodeUpdateRequired") });
    if (offline(host)) return res.status(409).json({ error: tr(lang, "host.offline") });
    const nodeRequest = { ...request } as any;
    delete nodeRequest.node_id;
    const out = await runNodeCommand(host, ["inspect-code", b64Json(nodeRequest)]);
    const result = parseNodeJson(out.stdout);
    if (!result) {
      if (isUnknownTdspCommand(`${out.stderr}\n${out.stdout}`, "inspect-code")) {
        return res.status(409).json({ code: "nodeUpdateRequired", error: tr(lang, "host.nodeUpdateRequired") });
      }
      return res.status(502).json({ error: `node code inspection failed: ${(out.stderr || "no result").slice(0, 300)}` });
    }
    if (result.ok) return res.json(result);
    return res.status(codeErrorStatus(String(result.error || "inspectFailed")))
      .json({ code: result.error, error: result.message || result.error });
  }

  const result = await inspectOwnedCode(db, localRunner, request, syncReposManifest);
  if (result.ok) return res.json(result);
  return res.status(codeErrorStatus(result.error)).json({ code: result.error, error: result.message });
});

// One glass: every node's tasks read from its OWN truth. The local node comes
// from this controller's DB; each bootstrapped remote is fetched live and merged
// (offline → unreachable, older schema → version, no wrapper yet → notBootstrapped).
// Honest per-node status, never a silent drop.
app.get("/api/fleet", async (_req, res) => {
  const hosts = db.prepare("SELECT * FROM hosts ORDER BY (kind='local') DESC, id DESC").all() as Host[];
  const [aggregated, localPayload] = await Promise.all([
    aggregateNodes(fleetTargets(hosts), nodeListFetch),
    taskListPayload(db, tasks => taskLiveness(localRunner, tasks)),
  ]);
  const byId = new Map(aggregated.map((a) => [a.node.id, a]));
  const nodes = hosts.map((h) => {
    const base = { node: { id: h.id, name: h.name }, kind: h.kind };
    if (h.kind === "local") return { ...base, ok: true, ...localPayload };
    const agg = byId.get(h.id);
    if (agg) {
      const capabilities = agg.capabilities ?? [];
      return {
        ...base,
        ok: agg.ok,
        reason: agg.reason,
        schema_version: agg.schema_version,
        capabilities,
        needsUpdate: agg.ok && !capabilities.includes(NODE_CONTROL_CAPABILITY),
        tasks: agg.tasks ?? [],
        repos: agg.repos ?? [],
      };
    }
    return { ...base, ok: false, reason: "notBootstrapped" as const };
  });
  res.json({ schema_version: 1, nodes });
});

function b64Json(body: unknown) {
  return Buffer.from(JSON.stringify(body ?? {})).toString("base64");
}

function remoteHost(req: Request, res: Response): Host | undefined {
  const lang = langFromReq(req);
  const host = getHost.get(req.params.hostId) as Host | undefined;
  if (!host || host.kind === "local") {
    res.status(404).json({ error: tr(lang, "notFound") });
    return undefined;
  }
  if (!host.tdsp_bin) {
    res.status(409).json({ code: "switchyardRequired", error: "Switchyard is not installed on this node" });
    return undefined;
  }
  if (offline(host)) {
    res.status(409).json({ error: tr(lang, "host.offline") });
    return undefined;
  }
  return host;
}

async function runNodeJson(host: Host, args: string[], input?: Buffer) {
  const out = await runNodeCommand(host, args, { input });
  return { out, result: parseNodeJson(out.stdout) };
}

function sendMissingNodeCommand(req: Request, res: Response, command: string, out: { stdout: string; stderr: string }) {
  if (isUnknownTdspCommand(`${out.stderr}\n${out.stdout}`, command)) {
    return res.status(409).json({ code: "nodeUpdateRequired", error: tr(langFromReq(req), "host.nodeUpdateRequired") });
  }
  return res.status(502).json({ error: `node ${command} failed: ${(out.stderr || "no result").slice(0, 300)}` });
}

// Remote Read is a semantic owner-local RPC. The controller relays only an opaque
// cursor/source plus numeric ids; the target node resolves its own DB row and
// transcript path, then returns the same normalized shape as the local endpoint.
app.get("/api/nodes/:hostId/tasks/:taskId/handoff", async (req, res) => {
  if (!/^[1-9][0-9]*$/.test(req.params.taskId)) return res.status(400).json({ error: "Invalid task ID" });
  const host = remoteHost(req, res); if (!host) return;
  res.setHeader("cache-control", "no-store");
  try {
    const out = await runNodeCommand(host, ["context", "report", req.params.taskId, "--json"], { timeoutMs: 10_000 });
    const report = parseNodeJson(out.stdout);
    if (report?.schema_version !== "junction.continuation/1") return res.status(404).json({ error: "此任务没有可读取的环境准备记录。" });
    res.json(report);
  } catch { res.status(502).json({ error: "暂时无法读取设备上的启动记录，请重试。" }); }
});

app.get("/api/nodes/:hostId/tasks/:taskId/transcript", async (req, res) => {
  const request = transcriptRequest(req.params.taskId, req);
  if (!request) return res.status(400).json({ error: "Invalid transcript request" });
  const host = remoteHost(req, res);
  if (!host) return;
  res.setHeader("cache-control", "no-store");

  const out = await runNodeCommand(
    host,
    ["transcript", b64Json(request)],
    { timeoutMs: 10_000, maxBuffer: 16 * 1024 * 1024 },
  );
  const result = parseNodeJson(out.stdout);
  if (!result) return sendMissingNodeCommand(req, res, "transcript", out);
  if (result.ok && isTranscriptResult(result.transcript)) return res.json(result.transcript);
  if (result.error === "notFound") {
    return res.status(404).json({ error: tr(langFromReq(req), "notFound") });
  }
  if (result.error === "invalidRequest") {
    return res.status(400).json({ error: "Invalid transcript request" });
  }
  return res.status(502).json({
    error: result.message === "Transcript read failed on this node"
      ? result.message
      : "Invalid transcript response from node",
  });
});

// Repository CRUD is relayed as node-local commands. A never receives or uses
// the node's mirror path or token.
app.post("/api/nodes/:hostId/repos", async (req, res) => {
  const host = remoteHost(req, res);
  if (!host) return;
  const request = repoRequestCancellation(req, res);
  try {
    const out = await runNodeCommand(host, ["repo-create", b64Json(req.body ?? {})], { signal: request.signal });
    if (res.destroyed) return;
    const result = parseNodeJson(out.stdout);
    if (!result) return sendMissingNodeCommand(req, res, "repo-create", out);
    if (!result.ok) return sendRepoFailure(req, res, result);
    res.json(result);
  } finally { request.dispose(); }
});

app.post("/api/nodes/:hostId/repos/:repoId/fetch", async (req, res) => {
  const host = remoteHost(req, res);
  if (!host) return;
  const { out, result } = await runNodeJson(host, ["repo-fetch", String(req.params.repoId)]);
  if (!result) return sendMissingNodeCommand(req, res, "repo-fetch", out);
  if (!result.ok) return sendRepoFailure(req, res, result);
  res.json({ ok: true });
});

app.get("/api/nodes/:hostId/repos/:repoId/branches", async (req, res) => {
  const host = remoteHost(req, res);
  if (!host) return;
  const request = repoRequestCancellation(req, res);
  try {
    const out = await runNodeCommand(host, ["repo-branches", String(req.params.repoId)], { signal: request.signal, timeoutMs: 40_000 });
    if (res.destroyed) return;
    const result = parseNodeJson(out.stdout);
    if (!result) return sendMissingNodeCommand(req, res, "repo-branches", out);
    if (!result.ok) return sendRepoFailure(req, res, result);
    res.json(result.branches ?? []);
  } finally { request.dispose(); }
});

app.delete("/api/nodes/:hostId/repos/:repoId", async (req, res) => {
  const host = remoteHost(req, res);
  if (!host) return;
  const args = ["repo-delete", String(req.params.repoId)];
  if (req.query.force === "1" || req.query.force === "true") args.push("--force");
  const { out, result } = await runNodeJson(host, args);
  if (!result) return sendMissingNodeCommand(req, res, "repo-delete", out);
  if (!result.ok) return sendRepoFailure(req, res, result);
  res.json({ ok: true });
});

// Dispatch refers only to a repo id owned by B; B resolves its own mirror and
// performs every worktree/session/database mutation locally.
// Additive discovery; old nodes retain their original three agents.
app.get("/api/nodes/:hostId/tasks/options", async (req, res) => {
  const host = remoteHost(req, res);
  if (!host) return;
  const { result } = await runNodeJson(host, ["list", "--json"]);
  if (!result) return res.status(502).json({ error: "无法读取目标节点的 Agent 列表。" });
  res.json({ agents: result.agents || agentCatalog().filter(a => ["claude", "codex", "kimi"].includes(a.id)) });
});

app.post("/api/nodes/:hostId/tasks", async (req, res) => {
  const lang = langFromReq(req);
  const host = remoteHost(req, res);
  if (!host) return;
  const { repo_id, base, title, prompt, agent, provider_id } = req.body ?? {};
  if (!Number.isInteger(Number(repo_id)) || !base || !title) return res.status(400).json({ error: tr(lang, "task.fieldsRequired") });
  if (agent != null && !isAgentKind(agent)) return res.status(400).json({ error: "请选择有效的 Agent。" });
  const agentKind = asAgentKind(agent);
  const { result: advertised } = await runNodeJson(host, ["list", "--json"]);
  const supported = advertised?.agents?.map((a: any) => a.id) || ["claude", "codex", "kimi"];
  if (!supported.includes(agentKind)) return res.status(409).json({ error: "请先更新目标设备节点，再使用该 Agent。" });
  const spec = {
    repo_id: Number(repo_id),
    base,
    title,
    prompt: prompt || null,
    agent: agentKind,
    model: req.body?.model ?? req.body?.agent_model ?? null,
    provider_id: agentKind === "claude" && provider_id ? Number(provider_id) : null,
    references: req.body?.references,
  };
  const { out, result } = await runNodeJson(host, ["create", b64Json(spec)]);
  if (!result) return sendMissingNodeCommand(req, res, "create", out);
  if (result.ok) return res.json({ id: result.id, session: result.session, work_branch: result.workBranch, node: host.id });
  if (result.error === "repoNotFound") return res.status(404).json({ error: tr(lang, "repo.notFound") });
  if (result.error === "repoNotReady") return res.status(409).json({ error: tr(lang, "repo.status", { status: result.message || "unknown" }) });
  if (result.error === "invalidReference") return res.status(400).json({ error: result.message });
  return res.status(500).json({ error: result.message || result.error });
});

// Same runtime attachment on a remote owner. The controller sends ids + branch
// only; the node resolves its own catalog, mirror, worktree, agent and session.
app.post("/api/nodes/:hostId/tasks/:taskId/references", async (req, res) => {
  const host = remoteHost(req, res);
  if (!host) return;
  const taskId = Number(req.params.taskId);
  if (!Number.isInteger(taskId)) return res.status(400).json({ error: "invalid task id" });
  const { out, result } = await runNodeJson(host, ["add-reference", String(taskId), b64Json(req.body ?? {})]);
  if (!result) return sendMissingNodeCommand(req, res, "add-reference", out);
  if (!result.ok) return sendReferenceFailure(req, res, result);
  res.json(result);
});

app.post("/api/nodes/:hostId/tasks/local", async (req, res) => {
  const lang = langFromReq(req);
  const host = remoteHost(req, res);
  if (!host) return;
  const { out, result } = await runNodeJson(host, [
    "create-local", "--cwd", String(req.body?.cwd ?? ""), "--title", String(req.body?.title ?? ""),
  ]);
  if (!result) return sendMissingNodeCommand(req, res, "create-local", out);
  if (result.ok) return res.json({ id: result.id, session: result.session, node: host.id });
  if (result.error === "cwdMissing") return res.status(400).json({ error: tr(lang, "task.cwdMissing", { cwd: String(req.body?.cwd ?? "") }) });
  return res.status(500).json({ error: result.message || result.error });
});

// Rename a node-owned task on the node that owns its DB + manifest. The title is
// base64-JSON encoded for the CLI hop so whitespace, quotes and leading dashes
// survive SSH argv unchanged.
app.patch("/api/nodes/:hostId/tasks/:taskId", async (req, res) => {
  const lang = langFromReq(req);
  const host = remoteHost(req, res);
  if (!host) return;
  const taskId = Number(req.params.taskId);
  if (!Number.isInteger(taskId)) return res.status(400).json({ error: "invalid task id" });
  const title = String(req.body?.title ?? "").trim();
  if (!title) return res.status(400).json({ error: tr(lang, "task.titleRequired") });
  const { out, result } = await runNodeJson(host, ["rename", String(taskId), b64Json({ title })]);
  if (!result) return sendMissingNodeCommand(req, res, "rename", out);
  if (result.ok) return res.json({ ok: true, title: result.title });
  if (result.error === "empty") return res.status(400).json({ error: tr(lang, "task.titleRequired") });
  if (result.error === "notFound") return res.status(404).json({ error: tr(lang, "notFound") });
  return res.status(500).json({ error: result.message || result.error || "rename failed" });
});

// Raw bytes travel over SSH stdin; B resolves the task, writes the file, updates
// git excludes and pastes the reference into its own tmux session.
app.post("/api/nodes/:hostId/tasks/:taskId/paste-image", express.raw({ type: "image/*", limit: "25mb" }), async (req, res) => {
  const host = remoteHost(req, res);
  if (!host) return;
  const taskId = Number(req.params.taskId);
  if (!Number.isInteger(taskId)) return res.status(400).json({ error: "invalid task id" });
  const { out, result } = await runNodeJson(
    host,
    ["paste-image", String(taskId), String(req.headers["content-type"] || "")],
    req.body as Buffer,
  );
  if (!result) return sendMissingNodeCommand(req, res, "paste-image", out);
  if (!result.ok) return sendPasteFailure(req, res, result);
  res.json(result);
});

app.post("/api/nodes/:hostId/tasks/:taskId/upload-image", express.raw({ type: "image/*", limit: "25mb" }), async (req, res) => {
  const host = remoteHost(req, res);
  if (!host) return;
  const taskId = Number(req.params.taskId);
  if (!Number.isInteger(taskId)) return res.status(400).json({ error: "invalid task id" });
  const { out, result } = await runNodeJson(host, ["upload-image", String(taskId), String(req.headers["content-type"] || "")], req.body as Buffer);
  if (!result) return sendMissingNodeCommand(req, res, "upload-image", out);
  if (!result.ok) return sendPasteFailure(req, res, result);
  res.json(result);
});

// Provider catalog on a remote node. The controller only relays these calls; the
// provider rows and tokens live in the same DB as the tasks that will use them.
app.get("/api/nodes/:hostId/providers", async (req, res) => {
  const host = remoteHost(req, res);
  if (!host) return;
  const { result } = await runNodeJson(host, ["providers-list"]);
  if (!result || !result.ok) return res.status(502).json({ error: result?.error || "node providers failed" });
  // Older nodes returned full provider rows. Re-project on A as a second guard
  // so credentials and endpoint coordinates never reach A's browser.
  res.json(providerSummaries(result.providers));
});

app.post("/api/nodes/:hostId/providers/test", async (req, res) => {
  const host = remoteHost(req, res);
  if (!host) return;
  const { result } = await runNodeJson(host, ["providers-test", b64Json(req.body ?? {})]);
  if (result?.ok) return res.json({ ok: true });
  res.status(400).json({ error: result?.error || "node provider test failed" });
});

app.post("/api/nodes/:hostId/providers", async (req, res) => {
  const host = remoteHost(req, res);
  if (!host) return;
  const { result } = await runNodeJson(host, ["providers-create", b64Json(req.body ?? {})]);
  if (result?.ok) return res.json({ id: result.id });
  res.status(400).json({ error: result?.error || "node provider save failed" });
});

app.delete("/api/nodes/:hostId/providers/:id", async (req, res) => {
  const host = remoteHost(req, res);
  if (!host) return;
  const { result } = await runNodeJson(host, ["providers-delete", String(req.params.id)]);
  if (result?.ok) return res.json({ ok: true });
  res.status(400).json({ error: result?.error || "node provider delete failed" });
});

// Relay a lifecycle verb to the node that owns the task. The controller never
// mutates fleet task rows itself: the node owns their DB, sessions, worktrees,
// provider configuration and manifests.
async function relayNodeTaskAction(req: Request, res: Response, verb: "stop" | "resume" | "cleanup" | "delete-task") {
  const lang = langFromReq(req);
  const host = remoteHost(req, res);
  if (!host) return;
  const taskId = Number(req.params.taskId);
  if (!Number.isInteger(taskId)) return res.status(400).json({ error: "invalid task id" });
  const out = await runNodeCommand(host, [verb, String(taskId)]);
  const result = parseNodeJson(out.stdout);
  if (!result) {
    if (isUnknownTdspCommand(`${out.stderr}\n${out.stdout}`, verb)) {
      return res.status(409).json({
        code: "nodeUpdateRequired",
        error: tr(lang, "host.nodeUpdateRequired"),
      });
    }
    return res.status(502).json({ error: `node ${verb} failed: ${(out.stderr || "no result").slice(0, 300)}` });
  }
  if (result.ok) return res.json(result);

  const known: Record<string, string> = {
    notFound: tr(lang, "notFound"),
    notResumable: tr(lang, "task.notResumable"),
    worktreeGone: tr(lang, "task.worktreeGone"),
    worktreeExists: tr(lang, "task.worktreeExists"),
  };
  const status = result.error === "notFound" ? 404
    : ["notResumable", "worktreeGone", "worktreeExists"].includes(result.error) ? 409
    : 500;
  return res.status(status).json({ error: result.message || known[result.error] || result.error || `${verb} failed` });
}

// Stop a live task, keeping its worktree in the node's archived list.
app.post("/api/nodes/:hostId/tasks/:taskId/stop", (req, res) => {
  return relayNodeTaskAction(req, res, "stop");
});

// Archived-task operations, symmetric with the controller-local task routes.
app.post("/api/nodes/:hostId/tasks/:taskId/resume", (req, res) => {
  return relayNodeTaskAction(req, res, "resume");
});

app.post("/api/nodes/:hostId/tasks/:taskId/cleanup", (req, res) => {
  return relayNodeTaskAction(req, res, "cleanup");
});

app.delete("/api/nodes/:hostId/tasks/:taskId", (req, res) => {
  return relayNodeTaskAction(req, res, "delete-task");
});

// ---------- sessions (raw tmux, incl. orphans) ----------
app.get("/api/sessions", async (_req, res) => {
  const names = await listSessions(localRunner);
  const known = new Set(
    listOwnedTasks(db).filter((task) => task.status !== "cleaned")
      .map((r) => r.session)
  );
  res.json(names.map((name) => ({ name, orphan: !known.has(name) })));
});

app.post("/api/sessions/:name/kill", async (req, res) => {
  const lang = langFromReq(req);
  const name = req.params.name;
  if (!SESSION_RE.test(name)) return res.status(400).json({ error: tr(lang, "session.invalid") });
  const task = listOwnedTasks(db).find((candidate) => candidate.session === name);
  // An orphan (no owner-local task row) may be a live session from another
  // Switchyard instance sharing this machine's tmux server. Refuse to kill it
  // unless explicitly forced.
  if (!task && req.body?.force !== true) {
    return res.status(409).json({ error: tr(lang, "session.orphanRefused", { name }) });
  }
  const removeWt = req.body?.removeWorktree !== false; // default: also delete worktree
  await killSession(localRunner, name);

  let removedWorktree = false;
  if (task) {
    if (removeWt) {
      const repo = getRepo.get(task.repo_id) as Repo | undefined;
      for (const reference of listTaskReferences(db, task.id)) {
        const referenceRepo = getRepo.get(reference.repo_id) as Repo | undefined;
        if (referenceRepo?.mirror_path && reference.worktree_path) {
          await removeWorktree(localRunner, referenceRepo.mirror_path, reference.worktree_path);
        }
      }
      for (const root of referenceRootPaths(DATA_DIR, task.id, task.worktree_path)) {
        await localRunner.rmrf(root);
      }
      removeTaskReferenceRows(db, task.id);
      if (repo?.mirror_path) await removeWorktree(localRunner, repo.mirror_path, task.worktree_path, task.work_branch);
      db.prepare("UPDATE tasks SET status='cleaned' WHERE id=?").run(task.id);
      syncTaskManifest(task.id);
      removedWorktree = true;
    } else {
      db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(task.id);
      syncTaskManifest(task.id);
    }
  }
  res.json({ ok: true, removedWorktree });
});

// ---------- hosts (registered node transports) ----------
app.get("/api/hosts", (_req, res) => {
  // Local machine first. Filesystem/bootstrap coordinates stay server-side;
  // the browser only needs identity, transport label and liveness.
  const hosts = db.prepare("SELECT * FROM hosts ORDER BY (kind='local') DESC, id DESC").all() as Host[];
  res.json(hosts.map(publicHost));
});

app.post("/api/hosts", async (req, res) => {
  const { name, target, kind } = req.body ?? {};
  if (!name || !target) return res.status(400).json({ error: "name and target required" });
  const k = kind === "mosh" ? "mosh" : "ssh";
  const cleanTarget = String(target).trim();
  const profile = typeof req.body?.profile === "string" ? req.body.profile.trim() : "";
  let tdspBin: string | null = null;

  // Advanced/canary path: the operator already installed an isolated profile on
  // B. Verify that exact node API before recording B, so A can never silently
  // fall back to B's canonical tdsp or controller-owned state.
  if (profile) {
    if (!validProfileName(profile)) {
      return res.status(400).json({ error: "profile must be 1-32 lowercase letters, numbers, or hyphens" });
    }
    try {
      const runner = new RemoteRunner(cleanTarget);
      const home = (await runner.exec("sh", ["-c", 'printf %s "$HOME"'])).trim();
      if (!home.startsWith("/")) throw new Error("remote home is unavailable");
      tdspBin = path.posix.join(home, ".task-dispatcher", "profiles", profile, "bin", "tdsp");
      const check = await runNodeCommand(
        { kind: k, target: cleanTarget, tdsp_bin: tdspBin },
        ["list", "--json"],
        { timeoutMs: 30_000 },
      );
      const payload = parseNodeJson(check.stdout);
      if (!check.ok || typeof payload?.schema_version !== "number") {
        return res.status(409).json({
          code: "profileUnavailable",
          error: `Switchyard profile "${profile}" is not ready on the target; run tdsp install --profile ${profile} there first`,
        });
      }
    } catch {
      return res.status(409).json({
        code: "profileUnavailable",
        error: `could not reach Switchyard profile "${profile}" on the target`,
      });
    }
  }

  const info = db.prepare("INSERT INTO hosts (name, target, kind, tdsp_bin, connection_source) VALUES (?,?,?,?, 'manual')")
    .run(String(name).trim(), cleanTarget, k, tdspBin);
  const id = Number(info.lastInsertRowid);
  probeHost(getHost.get(id) as Host); // probe right away so it goes online fast (fire-and-forget)
  res.json({ id, profile: profile || null, ready: !!tdspBin });
});

// Run a shell script ON a machine via `ssh target sh -s`, fed over STDIN. This is
// the bootstrap probe transport: stdin-fed avoids the nested-quote trap where the
// remote shell would expand `$(fnm env)` before our script ever runs. No timeout —
// npm install is deliberately long; bootstrap is a foreground, user-initiated op.
function sshRun(target: string): (script: string) => Promise<{ ok: boolean; stdout: string }> {
  return (script) =>
    new Promise((resolve) => {
      const c = spawnChild(SSH_BIN, [...SSH_BASE_ARGS, target, "sh -s"]);
      let out = "";
      c.stdout.on("data", (d) => (out += d));
      c.on("close", (code) => resolve({ ok: code === 0, stdout: out }));
      c.on("error", () => resolve({ ok: false, stdout: "" }));
      c.stdin.on("error", () => {});
      c.stdin.write(script);
      c.stdin.end();
    });
}

// Install tdsp onto a remote machine and record its wrapper path (tdsp_bin) so the
// fleet view can reach it and control can sink to it. Stages the app source (no
// node_modules — npm install rebuilds native modules for the target's arch), then
// runs the bootstrap sequence. Foreground: the response returns when it's done.
app.post("/api/hosts/:id/bootstrap", async (req, res) => {
  const lang = langFromReq(req);
  const host = getHost.get(req.params.id) as Host | undefined;
  if (!host) return res.status(404).json({ error: tr(lang, "notFound") });
  if (host.kind === "local") return res.status(400).json({ error: "the local machine needs no bootstrap" });
  if (host.status !== "online") return res.status(409).json({ error: tr(lang, "host.offline") });

  const runner = transportRunnerFor(host);
  const home = (await runner.exec("sh", ["-c", 'echo "$HOME"']).catch(() => "")).trim();
  if (!home) return res.status(502).json({ error: "could not resolve the machine's home dir" });

  // the repo the target clones from if it has no code yet = THIS controller's own
  // git origin. So a fresh machine gets the same switchyard A is running.
  const originUrl = (await localRunner.exec("git", ["-C", ROOT, "remote", "get-url", "origin"]).catch(() => "")).trim();
  if (!originUrl) return res.status(500).json({ error: "couldn't read this controller's git origin to clone from" });

  try {
    const result = await bootstrapMachine({
      home,
      originUrl,
      run: sshRun(host.target),
      override: typeof req.body?.nodeOverride === "string" && req.body.nodeOverride.trim() ? req.body.nodeOverride.trim() : undefined,
    });
    if (!result.ok) return res.status(500).json({ error: result.error });
    db.prepare("UPDATE hosts SET tdsp_bin=? WHERE id=?").run(result.binPath, host.id);
    res.json({ ok: true, strategy: result.strategy, nodeVersion: result.nodeVersion, cloned: result.cloned });
  } catch (e: any) {
    res.status(500).json({ error: String(e?.message || e) });
  }
});

// Self-update is another node-local verb: A requests it, B updates its own install.
app.post("/api/hosts/:id/update", async (req, res) => {
  const lang = langFromReq(req);
  const host = getHost.get(req.params.id) as Host | undefined;
  if (!host || host.kind === "local") return res.status(404).json({ error: tr(lang, "notFound") });
  if (!host.tdsp_bin) return res.status(409).json({ code: "switchyardRequired", error: "Switchyard is not installed on this node" });
  if (offline(host)) return res.status(409).json({ error: tr(lang, "host.offline") });
  const out = await runNodeCommand(host, ["update", "--json"], { timeoutMs: 10 * 60 * 1000 });
  const result = parseNodeJson(out.stdout);
  if (!result) return sendMissingNodeCommand(req, res, "update", out);
  if (!result.ok) return res.status(500).json({ error: result.error || "update failed" });
  res.json({ ok: true, head: result.head, log: result.head || "updated" });
});

app.delete("/api/hosts/:id", (req, res) => {
  const host = getHost.get(req.params.id) as Host | undefined;
  if (host?.kind === "local") return res.status(409).json({ error: "cannot delete the local machine" });
  if (host?.managed_ssh === 1 && host.node_id) {
    try { removeSwitchyardKey(host.node_id); } catch {}
  }
  db.prepare("DELETE FROM hosts WHERE id=?").run(req.params.id);
  res.json({ ok: true });
});

// ---------- providers (alternate model backends for claude) ----------
app.get("/api/providers", (_req, res) => {
  res.json(providersForList(db));
});

// format + reachability check WITHOUT saving — drives the web's green/red light.
// 200 == reachable; 400 carries the reason so the UI can show it.
app.post("/api/providers/test", async (req, res) => {
  const r = await checkProvider(req.body ?? {});
  if (r.ok) return res.json({ ok: true });
  res.status(400).json({ error: r.error });
});

app.post("/api/providers", async (req, res) => {
  // re-run the same gate on save, so only a reachable provider can ever land in
  // the DB even if a client skips the test button.
  const r = await insertCheckedProvider(db, req.body ?? {});
  if (!r.ok) return res.status(400).json({ error: r.error });
  res.json({ id: r.id });
});

app.delete("/api/providers/:id", (req, res) => {
  // tasks that used this provider fall back to the default claude login on their
  // next resume (provider_id -> NULL), rather than dangling at a gone row.
  clearProviderFromOwnedTasks(db, req.params.id);
  db.prepare("DELETE FROM providers WHERE id=?").run(req.params.id);
  res.json({ ok: true });
});

}
