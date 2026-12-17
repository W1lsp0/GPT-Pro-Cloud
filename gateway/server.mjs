import http from "node:http";
import { randomUUID } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { extname, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import httpProxy from "http-proxy";
import { createSessionToken, readSession, createLoginLimiter, createSessionStore } from "../lib/auth.mjs";
import { parseInstances } from "../lib/instances.mjs";
import { createDeskRegistry, provisionDesk, retireDesk } from "../lib/desks.mjs";
import { createDockerClient, deskContainerName, ensureDeskContainer, removeDeskContainer } from "../lib/docker.mjs";
import { createUserStore } from "../lib/users.mjs";
import { createPresence } from "../lib/presence.mjs";
import { createSocketHub, kickLiveSession } from "../lib/kick.mjs";
import { evaluateInDesk, waitForDesk, peekClipboard, isShareUrl, SHARE_CLICK, TAB_CLIP_READ, READ_PROJECT_URL, projectOnboardScript, listSeatProjectLinks, sleep } from "../lib/chrome.mjs";
import { applyDeskProxyEnvironmentLive } from "../lib/proxy.mjs";
import { applyDeskBrowserKindLive, normalizeBrowserResetMode, resetDeskBrowserLive, syncDeskBrowserKind } from "../lib/browser-control.mjs";
import { inspectDeskBrowserEnvironment, waitForDeskRuntime } from "../lib/browser-status.mjs";
import { assessLiveBrowserProbe, probeDeskBrowser } from "../lib/browser-probe.mjs";
import { importChatGptSession } from "../lib/session-import.mjs";
import { createSeatRegistry, DESKTOP_SEAT_ID, heldByDesktopView, parseTabSeatCap, publicSeat } from "../lib/seats.mjs";
import { applyDeskCdpLive, attachSeatTarget, closeTarget, createParkedChatGPTTab, createWorkspaceWindow, deskBrowsers, deskBrowserWs, evaluateOnTarget, forgetDeskBrowser, listDeskTargets, normalizeWorkspaceUrl, parkTargetWindow, showTargetWindow, targetExists } from "../lib/cdp.mjs";
import { createSeatJailRegistry, navigateSeatToUrl, pickNamedProjectHref, projectUrlFromOnboard, seatStartUrl } from "../lib/project-jail.mjs";
import { startSeatScreencast } from "../lib/screencast.mjs";
import { probeDeskProxyLocation } from "./proxy-location.mjs";
import { applyTabPastePlan, tabPastePlan } from "../lib/tab-paste.mjs";
import { applyDeskUpload, armFileChooser, createChooserRegistry, FILE_TOO_BIG, FILE_UPLOAD_FAIL } from "../lib/file-chooser.mjs";
import { stageDeskUpload } from "../lib/desk-files.mjs";
import { automateChatGpt, conversationDetails, createAutomationLimiter, normalizeAutomationRequest, selectAutomationTarget } from "../lib/chatgpt-automation.mjs";
import { WebSocketServer } from "ws";

const PORT = Number(process.env.PORT || 8080);
const AUTH_USER = process.env.AUTH_USER || "admin";
const AUTH_PASSWORD = String(process.env.AUTH_PASSWORD || "").trim(); // 可选：留空走首次访问向导
const SEED = parseInstances(process.env.INSTANCES || "a,b");
const registry = createDeskRegistry(SEED);
const docker = createDockerClient({
  socketPath: process.env.DOCKER_SOCKET || "/var/run/docker.sock",
  templateName: process.env.DESKTOP_TEMPLATE || "gpt-pro-cloud-a",
});
const VNC_USER = process.env.VNC_USER || "abc";
const VNC_PASSWORD = process.env.VNC_PASSWORD || "";
const COOKIE = "gpc_session";
const DESK = "gpc_desk";
const TTL_MS = 14 * 24 * 60 * 60 * 1000;
const WEB = join(dirname(fileURLToPath(import.meta.url)), "web");

const USERS_FILE = process.env.USERS_FILE || "/data/users.json";
const users = createUserStore({
  file: USERS_FILE,
  adminUser: AUTH_USER,
  adminPassword: AUTH_PASSWORD,
  deskIds: SEED.map((i) => i.id),
  // Fallback proxy for every account without a proxy record of its own.
  defaultProxy: String(process.env.DEFAULT_PROXY || "").trim(),
});
for (const id of users.extraDeskIds()) registry.add(id);
const presence = createPresence();
const seats = createSeatRegistry({ cap: parseTabSeatCap(process.env.TAB_SEATS_MAX) });
const jails = createSeatJailRegistry();
const sessions = createSessionStore({ file: join(dirname(USERS_FILE), "sessions.json"), ttlMs: TTL_MS });
const liveSockets = createSocketHub();
const liveSeatSockets = new Map();
/** seatId → Set of whole-desktop (VNC) sockets. */
const liveVncSockets = new Map();
const seatWss = new WebSocketServer({ noServer: true });
const loginLimiter = createLoginLimiter({ maxFails: 10, windowMs: 15 * 60 * 1000 });
const deskCdpLocks = new Map();
const choosers = createChooserRegistry();
const fileWatches = new Map();
const deskLocationLocks = new Map();
const automationJobs = new Map();
const automationLimiter = createAutomationLimiter({ maxPerDesk: 3 });
const FILE_BODY_MAX = 18 * 1024 * 1024;
const AUTOMATION_JOB_TTL_MS = 60 * 60 * 1000;
/** Yield so a second /open can create a tab before assist grabs the debugger. */
const ONBOARD_YIELD_MS = 1500;
const FILE_PIPE_WAIT_MS = 15_000;
/** How long startup waits for a desktop to answer before postponing its sync. */
const DESK_RUNTIME_WAIT_MS = 90_000;

function statusError(message, status, code) {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  return error;
}

/**
 * The desktop kills Chromium on every environment change, so the debugger is
 * down for a moment. Wait until it answers again before reading the page.
 */
async function waitForDeskDebugger(id, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://desktop-${id}:9223/json/version`, { signal: AbortSignal.timeout(2_000) });
      if (r.ok) return true;
    } catch {
      /* Chromium is still restarting */
    }
    await sleep(400);
  }
  return false;
}

async function synchronizeDeskProxyEnvironment(id, proxy) {
  if (deskLocationLocks.has(id)) throw statusError("这个账号正在同步代理环境，请稍候", 409);
  const operation = (async () => {
    const cleared = users.setDeskBrowserProfile(id, {});
    try {
      await applyDeskProxyEnvironmentLive(id, {
        proxy,
        browserProfile: cleared,
        pending: !!proxy,
      });
    } catch {
      throw statusError("代理已保存且旧环境记录已清除，但账号容器暂时不可达", 502);
    }
    if (!proxy) return cleared;

    let profile;
    let lastError;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      // Each retry starts a fresh Chromium; never probe while it is still coming up.
      forgetDeskBrowser(id);
      if (!(await waitForDeskDebugger(id))) {
        lastError = new Error("浏览器没有在 30 秒内启动完成");
        await sleep(1500);
        continue;
      }
      try {
        profile = await probeDeskProxyLocation(id);
        break;
      } catch (error) {
        lastError = error;
        if (attempt < 2) await sleep(1500);
      }
    }
    if (!profile) {
      throw statusError(
        `新代理定位失败，账号已暂停且不会打开 ChatGPT：${lastError?.message || "无法识别代理位置"}`,
        502,
      );
    }
    try {
      await applyDeskProxyEnvironmentLive(id, {
        proxy,
        browserProfile: profile,
        pending: false,
      });
    } catch {
      throw statusError("新环境已识别，但账号容器应用失败；账号继续保持暂停", 502);
    }
    forgetDeskBrowser(id);
    return users.setDeskBrowserProfile(id, profile);
  })();
  deskLocationLocks.set(id, operation);
  try {
    return await operation;
  } finally {
    if (deskLocationLocks.get(id) === operation) deskLocationLocks.delete(id);
  }
}

async function withDeskCdp(id, fn) {
  const prev = deskCdpLocks.get(id) || Promise.resolve();
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  deskCdpLocks.set(
    id,
    prev.then(() => gate),
  );
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
  }
}

async function rememberProjectUrl(uid, deskId, name, raw) {
  const url = projectUrlFromOnboard({ url: raw });
  const patch = { projectReady: true, projectName: name, projectDesk: deskId };
  if (url) patch.projectUrl = url;
  users.update(uid, patch);
  return url || users.projectUrlOn(uid, deskId);
}

async function resolveOnboardUrl(id, result, targetId) {
  const fromResult = projectUrlFromOnboard(result);
  if (fromResult) return fromResult;
  try {
    const href = await evaluateInDesk(id, READ_PROJECT_URL, 8000, { targetId });
    return projectUrlFromOnboard({ url: href });
  } catch {
    return "";
  }
}

async function armSeatProjectJail(seat, home) {
  if (!seat?.id || !home) return;
  seat.projectUrl = home;
  try {
    await jails.arm(seat, home);
  } catch {
    /* jail is best-effort — page assist still ran */
  }
}

async function runOnboard(id, name, { create = true, targetId } = {}) {
  await waitForDesk(id, 45000, { targetId });
  let last = { ok: false, error: "工作区还没准备好" };
  for (let i = 0; i < 3; i++) {
    last = await withDeskCdp(id, () => evaluateInDesk(id, projectOnboardScript(name, { create }), 28000, { targetId }));
    if (last?.ok) return last;
    if (!create && last?.error === "找不到项目") {
      last = await withDeskCdp(id, () =>
        evaluateInDesk(id, projectOnboardScript(name, { create: true }), 28000, { targetId }),
      );
      if (last?.ok) return last;
    }
    await sleep(1500);
  }
  return last;
}

/**
 * Persist the named project's URL even when projectReady is already true,
 * navigate the seat there, and arm the jail. Do not skip because readyOn.
 */
async function lockSeatToProject(id, user, targetId) {
  const name = String(user.username || "").trim();
  const uid = user?.id;
  if (!name || !uid) return { ok: false, error: "没有用户名" };
  await waitForDesk(id, 45000, { targetId });
  let home = "";
  let action = "opened";
  for (let i = 0; i < 3; i++) {
    home = users.projectUrlOn(uid, id);
    if (!home) {
      const links = await withDeskCdp(id, () => listSeatProjectLinks(id, targetId));
      home = pickNamedProjectHref(name, links);
    }
    if (!home) {
      const r = await runOnboard(id, name, { create: true, targetId });
      if (r?.ok) {
        action = r.action || "opened";
        home = await resolveOnboardUrl(id, r, targetId);
        if (!home) {
          const links = await withDeskCdp(id, () => listSeatProjectLinks(id, targetId));
          home = pickNamedProjectHref(name, links);
        }
      }
    }
    if (home) break;
    await sleep(1500);
  }
  if (!home) return { ok: false, error: "找不到项目" };
  home = await rememberProjectUrl(uid, id, name, home);
  if (!home) return { ok: false, error: "找不到项目" };
  const seat = targetId
    ? seats.list(id).find((candidate) => candidate.userId === uid && candidate.targetId === targetId)
    : seats.ofUser(id, uid);
  if (targetId) {
    await withDeskCdp(id, () => navigateSeatToUrl(id, targetId, home)).catch(() => {});
  }
  if (seat) await armSeatProjectJail(seat, home);
  return { ok: true, url: home, action };
}

function kickOnboard(id, user, targetId) {
  const name = String(user.username || "").trim();
  if (!name) return;
  const t = setTimeout(() => {
    lockSeatToProject(id, user, targetId).catch(() => {});
  }, ONBOARD_YIELD_MS);
  t.unref?.();
}

async function closeSeatTab(seat) {
  if (seat?.id) jails.stop(seat.id);
  dropSeatSockets(seat);
  if (seat?.mode === "tab" && seat.targetId) {
    await closeTarget(seat.deskId, seat.targetId).catch(() => {});
  }
}

function trackVncSocket(seatId, socket) {
  if (!seatId || !socket) return;
  if (!liveVncSockets.has(seatId)) liveVncSockets.set(seatId, new Set());
  liveVncSockets.get(seatId).add(socket);
  const forget = () => {
    const set = liveVncSockets.get(seatId);
    set?.delete(socket);
    if (!set?.size) liveVncSockets.delete(seatId);
  };
  socket.on?.("close", forget);
  socket.on?.("error", forget);
}

/** A released seat must not keep a stream or a desktop connection alive. */
function dropSeatSockets(seat) {
  if (!seat?.id) return;
  for (const [map, how] of [[liveVncSockets, "destroy"], [liveSeatSockets, "close"]]) {
    const set = map.get(seat.id);
    if (!set) continue;
    for (const socket of [...set]) {
      try {
        socket[how]();
      } catch {
        /* already gone */
      }
    }
    map.delete(seat.id);
  }
}

/** The whole desktop shows every window on the desk: only its seat holder may open it. */
function vncSeatOf(deskId, userId) {
  return seats.list(deskId).find((seat) => seat.userId === userId && seat.mode === "vnc") || null;
}

/**
 * The full browser must show what the member was looking at: move their own
 * page windows back onto the desktop. False when a window could not be shown,
 * so the caller can refuse instead of opening a desktop without the page.
 */
async function showWorkspaceWindows(id, userId, current = "") {
  const mine = seats.list(id).filter((seat) => seat.userId === userId && seat.mode === "tab" && seat.targetId);
  if (!mine.length) return true;
  let cdp;
  try {
    cdp = await deskBrowsers.get(id);
  } catch {
    return false;
  }
  let alive = new Set();
  try {
    const listed = await cdp.send("Target.getTargets");
    alive = new Set((listed.targetInfos || []).map((t) => t.targetId || t.id));
  } catch {
    return false;
  }
  let shown = true;
  for (const seat of mine) {
    // A window the member closed has nothing left to show.
    if (!alive.has(seat.targetId)) continue;
    if (!(await showTargetWindow(cdp, seat.targetId, { maximized: seat.targetId === current }).catch(() => false))) shown = false;
  }
  return shown;
}

/** Back to a page window: its browser window leaves the desktop again. */
async function parkWorkspaceWindows(id, userId) {
  const mine = seats.list(id).filter((seat) => seat.userId === userId && seat.mode === "tab" && seat.targetId);
  if (!mine.length) return;
  let cdp;
  try {
    cdp = await deskBrowsers.get(id);
  } catch {
    return;
  }
  for (const seat of mine) {
    await parkTargetWindow(cdp, seat.targetId).catch(() => {});
  }
}

function stopFileWatch(userId) {
  const watch = fileWatches.get(userId);
  fileWatches.delete(userId);
  try {
    watch?.dispose?.();
  } catch {
    /* ignore */
  }
}

async function findChatGptTargetId(deskId) {
  try {
    const pages = await listDeskTargets(deskId);
    const chat =
      pages.find((t) => t.type === "page" && /chatgpt\.com/i.test(t.url || "")) ||
      pages.find((t) => t.type === "page");
    return chat?.id || "";
  } catch {
    return "";
  }
}

async function ensureExclusiveFilePipe(deskId, { enable = true } = {}) {
  try {
    await deskBrowserWs(deskId);
    return true;
  } catch {
    /* old desktop images start Chromium without a debugger until .gpc-cdp=1 */
  }
  if (!enable) return false;
  try {
    await applyDeskCdpLive(deskId, true);
  } catch {
    return false;
  }
  const t0 = Date.now();
  while (Date.now() - t0 < FILE_PIPE_WAIT_MS) {
    try {
      await deskBrowserWs(deskId);
      return true;
    } catch {
      await sleep(400);
    }
  }
  return false;
}

async function watchExclusiveFileChooser(deskId, user, { enablePipe = true, targetId = "" } = {}) {
  stopFileWatch(user.id);
  const ready = await ensureExclusiveFilePipe(deskId, { enable: enablePipe });
  if (!ready) return;
  // The member's own window, never someone else's page.
  const chosen = targetId || (await findChatGptTargetId(deskId));
  if (!chosen) return;
  const attached = await attachSeatTarget(deskId, chosen);
  const armed = await armFileChooser({
    send: (method, params, sid) => attached.cdp.send(method, params, sid ?? attached.sessionId),
    on: (fn) => attached.cdp.on(fn),
    sessionId: attached.sessionId,
    onOpened: (info) => {
      choosers.set(deskId, user.id, { ...info, targetId: chosen });
    },
  });
  fileWatches.set(user.id, {
    deskId,
    dispose() {
      try {
        armed.dispose?.();
      } catch {
        /* ignore */
      }
      Promise.resolve(attached.release?.()).catch(() => {});
      choosers.clear(deskId, user.id);
    },
  });
}

async function readFileUploadBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > FILE_BODY_MAX) {
      const err = new Error(FILE_TOO_BIG);
      err.status = 413;
      throw err;
    }
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error("无法上传文件");
    err.status = 400;
    throw err;
  }
}

async function handleDeskFileUpload(deskId, user, body, seatTargetId = "") {
  const pending = choosers.get(deskId, user.id);
  const cancel = !!body.cancel;
  let targetId = seatTargetId || pending?.targetId || "";
  if (!targetId && !cancel && Array.isArray(body.files) && body.files.length) {
    targetId = await findChatGptTargetId(deskId);
  }
  try {
    const out = await applyDeskUpload({
      files: body.files,
      cancel,
      drop: body.drop && typeof body.drop === "object" ? body.drop : null,
      pending,
      targetId,
      attach: (tid) => attachSeatTarget(deskId, tid),
      stage: (files) => stageDeskUpload(deskId, files, { docker, containerName: deskContainerName(deskId) }),
    });
    if (out.ok || cancel) choosers.clear(deskId, user.id);
    return out;
  } catch (e) {
    return { ok: false, error: e.message || FILE_UPLOAD_FAIL, status: e.status || 502 };
  }
}

function publicAutomationJob(job) {
  const out = {
    id: job.id,
    deskId: job.deskId,
    status: job.status,
    createdAt: job.createdAt,
  };
  if (job.conversationUrl) out.conversationUrl = job.conversationUrl;
  if (job.workspaceId) out.workspaceId = job.workspaceId;
  if (job.startedAt) out.startedAt = job.startedAt;
  if (job.completedAt) out.completedAt = job.completedAt;
  if (job.result) out.result = job.result;
  if (job.error) {
    out.error = job.error;
    out.code = job.code || "AUTOMATION_FAILED";
  }
  return out;
}

function expireAutomationJob(job) {
  const timer = setTimeout(() => {
    if (automationJobs.get(job.id) === job) automationJobs.delete(job.id);
  }, AUTOMATION_JOB_TTL_MS);
  timer.unref?.();
}

async function listAutomationTargets(deskId) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt) {
      forgetDeskBrowser(deskId);
      await sleep(700);
    }
    try {
      return await listDeskTargets(deskId);
    } catch (error) {
      lastError = error;
    }
  }

  // A transient inspector failure must not restart Chromium and discard the
  // user's current tab. Only enable CDP after repeated direct reconnects fail.
  const ready = await ensureExclusiveFilePipe(deskId);
  if (ready) {
    forgetDeskBrowser(deskId);
    await sleep(700);
    try {
      return await listDeskTargets(deskId);
    } catch (error) {
      lastError = error;
    }
  }
  throw statusError(lastError?.message || "无法连接当前 ChatGPT 页面", 502, "CHATGPT_CONNECT_FAILED");
}

async function startAutomationJob(deskId, user, request) {
  const selected = selectAutomationTarget({
    targets: await listAutomationTargets(deskId),
    seats: seats.list(deskId),
    userId: user.id,
    workspaceId: request.workspaceId,
    conversationUrl: request.conversationUrl,
  });
  const job = {
    id: randomUUID(),
    deskId,
    userId: user.id,
    conversationUrl: selected.conversationUrl,
    workspaceId: selected.workspaceId || "",
    targetId: selected.targetId || "",
    seatId: selected.seatId || "",
    status: "queued",
    createdAt: new Date().toISOString(),
  };
  const slot = automationLimiter.acquire(deskId, job);
  if (!slot.ok) throw statusError(slot.error, 409, slot.code);
  let reserved;
  try {
    let seat = seats.list(deskId).find((item) => item.targetId && item.targetId === selected.targetId && item.userId === user.id);
    if (!seat) {
      const workspaceId = randomUUID();
      seats.decide(deskId, user, { workspace: true, workspaceId });
      reserved = seats.claim(deskId, user, { mode: "tab", workspaceId, targetId: selected.targetId });
      seat = reserved;
    }
    job.workspaceId = seat.workspaceId || "";
    job.seatId = seat.id;
  } catch (error) {
    automationLimiter.release(deskId, job.id);
    throw error;
  }
  automationJobs.set(job.id, job);

  Promise.resolve()
    .then(async () => {
      job.status = "running";
      job.startedAt = new Date().toISOString();
      let target;
      try {
        target = selected.targetId ? selected : await createWorkspaceWindow(deskId, selected.conversationUrl);
        job.targetId = target.targetId;
        if (reserved) reserved.targetId = target.targetId;
        automationLimiter.bindTarget(deskId, job.id, target.targetId);
        job.result = await automateChatGpt({
          ...request,
          conversationUrl: selected.conversationUrl,
          expectedPageUrl: selected.pageUrl || "",
          timeoutMs: request.timeoutSeconds * 1000,
          targetId: target.targetId,
          attach: (targetId) => attachSeatTarget(deskId, targetId),
          stage: (files) => stageDeskUpload(deskId, files, {
            docker,
            containerName: deskContainerName(deskId),
          }),
        });
      } catch (error) {
        if (reserved && (!target || error?.code === "CONVERSATION_NOT_OPEN")) {
          seats.release(reserved.id);
          if (target && !selected.reused) await closeTarget(deskId, target.targetId).catch(() => {});
        }
        throw error;
      }
      job.status = "completed";
    })
    .catch((error) => {
      job.status = "failed";
      job.error = error?.message || "自动问答失败";
      job.code = error?.code || "AUTOMATION_FAILED";
    })
    .finally(() => {
      job.completedAt = new Date().toISOString();
      automationLimiter.release(deskId, job.id);
      expireAutomationJob(job);
    });

  return publicAutomationJob(job);
}

async function releaseUserSeats(userId) {
  stopFileWatch(userId);
  const released = seats.releaseByUser(userId);
  await Promise.all(released.map((s) => closeSeatTab(s)));
  return released;
}

function validWorkspaceId(value) {
  const id = String(value || "").trim();
  return /^[A-Za-z0-9_-]{8,80}$/.test(id) ? id : "";
}

function windowCountsFor(user) {
  return Object.fromEntries(registry.all()
    .filter((desk) => users.canOpen(user, desk.id))
    .map((desk) => [desk.id, seats.tabCount(desk.id)]));
}

function seatForRequest(url, deskId, user) {
  const requested = String(url.searchParams.get("seat") || "").trim();
  if (!requested) return seats.ofUser(deskId, user.id);
  const seat = seats.get(requested);
  return seat?.deskId === deskId && seat.userId === user.id ? seat : undefined;
}

function trackSeatSocket(seatId, socket) {
  if (!seatId || !socket) return;
  if (!liveSeatSockets.has(seatId)) liveSeatSockets.set(seatId, new Set());
  liveSeatSockets.get(seatId).add(socket);
  const forget = () => {
    const set = liveSeatSockets.get(seatId);
    set?.delete(socket);
    if (!set?.size) liveSeatSockets.delete(seatId);
  };
  socket.on?.("close", forget);
  socket.on?.("error", forget);
}

const proxy = httpProxy.createProxyServer({ ws: true, changeOrigin: true, xfwd: true });
proxy.on("proxyReq", (proxyReq) => {
  if (!VNC_PASSWORD) return;
  proxyReq.setHeader("Authorization", `Basic ${Buffer.from(`${VNC_USER}:${VNC_PASSWORD}`).toString("base64")}`);
});
proxy.on("proxyRes", (proxyRes) => {
  proxyRes.headers["permissions-policy"] = "clipboard-read=*, clipboard-write=*";
  delete proxyRes.headers["cross-origin-embedder-policy"];
  delete proxyRes.headers["cross-origin-opener-policy"];
  delete proxyRes.headers["cross-origin-resource-policy"];
});
proxy.on("error", (err, _req, res) => {
  console.error("proxy error:", err.message);
  if (res && !res.headersSent && typeof res.writeHead === "function") {
    res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
    res.end("暂时无法连接");
  }
});

function parseCookie(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function getSession(req) {
  const rec = readSession(sessions, parseCookie(req.headers.cookie)[COOKIE], Date.now(), TTL_MS);
  if (!rec) return null;
  const user = users.get(rec.userId);
  if (!user || user.disabled) return null;
  return { ...rec, user };
}

function clientIp(req) {
  // 经 Cloudflare Tunnel 时源地址是本机，真实来源在 CF-Connecting-IP；
  // 直连入口只在内网（BIND_ADDR 绑内网地址），伪造该头无利可图。
  return String(req.headers["cf-connecting-ip"] || req.socket?.remoteAddress || "unknown");
}

function json(res, status, body) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "same-origin",
  });
  res.end(JSON.stringify(body));
}

function setCookie(res, name, value, maxAge) {
  const prev = res.getHeader("set-cookie");
  const list = prev ? (Array.isArray(prev) ? prev : [prev]) : [];
  list.push(`${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`);
  res.setHeader("set-cookie", list);
}

const BODY_LIMIT = 1024 * 1024;

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > BODY_LIMIT) throw new Error("body too large");
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return Object.fromEntries(new URLSearchParams(raw));
  }
}

const PANEL_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' https://fonts.googleapis.com",
  "font-src https://fonts.gstatic.com",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "frame-src 'self'",
  "frame-ancestors 'self'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

function serveStatic(res, pathname) {
  const file = pathname === "/" ? "index.html" : pathname.slice(1);
  const full = join(WEB, file);
  if (!full.startsWith(WEB) || !existsSync(full)) return false;
  const types = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8" };
  const headers = {
    "content-type": types[extname(full)] || "application/octet-stream",
    "cache-control": "no-store",
    "permissions-policy": "clipboard-read=*, clipboard-write=*",
    "x-content-type-options": "nosniff",
    "referrer-policy": "same-origin",
  };
  if (extname(full) === ".html" || pathname === "/") headers["content-security-policy"] = PANEL_CSP;
  res.writeHead(200, headers);
  res.end(readFileSync(full));
  return true;
}

/**
 * The desktop's browser was replaced. Nothing may keep pointing at the old
 * one: the cached debugger connection goes and tab streams are dropped (the
 * new browser stays on a blank page, so nothing is reopened). Seats stay, so
 * the whole-desktop viewer keeps their exclusive session and nobody can slip in.
 */
function afterBrowserReplaced(id) {
  forgetDeskBrowser(id);
  const occupants = seats.list(id);
  for (const seat of occupants) {
    if (seat.mode === "vnc") {
      stopFileWatch(seat.userId);
      continue;
    }
    jails.stop(seat.id);
    const set = liveSeatSockets.get(seat.id);
    if (!set) continue;
    for (const socket of [...set]) {
      try {
        socket.close();
      } catch {
        /* ignore */
      }
    }
  }
  const vncSeats = occupants.filter((seat) => seat.mode === "vnc");
  if (vncSeats.length) {
    // The file-chooser pipe was attached to the old browser. Re-arm it once
    // the new one answers: this only talks to DevTools and opens no page.
    waitForDeskDebugger(id)
      .then((ready) => {
        if (!ready) return;
        for (const seat of vncSeats) {
          if (seats.get(seat.id) !== seat) continue;
          watchExclusiveFileChooser(id, { id: seat.userId, username: seat.username }, { enablePipe: false }).catch(() => {});
        }
      })
      .catch(() => {});
  }
}

async function handleApi(req, res, url, sess) {
  if (url.pathname === "/api/setup" && req.method === "GET") {
    return json(res, 200, { needed: !users.hasAdmin() });
  }
  if (url.pathname === "/api/setup" && req.method === "POST") {
    if (users.hasAdmin()) return json(res, 403, { error: "已完成初始化" });
    const body = await readBody(req);
    try {
      const user = users.createAdmin({ username: body.username, password: body.password });
      const token = createSessionToken();
      sessions.set(token, { userId: user.id, expires: Date.now() + TTL_MS });
      setCookie(res, COOKIE, token, Math.floor(TTL_MS / 1000));
      console.log(`setup: admin ${user.username} created ip=${clientIp(req)}`);
      return json(res, 200, { user });
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
  }
  if (url.pathname === "/api/login" && req.method === "POST") {
    const body = await readBody(req);
    const ip = clientIp(req);
    const key = `${ip}|${String(body.username || "").trim().slice(0, 64)}`;
    if (loginLimiter.blocked(key)) {
      console.warn(`login blocked (rate limit) user=${body.username} ip=${ip}`);
      return json(res, 429, { error: "尝试次数过多，请 15 分钟后再试" });
    }
    const user = users.login(body.username, body.password);
    if (!user) {
      loginLimiter.fail(key);
      console.warn(`login fail user=${body.username} ip=${ip}`);
      return json(res, 401, { error: "用户名或密码错误" });
    }
    loginLimiter.ok(key);
    console.log(`login ok user=${user.username} ip=${ip}`);
    const token = createSessionToken();
    sessions.set(token, { userId: user.id, expires: Date.now() + TTL_MS });
    setCookie(res, COOKIE, token, Math.floor(TTL_MS / 1000));
    return json(res, 200, { user });
  }
  if (url.pathname === "/api/logout" && req.method === "POST") {
    const token = parseCookie(req.headers.cookie)[COOKIE];
    if (token) sessions.delete(token);
    setCookie(res, COOKIE, "", 0);
    setCookie(res, DESK, "", 0);
    return json(res, 200, { ok: true });
  }
  if (!sess) return json(res, 401, { error: "未登录" });
  if (url.pathname === "/api/me") return json(res, 200, { user: sess.user, settings: users.settings() });
  if (url.pathname === "/api/settings" && req.method === "GET") return json(res, 200, { settings: users.settings() });
  if (url.pathname === "/api/admin/settings" && req.method === "POST") {
    if (sess.user.role !== "admin") return json(res, 403, { error: "没有权限" });
    const body = await readBody(req);
    return json(res, 200, { settings: users.setSettings(body) });
  }
  if (url.pathname === "/api/admin/browser-status" && req.method === "GET") {
    if (sess.user.role !== "admin") return json(res, 403, { error: "没有权限" });
    const desks = await Promise.all(
      registry.all().map((desk) =>
        inspectDeskBrowserEnvironment({
          id: desk.id,
          name: users.deskNameOf(desk.id) || desk.name,
          proxy: users.deskProxyOf(desk.id),
          browserProfile: users.deskBrowserProfileOf(desk.id),
        }),
      ),
    );
    return json(res, 200, { desks, checkedAt: new Date().toISOString() });
  }
  if (url.pathname === "/api/admin/browser-probe" && req.method === "POST") {
    if (sess.user.role !== "admin") return json(res, 403, { error: "没有权限" });
    const desks = await Promise.all(
      registry.all().map(async (desk) => {
        const name = users.deskNameOf(desk.id) || desk.name;
        const browserProfile = users.deskBrowserProfileOf(desk.id);
        try {
          const live = await probeDeskBrowser(desk.id);
          return { id: desk.id, name, ...assessLiveBrowserProbe(live, browserProfile) };
        } catch (error) {
          return {
            id: desk.id,
            name,
            status: "unavailable",
            checks: {},
            observed: {},
            error: error?.message || String(error),
          };
        }
      }),
    );
    return json(res, 200, { desks, checkedAt: new Date().toISOString() });
  }
  if (url.pathname === "/api/desks") {
    const isAdmin = sess.user.role === "admin";
    const desks = registry
      .all()
      .filter((d) => users.canOpen(sess.user, d.id))
      .map((d) => ({
        id: d.id,
        name: users.deskNameOf(d.id) || d.name,
        cdp: users.deskCdpOn(d.id),
        ...(isAdmin
          ? {
              proxy: users.deskProxyOf(d.id),
              browserProfile: users.deskBrowserProfileOf(d.id),
              extra: users.isExtraDesk(d.id),
            }
          : {}),
      }));
    return json(res, 200, {
      desks,
      seatCap: seats.cap,
      ...(isAdmin ? { proxyPresets: users.proxyPresets(), defaultProxy: users.defaultDeskProxy() } : {}),
    });
  }
  if (url.pathname === "/api/admin/desks" && req.method === "POST") {
    if (sess.user.role !== "admin") return json(res, 403, { error: "没有权限" });
    const body = await readBody(req);
    try {
      const desk = await provisionDesk({
        users,
        registry,
        name: body.name,
        id: body.id,
        sharing: "isolated",
        browserType: "chatgpt",
        ensure: (id) => ensureDeskContainer(id, docker, { enableCdp: users.deskCdpOn(id), browserKind: "chatgpt" }),
      });
      // A new account inherits the deployment's default proxy and gets its
      // environment derived before anyone can open it.
      const defaultProxy = users.defaultDeskProxy();
      if (defaultProxy && !users.deskProxyOf(desk.id)) {
        users.setDeskProxy(desk.id, defaultProxy);
      }
      const inheritedProxy = users.deskProxyOf(desk.id);
      if (inheritedProxy) {
        try {
          await synchronizeDeskProxyEnvironment(desk.id, inheritedProxy);
          console.log(`desk ${desk.id}: environment synced from default proxy`);
        } catch (e) {
          // The account stays quarantined; Settings → 重新同步 can retry.
          console.error(`desk ${desk.id}: default proxy environment sync failed: ${e.message}`);
        }
      }
      let cookieImported = false;
      let cookieError = "";
      const session = typeof body.session === "string" ? body.session.trim() : "";
      if (session) {
        let lastError;
        for (let attempt = 0; attempt < 20; attempt += 1) {
          try {
            await withDeskCdp(desk.id, () => importChatGptSession(desk.id, session));
            cookieImported = true;
            break;
          } catch (error) {
            lastError = error;
            if (/Cookie|Session|格式|只允许|没有找到/i.test(error?.message || "")) break;
            await sleep(500);
          }
        }
        if (!cookieImported) cookieError = lastError?.message || "Cookie 导入失败，请稍后在设置中重试";
      }
      console.log(`desk added id=${desk.id} name=${desk.name} by=${sess.user.username} ip=${clientIp(req)}`);
      return json(res, 200, { desk, cookieImported, ...(cookieError ? { cookieError } : {}) });
    } catch (e) {
      return json(res, e.status || 400, { error: e.message });
    }
  }
  const rename = url.pathname.match(/^\/api\/admin\/desks\/([a-z0-9-]+)$/);
  const autoLocation = url.pathname.match(/^\/api\/admin\/desks\/([a-z0-9-]+)\/auto-location$/);
  const sessionImport = url.pathname.match(/^\/api\/admin\/desks\/([a-z0-9-]+)\/session$/);
  if (sessionImport && req.method === "POST") {
    if (sess.user.role !== "admin") return json(res, 403, { error: "没有权限" });
    const id = sessionImport[1];
    if (!registry.has(id)) return json(res, 404, { error: "账号不存在" });
    try {
      const body = await readBody(req);
      const result = await withDeskCdp(id, () => importChatGptSession(id, body.session));
      console.log(`chatgpt session imported desk=${id} cookies=${result.imported} by=${sess.user.username} ip=${clientIp(req)}`);
      return json(res, 200, { ok: true, ...result });
    } catch (error) {
      return json(res, 400, { error: error?.message || "Session 导入失败" });
    }
  }
  if (autoLocation && req.method === "POST") {
    if (sess.user.role !== "admin") return json(res, 403, { error: "没有权限" });
    const id = autoLocation[1];
    if (!registry.has(id)) return json(res, 404, { error: "账号不存在" });
    if (!users.deskProxyOf(id)) return json(res, 400, { error: "请先为这个账号保存固定代理" });
    try {
      const browserProfile = await synchronizeDeskProxyEnvironment(id, users.deskProxyOf(id));
      console.log(`proxy location applied desk=${id} country=${browserProfile.countryCode || "?"} by=${sess.user.username}`);
      return json(res, 200, { ok: true, browserProfile });
    } catch (error) {
      return json(res, error?.status || 502, { error: error?.message || "无法识别代理位置" });
    }
  }
  if (rename && req.method === "DELETE") {
    if (sess.user.role !== "admin") return json(res, 403, { error: "没有权限" });
    const id = rename[1];
    try {
      for (const v of presence.list(id)) {
        if (v.id) kickLiveSession({ sessions, presence, sockets: liveSockets, seats }, v.id);
      }
      const parked = seats.releaseDesk(id);
      await Promise.all(parked.map((s) => closeSeatTab(s)));
      presence.clear(id);
      const desk = await retireDesk({
        users,
        registry,
        id,
        remove: (deskId) => removeDeskContainer(deskId, docker),
      });
      console.log(`desk removed id=${desk.id} by=${sess.user.username} ip=${clientIp(req)}`);
      return json(res, 200, { ok: true, desk });
    } catch (e) {
      return json(res, e.status || 400, { error: e.message });
    }
  }
  if (rename && req.method === "PATCH") {
    if (sess.user.role !== "admin") return json(res, 403, { error: "没有权限" });
    if (!registry.has(rename[1])) return json(res, 404, { error: "账号不存在" });
    try {
      const body = await readBody(req);
      if (body && "cdp" in body && body.cdp) return json(res, 400, { error: "多人分屏暂未开放" });
      if (body && "browserProfile" in body) {
        return json(res, 400, { error: "浏览器环境由固定代理自动同步，不能单独修改" });
      }
      const out = { ok: true };
      if ("name" in body) out.name = users.renameDesk(rename[1], body.name) || registry.get(rename[1]).name;
      // Profile sharing and website type are no longer mutable desk settings.
      // Old clients may still send them, so ignore those fields safely.
      if ("proxy" in body) {
        if (deskLocationLocks.has(rename[1])) return json(res, 409, { error: "这个账号正在同步代理环境，请稍候" });
        const proxy = users.setDeskProxy(rename[1], body.proxy);
        try {
          out.browserProfile = await synchronizeDeskProxyEnvironment(rename[1], proxy);
        } catch (error) {
          return json(res, error?.status || 502, { error: error?.message || "代理环境同步失败" });
        }
        out.proxy = proxy;
      }
      if ("cdp" in body) out.cdp = users.setDeskCdp(rename[1], false);
      return json(res, 200, out);
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
  }
  if (url.pathname === "/api/admin/proxies" && req.method === "POST") {
    if (sess.user.role !== "admin") return json(res, 403, { error: "没有权限" });
    try {
      const body = await readBody(req);
      const ids = registry.ids();
      const busy = ids.filter((id) => deskLocationLocks.has(id));
      if (busy.length) return json(res, 409, { error: "有账号正在同步代理环境，请稍候", failed: busy });
      const proxy = users.setAllDeskProxies(body.proxy);
      for (const id of ids) users.setDeskBrowserProfile(id, {});
      const failed = [];
      for (const id of ids) {
        try {
          await synchronizeDeskProxyEnvironment(id, proxy);
        } catch {
          failed.push(id);
        }
      }
      if (failed.length) {
        return json(res, 502, {
          error: failed.length === ids.length
            ? "代理已保存且旧环境已清除，但所有账号同步失败；这些账号保持暂停"
            : "代理已保存且旧环境已清除，但部分账号同步失败；失败账号保持暂停",
          proxy,
          failed,
        });
      }
      return json(res, 200, { ok: true, proxy, desks: ids.length });
    } catch (e) {
      return json(res, e.status || 400, { error: e.message });
    }
  }
  if (url.pathname === "/api/presence") {
    const all = presence.all();
    const windowCounts = windowCountsFor(sess.user);
    if (sess.user.role === "admin") return json(res, 200, { presence: all, windowCounts });
    const mine = {};
    for (const d of registry.all()) {
      if (users.canOpen(sess.user, d.id) && all[d.id]) mine[d.id] = all[d.id];
    }
    return json(res, 200, { presence: mine, windowCounts });
  }
  if (url.pathname === "/api/presence/beat" && req.method === "POST") {
    const body = await readBody(req);
    const deskId = String(body.deskId || parseCookie(req.headers.cookie)[DESK] || "");
    if (!users.canOpen(sess.user, deskId)) return json(res, 403, { error: "没有访问权限" });
    const requestedSeat = String(body.seatId || "").trim();
    const seat = requestedSeat
      ? seats.get(requestedSeat)
      : seats.ofUser(deskId, sess.user.id);
    if (requestedSeat && (!seat || seat.deskId !== deskId || seat.userId !== sess.user.id)) {
      return json(res, 404, { error: "工作台已经关闭" });
    }
    if (seat) seats.beat(seat.id);
    return json(res, 200, { viewers: presence.beat(deskId, sess.user), seat: publicSeat(seat), windowCount: seats.tabCount(deskId) });
  }
  if (url.pathname === "/api/presence/leave" && req.method === "POST") {
    const body = await readBody(req);
    const requestedSeat = String(body.seatId || "").trim();
    if (requestedSeat) {
      const seat = seats.get(requestedSeat);
      if (seat && seat.userId === sess.user.id) {
        seats.release(seat.id);
        if (seat.mode === "vnc") stopFileWatch(sess.user.id);
        await closeSeatTab(seat);
        if (!seats.list(seat.deskId).some((candidate) => candidate.userId === sess.user.id)) {
          presence.leave(seat.deskId, sess.user.id);
        }
      }
    } else {
      await releaseUserSeats(sess.user.id);
      presence.leaveAll(sess.user.id);
    }
    return json(res, 200, { ok: true, presence: presence.all() });
  }
  const resetApi = url.pathname.match(/^\/api\/desks\/([a-z0-9-]+)\/browser-reset$/);
  if (resetApi && req.method === "POST") {
    const id = resetApi[1];
    if (!users.canOpen(sess.user, id) || !registry.has(id)) return json(res, 403, { error: "没有访问权限" });
    // Restarting the browser drops every open workspace on this desk.
    if (deskLocationLocks.has(id)) return json(res, 409, { error: "这个账号正在同步代理环境，请稍候" });
    const running = [...automationJobs.values()].some((job) => job.deskId === id && ["queued", "running"].includes(job.status));
    if (running) return json(res, 409, { error: "有自动问答任务正在运行，请等它结束再重置" });
    let mode;
    try {
      mode = normalizeBrowserResetMode((await readBody(req)).mode);
    } catch (error) {
      return json(res, 400, { error: error.message });
    }
    if (sess.user.role !== "admin") {
      return json(res, 403, { error: "重启或重置浏览器只有管理员可以执行" });
    }
    const occupiedByOthers =
      seats.list(id).some((seat) => seat.userId !== sess.user.id) ||
      presence.list(id).some((viewer) => viewer.id && viewer.id !== sess.user.id);
    if (occupiedByOthers) {
      return json(res, 409, { error: "有其他成员正在使用这个账号，不能重置浏览器" });
    }
    try {
      await resetDeskBrowserLive(id, { mode });
    } catch (error) {
      // A hard reset can fail after the old browser is already gone. Nothing
      // may keep pointing at it, or the next operation fails once for nothing.
      if (error?.browserReplaced === true) afterBrowserReplaced(id);
      return json(res, 502, { error: error.message || "无法重置浏览器", browserReplaced: error?.browserReplaced === true });
    }
    afterBrowserReplaced(id);
    console.log(`browser reset desk=${id} mode=${mode} by=${sess.user.username} ip=${clientIp(req)}`);
    return json(res, 200, { ok: true, mode, blank: true });
  }
  const open = url.pathname.match(/^\/api\/desks\/([a-z0-9-]+)\/open$/);
  if (open && req.method === "POST") {
    const id = open[1];
    if (!users.canOpen(sess.user, id) || !registry.has(id)) return json(res, 403, { error: "没有访问权限" });
    const body = await readBody(req);
    const rawWorkspaceId = String(body.workspaceId || "").trim();
    const workspaceId = validWorkspaceId(rawWorkspaceId);
    if ((rawWorkspaceId && !workspaceId) || workspaceId === DESKTOP_SEAT_ID) return json(res, 400, { error: "工作台标识无效" });
    let requestedStartUrl;
    try {
      requestedStartUrl = normalizeWorkspaceUrl(body.startUrl);
    } catch (error) {
      return json(res, 400, { error: error.message, code: "INVALID_START_URL" });
    }
    const workspace = !!workspaceId;
    const browserProfile = users.deskBrowserProfileOf(id);
    if (
      users.deskProxyOf(id) &&
      (!browserProfile.timezone || !browserProfile.locale || browserProfile.latitude == null || browserProfile.longitude == null)
    ) {
      return json(res, 409, {
        error: "代理环境尚未同步完成，已暂停打开这个账号；请让管理员在设置中重新同步",
        code: "ENVIRONMENT_PENDING",
      });
    }
    // The whole desktop shows every window on the account, so it is exclusive:
    // one member at a time, and only while nobody else is using the account.
    // It is the same browser and the same profile as the page view.
    if (body.view === "desktop" || !workspace) {
      const others = [...presence.list(id), ...seats.list(id)].some((occupant) => {
        const occupantId = occupant.userId || occupant.id;
        return occupantId && occupantId !== sess.user.id;
      });
      if (others) {
        return json(res, 409, { error: "有其他成员正在使用这个账号，不能切换到完整浏览器", code: "DESKTOP_BUSY" });
      }
      const current = workspaceId ? seats.ofWorkspace(id, sess.user.id, workspaceId)?.targetId || "" : "";
      if (!(await showWorkspaceWindows(id, sess.user.id, current))) {
        return json(res, 502, { error: "没能把你的窗口切到完整浏览器，请稍后再试" });
      }
      const seat = seats.claim(id, sess.user, { mode: "vnc", workspaceId: DESKTOP_SEAT_ID });
      setCookie(res, DESK, id, Math.floor(TTL_MS / 1000));
      presence.beat(id, sess.user);
      try {
        // Best effort, and never with the fallback that would restart the
        // browser the member is about to look at.
        await watchExclusiveFileChooser(id, sess.user, { enablePipe: false, targetId: current });
      } catch {
        /* file pipe is best-effort — the desktop still opens */
      }
      return json(res, 200, { ok: true, id, mode: "vnc", startUrl: "", seat: publicSeat(seat), cap: seats.cap });
    }
    // One view at a time for the same member: opening a page window hands the
    // desktop back, so the full browser is not left connected behind them.
    // Their page windows stay open; they just leave the desktop again.
    const ownDesktop = vncSeatOf(id, sess.user.id);
    if (ownDesktop) {
      seats.release(ownDesktop.id);
      stopFileWatch(sess.user.id);
      dropSeatSockets(ownDesktop);
      await parkWorkspaceWindows(id, sess.user.id);
    }
    if (users.deskSharingOf(id) === "isolated") {
      const occupiedByOther = [...presence.list(id), ...seats.list(id)].some((occupant) => {
        const occupantId = occupant.userId || occupant.id;
        return occupantId && occupantId !== sess.user.id;
      });
      if (occupiedByOther) {
        return json(res, 409, {
          error: "这个浏览器环境当前已有其他成员使用，请先断开原窗口",
          code: "PROFILE_ISOLATED",
        });
      }
    }
    const cdp = users.deskCdpOn(id);
    const extraOccupants = presence.list(id).map((v) => ({ userId: v.id }));
    let decision;
    try {
      decision = seats.decide(id, sess.user, { cdp, workspace, workspaceId, extraOccupants });
    } catch (e) {
      return json(res, e.status || 409, { error: e.message, cap: seats.cap, code: e.code });
    }
    const claimedTargetIds = seats.list(id).map((s) => s.targetId).filter(Boolean);
    const projectUrl = cdp ? users.projectUrlOn(sess.user.id, id) : "";
    const startUrl = body.startUrl ? requestedStartUrl : seatStartUrl({ cdp, projectUrl });
    let seat;
    if (decision.attach) {
      seat = decision.seat || (workspaceId ? seats.ofWorkspace(id, sess.user.id, workspaceId) : seats.ofUser(id, sess.user.id));
      if (seat?.mode === "tab") {
        if (workspace && !seat.targetId) {
          for (let attempt = 0; attempt < 40 && !seat.targetId; attempt += 1) {
            await sleep(100);
            const current = seats.ofWorkspace(id, sess.user.id, workspaceId);
            if (!current) break;
            seat = current;
          }
        }
        const alive = await targetExists(id, seat.targetId);
        if (!alive) {
          try {
            const created = workspace
              ? await createWorkspaceWindow(id, startUrl)
              : await createParkedChatGPTTab(id, { claimedTargetIds, startUrl });
            seat = seats.claim(id, sess.user, { mode: "tab", targetId: created.targetId, projectUrl, workspaceId });
          } catch (e) {
            return json(res, 502, { error: e.message || "无法创建分屏席位，请稍后再试" });
          }
        } else {
          seats.claim(id, sess.user, { projectUrl, workspaceId });
          seats.beat(seat.id);
        }
      } else {
        seats.beat(seat.id);
      }
    } else if (decision.mode === "tab") {
      let created;
      let reserved;
      try {
        reserved = seats.claim(id, sess.user, { mode: "tab", projectUrl, workspaceId });
        created = workspace
          ? await createWorkspaceWindow(id, startUrl)
          : await createParkedChatGPTTab(id, { claimedTargetIds, startUrl });
      } catch (e) {
        if (reserved) seats.release(reserved.id);
        return json(res, e.status || 502, { error: e.message || "无法创建分屏席位，请稍后再试", cap: seats.cap, code: e.code });
      }
      try {
        seat = seats.claim(id, sess.user, { mode: "tab", targetId: created.targetId, projectUrl, workspaceId });
      } catch (e) {
        await closeTarget(id, created.targetId).catch(() => {});
        if (reserved) seats.release(reserved.id);
        return json(res, e.status || 409, { error: e.message, cap: seats.cap });
      }
    } else {
      seat = seats.claim(id, sess.user, { mode: "vnc", workspaceId });
    }
    setCookie(res, DESK, id, Math.floor(TTL_MS / 1000));
    presence.beat(id, sess.user);
    if (cdp && projectUrl) armSeatProjectJail(seat, projectUrl).catch(() => {});
    if (cdp) kickOnboard(id, sess.user, seat?.targetId);
    if (seat?.mode === "vnc") {
      try {
        await watchExclusiveFileChooser(id, sess.user);
      } catch {
        /* file pipe is best-effort — exclusive VNC still opens */
      }
    }
    return json(res, 200, { ok: true, id, mode: seat.mode, startUrl, seat: publicSeat(seat), cap: seats.cap });
  }
  const ime = url.pathname.match(/^\/api\/desks\/([a-z0-9-]+)\/ime$/);
  if (ime && (req.method === "GET" || req.method === "POST")) {
    const id = ime[1];
    if (!users.canOpen(sess.user, id) || !registry.has(id)) return json(res, 403, { error: "没有访问权限" });
    const seat = seatForRequest(url, id, sess.user);
    if (url.searchParams.has("seat") && !seat) return json(res, 404, { error: "工作台已经关闭" });
    if (seat?.mode === "tab") return json(res, 409, { error: "分屏模式不使用桌面输入法" });
    try {
      const options = req.method === "POST"
        ? { method: "POST", headers: { "content-type": "text/plain" }, body: "toggle" }
        : { method: "GET" };
      const r = await fetch(`http://desktop-${id}:18790/ime`, options);
      const data = await r.json().catch(() => ({}));
      if (!r.ok) return json(res, 502, { error: "中文输入法暂不可用", ...data });
      return json(res, 200, data);
    } catch {
      return json(res, 502, { error: "中文输入法暂不可用" });
    }
  }
  const paste = url.pathname.match(/^\/api\/desks\/([a-z0-9-]+)\/paste$/);
  if (paste && req.method === "POST") {
    const id = paste[1];
    if (!users.canOpen(sess.user, id) || !registry.has(id)) return json(res, 403, { error: "没有访问权限" });
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    if (!body.length) return json(res, 400, { error: "空内容" });
    if (body.length > 8 * 1024 * 1024) return json(res, 413, { error: "太大了" });
    const ct = String(req.headers["content-type"] || "text/plain; charset=utf-8");
    const tab = seatForRequest(url, id, sess.user);
    if (url.searchParams.has("seat") && !tab) return json(res, 404, { error: "工作台已经关闭" });
    if (tab?.mode === "tab") {
      const plan = tabPastePlan(ct, body);
      if (plan.error) return json(res, plan.status || 400, { error: plan.error });
      try {
        const attached = await attachSeatTarget(id, tab.targetId);
        try {
          const out = await applyTabPastePlan(
            (method, params) => attached.cdp.send(method, params, attached.sessionId),
            plan,
          );
          if (!out.ok) return json(res, out.status || 400, { error: out.error || "无法粘贴" });
          return json(res, 200, { ok: true, scoped: "tab", kind: out.kind });
        } finally {
          await attached.release();
        }
      } catch {
        return json(res, 502, { error: "无法粘贴" });
      }
    }
    try {
      const r = await fetch(`http://desktop-${id}:18790/`, {
        method: "POST",
        headers: { "content-type": ct, "content-length": String(body.length) },
        body,
      });
      if (!r.ok) return json(res, 502, { error: "无法粘贴" });
      return json(res, 200, { ok: true });
    } catch {
      return json(res, 502, { error: "无法粘贴" });
    }
  }
  const filesApi = url.pathname.match(/^\/api\/desks\/([a-z0-9-]+)\/files$/);
  if (filesApi && req.method === "POST") {
    const id = filesApi[1];
    if (!users.canOpen(sess.user, id) || !registry.has(id)) return json(res, 403, { error: "没有访问权限" });
    let body;
    try {
      body = await readFileUploadBody(req);
    } catch (e) {
      return json(res, e.status || 400, { error: e.message || FILE_UPLOAD_FAIL });
    }
    const seat = seatForRequest(url, id, sess.user);
    if (url.searchParams.has("seat") && !seat) return json(res, 404, { error: "工作台已经关闭" });
    const out = await handleDeskFileUpload(id, sess.user, body, seat?.mode === "tab" ? seat.targetId : "");
    if (!out.ok) return json(res, out.status || 502, { error: out.error || FILE_UPLOAD_FAIL });
    return json(res, 200, { ok: true, kind: out.kind || (out.cancelled ? "cancel" : "file") });
  }
  const workspaceApi = url.pathname.match(/^\/api\/desks\/([a-z0-9-]+)\/(workspaces|conversation)$/);
  if (workspaceApi && req.method === "GET") {
    const id = workspaceApi[1];
    if (!users.canOpen(sess.user, id) || !registry.has(id)) return json(res, 403, { error: "没有访问权限" });
    const requested = url.searchParams.get("seat");
    const owned = seats.list(id).filter(
      (seat) => seat.userId === sess.user.id && seat.workspaceId && seat.workspaceId !== DESKTOP_SEAT_ID,
    );
    const selected = workspaceApi[2] === "conversation" ? owned.filter((seat) => seat.id === requested) : owned;
    if (workspaceApi[2] === "conversation" && !selected.length) return json(res, 404, { error: "工作台已经关闭" });
    try {
      const targets = selected.length ? await listDeskTargets(id) : [];
      const workspaces = selected.map((seat) => {
        const target = targets.find((item) => item.id === seat.targetId);
        return { workspaceId: seat.workspaceId, seatId: seat.id, deskId: id, available: !!target, pageUrl: target?.url || "", ...conversationDetails(target) };
      });
      return json(res, 200, workspaceApi[2] === "conversation" ? { workspace: workspaces[0] } : { workspaces });
    } catch (error) {
      return json(res, 502, { error: error.message || "无法读取窗口信息" });
    }
  }
  const automationApi = url.pathname.match(/^\/api\/desks\/([a-z0-9-]+)\/automation$/);
  if (automationApi && req.method === "POST") {
    const id = automationApi[1];
    if (!users.canOpen(sess.user, id) || !registry.has(id)) return json(res, 403, { error: "没有访问权限" });
    let body;
    try {
      body = await readFileUploadBody(req);
      const request = normalizeAutomationRequest(body);
      const job = await startAutomationJob(id, sess.user, request);
      return json(res, 202, { job });
    } catch (error) {
      return json(res, error?.status || 400, { error: error?.message || "无法创建自动任务", code: error?.code });
    }
  }
  const automationJobApi = url.pathname.match(/^\/api\/desks\/([a-z0-9-]+)\/automation\/([0-9a-f-]+)$/i);
  if (automationJobApi && req.method === "GET") {
    const id = automationJobApi[1];
    if (!users.canOpen(sess.user, id) || !registry.has(id)) return json(res, 403, { error: "没有访问权限" });
    const job = automationJobs.get(automationJobApi[2]);
    if (!job || job.deskId !== id || job.userId !== sess.user.id) return json(res, 404, { error: "自动任务不存在" });
    return json(res, 200, { job: publicAutomationJob(job) });
  }
  const chooserApi = url.pathname.match(/^\/api\/desks\/([a-z0-9-]+)\/file-chooser$/);
  if (chooserApi && req.method === "GET") {
    const id = chooserApi[1];
    if (!users.canOpen(sess.user, id) || !registry.has(id)) return json(res, 403, { error: "没有访问权限" });
    const seat = seatForRequest(url, id, sess.user);
    if (!seat) return json(res, 404, { error: "工作台已经关闭" });
    const opened = await choosers.wait(id, sess.user.id, 20_000);
    if (!opened) return json(res, 200, { open: false });
    return json(res, 200, { open: true, mode: opened.mode || "selectSingle" });
  }
  const copy = url.pathname.match(/^\/api\/desks\/([a-z0-9-]+)\/copy$/);
  if (copy && req.method === "POST") {
    const id = copy[1];
    if (!users.canOpen(sess.user, id) || !registry.has(id)) return json(res, 403, { error: "没有访问权限" });
    const tab = seatForRequest(url, id, sess.user);
    if (url.searchParams.has("seat") && !tab) return json(res, 404, { error: "工作台已经关闭" });
    if (tab?.mode === "tab") {
      try {
        const text = await evaluateOnTarget(id, tab.targetId, TAB_CLIP_READ);
        const buf = Buffer.from(String(text || ""), "utf8");
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
        res.end(buf);
        return;
      } catch {
        return json(res, 502, { error: "无法复制" });
      }
    }
    try {
      const r = await fetch(`http://desktop-${id}:18790/grab`, { method: "POST" });
      if (!r.ok) return json(res, 502, { error: "无法复制" });
      const buf = Buffer.from(await r.arrayBuffer());
      const ct = r.headers.get("content-type") || "text/plain; charset=utf-8";
      res.writeHead(200, { "content-type": ct, "cache-control": "no-store" });
      res.end(buf);
      return;
    } catch {
      return json(res, 502, { error: "无法复制" });
    }
  }
  const peek = url.pathname.match(/^\/api\/desks\/([a-z0-9-]+)\/peek$/);
  if (peek && req.method === "GET") {
    const id = peek[1];
    if (!users.canOpen(sess.user, id) || !registry.has(id)) return json(res, 403, { error: "没有访问权限" });
    const tab = seatForRequest(url, id, sess.user);
    if (url.searchParams.has("seat") && !tab) return json(res, 404, { error: "工作台已经关闭" });
    if (tab?.mode === "tab") {
      try {
        const text = await evaluateOnTarget(id, tab.targetId, TAB_CLIP_READ);
        const buf = Buffer.from(String(text || ""), "utf8");
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
        res.end(buf);
        return;
      } catch {
        return json(res, 502, { error: "无法读取剪贴板" });
      }
    }
    try {
      const { ct, buf } = await peekClipboard(id);
      res.writeHead(200, { "content-type": ct, "cache-control": "no-store" });
      res.end(buf);
      return;
    } catch {
      return json(res, 502, { error: "无法读取剪贴板" });
    }
  }
  const share = url.pathname.match(/^\/api\/desks\/([a-z0-9-]+)\/share$/);
  if (share && req.method === "POST") {
    const id = share[1];
    if (!users.canOpen(sess.user, id) || !registry.has(id)) return json(res, 403, { error: "没有访问权限" });
    if (!users.deskCdpOn(id)) return json(res, 403, { error: "这个号未开多人分屏，页面协助需要开启调试口" });
    try {
      const tab = seatForRequest(url, id, sess.user);
      if (url.searchParams.has("seat") && !tab) return json(res, 404, { error: "工作台已经关闭" });
      const clicked = await evaluateInDesk(id, SHARE_CLICK, 28000, { targetId: tab?.targetId });
      if (!clicked?.ok) return json(res, 400, { error: clicked?.error || "分享失败" });
      await sleep(400);
      let text = "";
      if (tab?.mode === "tab" && tab.targetId) {
        text = String((await evaluateOnTarget(id, tab.targetId, TAB_CLIP_READ)) || "").trim();
      } else {
        const { buf } = await peekClipboard(id);
        text = buf.toString("utf8").trim();
      }
      if (!isShareUrl(text)) return json(res, 200, { ok: true, url: "" });
      return json(res, 200, { ok: true, url: text.split(/\s+/)[0] });
    } catch (e) {
      return json(res, 502, { error: e.message || "分享失败" });
    }
  }
  const onboard = url.pathname.match(/^\/api\/desks\/([a-z0-9-]+)\/onboard$/);
  if (onboard && req.method === "POST") {
    const id = onboard[1];
    if (!users.canOpen(sess.user, id) || !registry.has(id)) return json(res, 403, { error: "没有访问权限" });
    if (!users.deskCdpOn(id)) return json(res, 403, { error: "这个号未开多人分屏，页面协助需要开启调试口" });
    const name = String(sess.user.username || "").trim();
    if (!name) return json(res, 400, { error: "没有用户名" });
    try {
      const tab = seatForRequest(url, id, sess.user);
      if (url.searchParams.has("seat") && !tab) return json(res, 404, { error: "工作台已经关闭" });
      const r = await lockSeatToProject(id, sess.user, tab?.targetId);
      if (!r?.ok) return json(res, 400, { error: r?.error || "工作区还没准备好" });
      return json(res, 200, { ok: true, name, action: r.action || "opened", created: r.action === "created", url: r.url || "" });
    } catch (e) {
      const raw = e.message || "";
      const error = /chromium|ChatGPT 页面|无法连接|未就绪/i.test(raw) ? "工作区还没准备好" : raw || "工作区还没准备好";
      return json(res, 502, { error });
    }
  }
  if (url.pathname === "/api/admin/users" && req.method === "GET") {
    if (sess.user.role !== "admin") return json(res, 403, { error: "没有权限" });
    return json(res, 200, { users: users.list() });
  }
  if (url.pathname === "/api/admin/users" && req.method === "POST") {
    if (sess.user.role !== "admin") return json(res, 403, { error: "没有权限" });
    try {
      const body = await readBody(req);
      return json(res, 200, { user: users.create(body) });
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
  }
  const kick = url.pathname.match(/^\/api\/admin\/users\/([^/]+)\/kick$/);
  if (kick && req.method === "POST") {
    if (sess.user.role !== "admin") return json(res, 403, { error: "没有权限" });
    const user = users.get(kick[1]);
    if (!user) return json(res, 404, { error: "用户不存在" });
    const dropped = kickLiveSession({ sessions, presence, sockets: liveSockets, seats }, kick[1]);
    await Promise.all((dropped.released || []).map((s) => closeSeatTab(s)));
    console.log(`kick user=${user.username} by=${sess.user.username} sessions=${dropped.sessions} sockets=${dropped.sockets} ip=${clientIp(req)}`);
    return json(res, 200, { ok: true, user, ...dropped, presence: presence.all() });
  }
  const one = url.pathname.match(/^\/api\/admin\/users\/([^/]+)$/);
  if (one && req.method === "PATCH") {
    if (sess.user.role !== "admin") return json(res, 403, { error: "没有权限" });
    try {
      const body = await readBody(req);
      const patch = {};
      if (Array.isArray(body.desks)) patch.desks = body.desks;
      if (body.password) patch.password = String(body.password);
      if (typeof body.disabled === "boolean") patch.disabled = body.disabled;
      // The store refuses to demote the built-in administrator.
      if (body.role !== undefined) patch.role = body.role;
      const target = users.get(one[1]);
      if (!target) return json(res, 400, { error: "用户不存在" });
      const wasDisabled = target.disabled;
      const user = users.update(one[1], patch);
      // Revoke sessions by what actually took effect. The store ignores
      // "disable" on the built-in administrator; revoking on the request
      // alone would log that administrator out with nothing changed.
      if (body.password || (body.disabled === true && user.disabled === true)) sessions.deleteByUser(one[1]);
      if (body.disabled === true && user.disabled === true && !wasDisabled) {
        presence.leaveAll(one[1]);
        await releaseUserSeats(one[1]);
      }
      return json(res, 200, { user });
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
  }
  if (one && req.method === "DELETE") {
    if (sess.user.role !== "admin") return json(res, 403, { error: "没有权限" });
    try {
      users.remove(one[1]);
      sessions.deleteByUser(one[1]);
      presence.leaveAll(one[1]);
      await releaseUserSeats(one[1]);
      return json(res, 200, { ok: true });
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
  }
  return json(res, 404, { error: "not found" });
}

async function handle(req, res) {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  if (url.pathname === "/healthz") {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
    return;
  }
  const sess = getSession(req);
  if (url.pathname.startsWith("/api/")) {
    await handleApi(req, res, url, sess);
    return;
  }
  if (url.pathname === "/" || url.pathname === "/app.css" || url.pathname === "/app.js") {
    if (serveStatic(res, url.pathname === "/" ? "/" : url.pathname)) return;
  }
  if (!sess) {
    if ((req.headers.upgrade || "").toLowerCase() === "websocket") {
      res.writeHead(401);
      res.end();
      return;
    }
    if (url.pathname === "/" || url.pathname.startsWith("/app")) {
      serveStatic(res, "/");
      return;
    }
    res.writeHead(302, { location: "/" });
    res.end();
    return;
  }
  const deskId = parseCookie(req.headers.cookie)[DESK];
  const desk = deskId && registry.get(deskId);
  if (!desk || !users.canOpen(sess.user, desk.id)) {
    if (serveStatic(res, "/")) return;
    json(res, 403, { error: "请先选择账号" });
    return;
  }
  // The whole desktop shows every window on this desk: without a seat of their
  // own, a member gets the panel files instead of someone else's screen.
  if (!vncSeatOf(desk.id, sess.user.id)) {
    if (serveStatic(res, "/")) return;
    json(res, 403, { error: "请先打开这个账号" });
    return;
  }
  proxy.web(req, res, { target: desk.target });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    if (err?.message === "body too large") {
      if (!res.headersSent) json(res, 413, { error: "请求体太大" });
      return;
    }
    console.error(err);
    if (!res.headersSent) json(res, 500, { error: "internal error" });
  });
});

server.on("upgrade", (req, socket, head) => {
  const sess = getSession(req);
  if (!sess) {
    socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const seatMatch = url.pathname.match(/^\/seats\/([0-9a-f-]{36})$/i);
  if (seatMatch) {
    const seat = seats.get(seatMatch[1]);
    if (!seat || seat.userId !== sess.user.id || seat.mode !== "tab" || !users.canOpen(sess.user, seat.deskId)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    seatWss.handleUpgrade(req, socket, head, (ws) => {
      liveSockets.add(sess.user.id, ws);
      trackSeatSocket(seat.id, ws);
      seats.beat(seat.id);
      startSeatScreencast({ ws, seat }).catch((err) => {
        console.error("seat stream:", err.message);
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      });
    });
    return;
  }
  const deskId = parseCookie(req.headers.cookie)[DESK];
  const desk = deskId && registry.get(deskId);
  if (!desk || !users.canOpen(sess.user, desk.id)) {
    socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  const vncSeat = vncSeatOf(desk.id, sess.user.id);
  if (!vncSeat) {
    socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  if (VNC_PASSWORD) {
    req.headers.authorization = `Basic ${Buffer.from(`${VNC_USER}:${VNC_PASSWORD}`).toString("base64")}`;
  }
  liveSockets.add(sess.user.id, socket);
  trackVncSocket(vncSeat.id, socket);
  proxy.ws(req, socket, head, { target: desk.target });
});

/**
 * Bring every account with a proxy but no complete environment up to date.
 * Runs at startup, in the background: an account is quarantined first, so no
 * site is opened with the previous proxy's environment.
 */
/**
 * Bring every account whose environment is not fully applied up to date.
 * Runs at startup, in the background and per desk. The desktop may still be
 * starting, so each one is waited for first; the account is quarantined before
 * anything is identified, so no site is opened with the previous environment.
 */
async function syncMissingDeskEnvironments() {
  await Promise.all(
    registry.ids().map(async (id) => {
      const proxy = users.deskProxyOf(id);
      if (!proxy || deskLocationLocks.has(id)) return;
      const p = users.deskBrowserProfileOf(id);
      const stored = !!(p.timezone && p.locale && p.latitude != null && p.longitude != null);
      const runtime = await waitForDeskRuntime(id, { timeoutMs: DESK_RUNTIME_WAIT_MS });
      if (!runtime) {
        console.error(`desk ${id}: desktop unreachable, environment sync postponed`);
        return;
      }
      // Stored but the desktop is still quarantined: an earlier sync was interrupted.
      if (stored && runtime.environmentPending !== true) return;
      try {
        await synchronizeDeskProxyEnvironment(id, proxy);
        console.log(`desk ${id}: environment synced`);
      } catch (e) {
        console.error(`desk ${id}: environment sync failed: ${e.message}`);
      }
    }),
  );
}

async function reconcileExtraDesks() {
  const extras = users.extraDeskIds();
  if (!extras.length) return;
  for (const id of extras) {
    try {
      // Every desk is one complete browser with one isolated profile. ChatGPT
      // remains the default landing page and can be replaced by any URL.
      await ensureDeskContainer(id, docker, { enableCdp: users.deskCdpOn(id), browserKind: "chatgpt" });
      await syncDeskBrowserKind(id, "chatgpt").catch(() => {});
      console.log(`desk ${id}: container ready`);
    } catch (e) {
      console.error(`desk ${id}: ${e.message}`);
    }
  }
}

setInterval(() => {
  for (const seat of seats.idleSeats()) {
    // Keep only the seat whose own stream is still connected alive.
    const runningJob = [...automationJobs.values()].some((job) =>
      job.deskId === seat.deskId && job.seatId === seat.id && ["queued", "running"].includes(job.status));
    if (liveSeatSockets.get(seat.id)?.size || liveVncSockets.get(seat.id)?.size || runningJob) {
      seats.beat(seat.id);
      continue;
    }
    // While a member is in the full browser, their page windows are what they
    // are looking at: those must not be reclaimed behind their back.
    if (heldByDesktopView(seat, seats.list(seat.deskId))) {
      seats.beat(seat.id);
      continue;
    }
    seats.release(seat.id);
    if (!seats.ofUser(seat.deskId, seat.userId)) presence.leave(seat.deskId, seat.userId);
    closeSeatTab(seat).catch(() => {});
    console.log(`seat idle released desk=${seat.deskId} mode=${seat.mode} user=${seat.username}`);
  }
}, 15_000);

server.listen(PORT, "0.0.0.0", () => {
  console.log(`gateway on :${server.address().port} desks=${registry.ids().join(",")} tabSeats=${seats.cap}`);
  // Extra desks are (re)created first: a brand-new container is not reachable yet.
  reconcileExtraDesks()
    .catch((e) => console.error(`reconcile: ${e.message}`))
    .then(() => syncMissingDeskEnvironments())
    .catch((e) => console.error(`environment sync: ${e.message}`));
});
