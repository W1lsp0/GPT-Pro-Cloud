import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const root = resolve(fileURLToPath(new URL("../", import.meta.url)));
const WebSocket = createRequire(join(root, "gateway/package.json"))("ws");

/**
 * Real WebSocket handshake against the gateway. Resolves with the HTTP status
 * the gateway answered (403 when it refuses) or 0 when the socket closed
 * without an HTTP response (the proxy could not reach the desktop).
 */
function upgrade(base, path, cookie) {
  const ws = new WebSocket(base.replace(/^http/, "ws") + path, { headers: { cookie }, handshakeTimeout: 4000 });
  return new Promise((resolveUpgrade) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      try {
        ws.terminate();
      } catch {
        /* already gone */
      }
      resolveUpgrade(result);
    };
    ws.on("unexpected-response", (_req, res) => finish({ status: res.statusCode }));
    ws.on("open", () => finish({ status: 101 }));
    ws.on("error", (err) => finish({ status: 0, error: err.message }));
    ws.on("close", () => finish({ status: 0, closed: true }));
  });
}

function cookieOf(res) {
  return (typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [])
    .map((line) => String(line).split(";")[0])
    .filter(Boolean)
    .join("; ");
}

async function req(base, path, { method = "GET", body, cookie } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  const set = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  const desk = set.map((line) => String(line).split(";")[0]).find((c) => c.startsWith("gpc_desk=")) || "";
  return { status: res.status, data, cookie: cookieOf(res) || cookie || "", desk };
}

async function raw(base, path, cookie) {
  const res = await fetch(`${base}${path}`, { headers: cookie ? { cookie } : {} });
  return { status: res.status, text: await res.text() };
}

function readLog(file) {
  try {
    return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

/** Open a tab workspace on a desk and return its live page stream. */
async function openTabStream(base, deskId, cookie, workspaceId) {
  const opened = await req(base, `/api/desks/${deskId}/open`, { method: "POST", cookie, body: { workspaceId } });
  assert.equal(opened.status, 200);
  assert.equal(opened.data.mode, "tab");
  const ws = new WebSocket(base.replace(/^http/, "ws") + `/seats/${opened.data.seat.id}`, { headers: { cookie } });
  const state = { closed: false };
  const closed = new Promise((resolve) => ws.on("close", () => {
    state.closed = true;
    resolve(true);
  }));
  const first = new Promise((resolve, reject) => {
    ws.once("message", (data) => resolve(JSON.parse(String(data))));
    ws.once("error", reject);
  });
  assert.equal((await first).type, "ready");
  assert.equal(state.closed, false);
  return { seatId: opened.data.seat.id, ws, state, closed };
}

const devtoolsFetches = (file, desk) => readLog(file).filter((e) => e.desk === desk && e.path === "/json/version").length;

describe("browser control API", { concurrency: 1 }, () => {
  let child;
  let base;
  let dir;
  let logFile;
  let adminCookie;
  let memberCookie;
  let member;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "gpc-browser-control-"));
    logFile = join(dir, "desktop.log");
    writeFileSync(logFile, "");
    writeFileSync(
      join(dir, "users.json"),
      JSON.stringify({
        users: [],
        deskNames: { a: "ChatGPT", w: "Normal", old: "Old image" },
        deskTypes: { w: "browser" },
        deskSharing: { w: "isolated" },
      }),
    );
    child = spawn(process.execPath, ["--import", join(root, "test/fixtures/desktop-control.mjs"), join(root, "gateway/server.mjs")], {
      cwd: root,
      env: {
        ...process.env,
        PORT: "0",
        AUTH_USER: "admin",
        AUTH_PASSWORD: "admin-secret",
        USERS_FILE: join(dir, "users.json"),
        INSTANCES: "a,w,old,f,n",
        DOCKER_SOCKET: join(dir, "no-docker.sock"),
        GPC_TEST_LOG: logFile,
        GPC_TEST_RESET_FAIL: JSON.stringify({
          "f:hard": { error: "部分站点数据没能清除", browserReplaced: true },
          "n:hard": { error: "browser did not stop", browserReplaced: false },
        }),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    await new Promise((resolveReady, reject) => {
      let output = "";
      const timer = setTimeout(() => reject(new Error(`gateway did not start: ${output}`)), 15000);
      child.stdout.on("data", (chunk) => {
        output += chunk;
        const match = output.match(/gateway on :(\d+)/);
        if (match) {
          clearTimeout(timer);
          base = `http://127.0.0.1:${match[1]}`;
          resolveReady();
        }
      });
      child.stderr.on("data", (chunk) => {
        output += chunk;
      });
    });
    const login = await req(base, "/api/login", { method: "POST", body: { username: "admin", password: "admin-secret" } });
    assert.equal(login.status, 200);
    adminCookie = login.cookie;
    const created = await req(base, "/api/admin/users", {
      method: "POST",
      cookie: adminCookie,
      body: { username: "ada", password: "secret6", desks: ["a", "w", "old"] },
    });
    assert.equal(created.status, 200);
    member = created.data.user;
    const memberLogin = await req(base, "/api/login", { method: "POST", body: { username: "ada", password: "secret6" } });
    assert.equal(memberLogin.status, 200);
    memberCookie = memberLogin.cookie;
  });

  after(() => {
    if (child && !child.killed) child.kill("SIGTERM");
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("lets only an admin restart or hard-reset the browser", async () => {
    const before = readLog(logFile).filter((entry) => entry.path === "/browser-reset" && entry.desk === "a").length;
    const memberRestart = await req(base, "/api/desks/a/browser-reset", {
      method: "POST",
      cookie: memberCookie,
      body: { mode: "restart" },
    });
    assert.equal(memberRestart.status, 403);
    assert.match(memberRestart.data.error, /管理员/);

    const memberHard = await req(base, "/api/desks/a/browser-reset", {
      method: "POST",
      cookie: memberCookie,
      body: { mode: "hard" },
    });
    assert.equal(memberHard.status, 403);
    const afterDenied = readLog(logFile).filter((entry) => entry.path === "/browser-reset" && entry.desk === "a").length;
    assert.equal(afterDenied, before, "a member must not reach the desktop's reset endpoint");

    const adminRestart = await req(base, "/api/desks/a/browser-reset", {
      method: "POST",
      cookie: adminCookie,
      body: { mode: "restart" },
    });
    assert.equal(adminRestart.status, 200);
    assert.equal(adminRestart.data.mode, "restart");
    assert.equal(adminRestart.data.blank, true);

    const adminHard = await req(base, "/api/desks/a/browser-reset", {
      method: "POST",
      cookie: adminCookie,
      body: { mode: "hard" },
    });
    assert.equal(adminHard.status, 200);
    assert.equal(adminHard.data.mode, "hard");

    const resets = readLog(logFile).filter((entry) => entry.path === "/browser-reset" && entry.desk === "a").slice(before);
    assert.deepEqual(resets.map((entry) => entry.mode), ["restart", "hard"]);
  });

  it("rejects an unknown reset mode and a desk the member cannot open", async () => {
    const bad = await req(base, "/api/desks/a/browser-reset", { method: "POST", cookie: adminCookie, body: { mode: "wipe-everything" } });
    assert.equal(bad.status, 400);
    assert.match(bad.data.error, /重置方式无效/);

    const stranger = await req(base, "/api/admin/users", {
      method: "POST",
      cookie: adminCookie,
      body: { username: "bob", password: "secret6", desks: [] },
    });
    assert.equal(stranger.status, 200);
    const bobLogin = await req(base, "/api/login", { method: "POST", body: { username: "bob", password: "secret6" } });
    const denied = await req(base, "/api/desks/a/browser-reset", { method: "POST", cookie: bobLogin.cookie, body: { mode: "restart" } });
    assert.equal(denied.status, 403);
  });

  it("refuses a reset while another member is using the desk", async () => {
    const opened = await req(base, "/api/desks/a/open", { method: "POST", cookie: memberCookie });
    assert.equal(opened.status, 200);
    assert.equal(opened.data.mode, "vnc");
    const before = readLog(logFile).filter((entry) => entry.path === "/browser-reset" && entry.desk === "a").length;
    for (const mode of ["restart", "hard"]) {
      const blocked = await req(base, "/api/desks/a/browser-reset", { method: "POST", cookie: adminCookie, body: { mode } });
      assert.equal(blocked.status, 409);
      assert.match(blocked.data.error, /其他成员/);
    }
    const after = readLog(logFile).filter((entry) => entry.path === "/browser-reset" && entry.desk === "a").length;
    assert.equal(after, before, "the desktop must not be asked to stop the browser");
    await req(base, "/api/presence/leave", { method: "POST", cookie: memberCookie, body: { seatId: opened.data.seat.id } });
  });

  it("keeps the seat after a restart so the desktop stays exclusive", async () => {
    const opened = await req(base, "/api/desks/a/open", { method: "POST", cookie: adminCookie });
    assert.equal(opened.status, 200);
    const restart = await req(base, "/api/desks/a/browser-reset", { method: "POST", cookie: adminCookie, body: { mode: "restart" } });
    assert.equal(restart.status, 200);
    const presence = await req(base, "/api/presence", { cookie: adminCookie });
    assert.equal(presence.data.presence.a.some((v) => v.username === "admin"), true);
    // The same member re-attaches to the same seat; nobody else can take the desktop meanwhile.
    const reattach = await req(base, "/api/desks/a/open", { method: "POST", cookie: adminCookie });
    assert.equal(reattach.status, 200);
    assert.equal(reattach.data.seat.id, opened.data.seat.id);
    const other = await req(base, "/api/desks/a/open", { method: "POST", cookie: memberCookie });
    assert.equal(other.status, 409);
    assert.equal(other.data.code, "DESKTOP_BUSY");
    await req(base, "/api/presence/leave", { method: "POST", cookie: adminCookie, body: { seatId: reattach.data.seat.id } });
  });

  it("serves the desktop only to the member holding its seat", async () => {
    // The panel page is what a member without the seat gets instead of the desktop.
    const isPanel = (r) => r.text.includes('id="app"');
    const adminOpen = await req(base, "/api/desks/a/open", { method: "POST", cookie: adminCookie });
    assert.equal(adminOpen.status, 200);
    assert.match(adminOpen.desk, /^gpc_desk=a$/);
    const adminLeave = await req(base, "/api/presence/leave", { method: "POST", cookie: adminCookie, body: { seatId: adminOpen.data.seat.id } });
    assert.equal(adminLeave.status, 200, "the admin's seat is released");
    const adminStale = `${adminCookie}; ${adminOpen.desk}`;

    const held = await req(base, "/api/desks/a/open", { method: "POST", cookie: memberCookie });
    assert.equal(held.status, 200);
    const memberDesk = `${memberCookie}; ${held.desk}`;

    // An authorised member with a stale desk cookie must not see someone else's screen.
    const intruder = await raw(base, "/vnc/index.html", adminStale);
    assert.equal(isPanel(intruder), true, "a member without the seat gets the panel");
    // The holder's request goes to the desktop, which does not exist in this test.
    const holder = await raw(base, "/vnc/index.html", memberDesk);
    assert.equal(holder.status, 502);
    assert.equal(isPanel(holder), false, "the seat holder's request goes to the desktop");

    const left = await req(base, "/api/presence/leave", { method: "POST", cookie: memberCookie, body: { seatId: held.data.seat.id } });
    assert.equal(left.status, 200);
    const afterLeave = await raw(base, "/vnc/index.html", memberDesk);
    assert.equal(isPanel(afterLeave), true, "a released seat loses the desktop");
  });

  it("refuses a WebSocket upgrade from a member without the seat", async () => {
    const held = await req(base, "/api/desks/a/open", { method: "POST", cookie: memberCookie });
    assert.equal(held.status, 200);
    const memberDesk = `${memberCookie}; ${held.desk}`;

    // Same permission, same desk cookie, no seat of their own: the upgrade must be refused.
    const adminStale = `${adminCookie}; ${held.desk}`;
    const refused = await upgrade(base, "/websockify", adminStale);
    assert.equal(refused.status, 403);

    // The seat holder passes the gate; the desktop itself does not exist here,
    // so the connection closes later, without a 403.
    const passed = await upgrade(base, "/websockify", memberDesk);
    assert.notEqual(passed.status, 403);

    const left = await req(base, "/api/presence/leave", { method: "POST", cookie: memberCookie, body: { seatId: held.data.seat.id } });
    assert.equal(left.status, 200);
    const afterLeave = await upgrade(base, "/websockify", memberDesk);
    assert.equal(afterLeave.status, 403, "a released seat loses the upgrade too");
  });

  it("drops what points at a replaced browser when a hard reset could not finish", async () => {
    const stream = await openTabStream(base, "f", adminCookie, "test-workspace-f");
    const before = devtoolsFetches(logFile, "f");

    const reset = await req(base, "/api/desks/f/browser-reset", { method: "POST", cookie: adminCookie, body: { mode: "hard" } });
    assert.equal(reset.status, 502);
    assert.equal(reset.data.browserReplaced, true);
    assert.match(reset.data.error, /没能清除/);

    const wasClosed = await Promise.race([stream.closed, new Promise((r) => setTimeout(() => r(false), 3000))]);
    assert.equal(wasClosed, true, "the stream to the replaced browser is dropped");
    stream.ws.terminate();

    // A later call must not reuse the debugger connection to the old browser.
    const conv = await req(base, `/api/desks/f/conversation?seat=${stream.seatId}`, { cookie: adminCookie });
    assert.equal(conv.status, 200);
    assert.ok(devtoolsFetches(logFile, "f") > before, "the cached debugger connection was dropped");
    await req(base, "/api/presence/leave", { method: "POST", cookie: adminCookie, body: { seatId: stream.seatId } });
  });

  it("keeps everything when the browser did not stop at all", async () => {
    const stream = await openTabStream(base, "n", adminCookie, "test-workspace-n");
    const before = devtoolsFetches(logFile, "n");

    const reset = await req(base, "/api/desks/n/browser-reset", { method: "POST", cookie: adminCookie, body: { mode: "hard" } });
    assert.equal(reset.status, 502);
    assert.equal(reset.data.browserReplaced, false);
    assert.match(reset.data.error, /did not stop/);

    await new Promise((r) => setTimeout(r, 1200));
    assert.equal(stream.state.closed, false, "nothing was replaced, so the stream stays");
    const conv = await req(base, `/api/desks/n/conversation?seat=${stream.seatId}`, { cookie: adminCookie });
    assert.equal(conv.status, 200);
    assert.equal(devtoolsFetches(logFile, "n"), before, "the debugger connection is still valid");
    stream.ws.terminate();
    await req(base, "/api/presence/leave", { method: "POST", cookie: adminCookie, body: { seatId: stream.seatId } });
  });

  it("drops the tab stream after a successful restart", async () => {
    const stream = await openTabStream(base, "a", adminCookie, "test-workspace-a-stream");
    const before = devtoolsFetches(logFile, "a");

    const reset = await req(base, "/api/desks/a/browser-reset", { method: "POST", cookie: adminCookie, body: { mode: "restart" } });
    assert.equal(reset.status, 200);

    const wasClosed = await Promise.race([stream.closed, new Promise((r) => setTimeout(() => r(false), 3000))]);
    assert.equal(wasClosed, true, "the stream to the old browser is dropped");
    stream.ws.terminate();

    const conv = await req(base, `/api/desks/a/conversation?seat=${stream.seatId}`, { cookie: adminCookie });
    assert.equal(conv.status, 200);
    assert.ok(devtoolsFetches(logFile, "a") > before, "the cached debugger connection was dropped");
    await req(base, "/api/presence/leave", { method: "POST", cookie: adminCookie, body: { seatId: stream.seatId } });
  });

  it("opens every account as a ChatGPT window and switches to the full browser on request", async () => {
    // A page window on the account: the default entry.
    const page = await req(base, "/api/desks/w/open", { method: "POST", cookie: memberCookie, body: { workspaceId: "test-workspace-w" } });
    assert.equal(page.status, 200);
    assert.equal(page.data.mode, "tab");
    assert.equal(page.data.seat.workspaceId, "test-workspace-w");

    // The full browser is the same browser: the page window stays on the account.
    const desktop = await req(base, "/api/desks/w/open", { method: "POST", cookie: memberCookie, body: { view: "desktop" } });
    assert.equal(desktop.status, 200);
    assert.equal(desktop.data.mode, "vnc");
    assert.equal(desktop.data.startUrl, "");
    assert.equal(desktop.data.seat.workspaceId, null);
    assert.equal(desktop.data.seat.targetId, undefined);
    const listed = await req(base, "/api/desks/w/workspaces", { cookie: memberCookie });
    assert.equal(listed.data.workspaces.length, 1, "the desktop view is not listed as a workspace");

    // One view at a time: a page window hands the desktop back.
    const again = await req(base, "/api/desks/w/open", { method: "POST", cookie: memberCookie, body: { workspaceId: "test-workspace-w" } });
    assert.equal(again.status, 200);
    assert.equal(again.data.mode, "tab");
    const desktopAfter = await req(base, "/api/desks/a/open", { method: "POST", cookie: adminCookie, body: { view: "desktop" } });
    assert.equal(desktopAfter.status, 200, "the member no longer holds the desktop");
    await req(base, "/api/presence/leave", { method: "POST", cookie: adminCookie, body: { seatId: desktopAfter.data.seat.id } });

    // The reserved desktop id is not a workspace id.
    const reserved = await req(base, "/api/desks/w/open", { method: "POST", cookie: memberCookie, body: { workspaceId: "gpc-desktop" } });
    assert.equal(reserved.status, 400);
    assert.match(reserved.data.error, /工作台标识无效/);

    // There is one kind of account: no ChatGPT-only restriction remains.
    const session = await req(base, "/api/admin/desks/w/session", { method: "POST", cookie: adminCookie, body: { session: "raw-token" } });
    assert.notEqual(session.status, 400);
    assert.doesNotMatch(session.data.error || "", /普通浏览器不导入/);

    const others = await req(base, "/api/desks/w/open", { method: "POST", cookie: adminCookie, body: { view: "desktop" } });
    assert.equal(others.status, 409);
    assert.equal(others.data.code, "DESKTOP_BUSY");
    await req(base, "/api/presence/leave", { method: "POST", cookie: memberCookie, body: { seatId: again.data.seat.id } });
  });

  it("switches between the page window and the full browser without closing it", async () => {
    const mark = readLog(logFile).length;
    const ops = () => readLog(logFile).slice(mark).filter((e) => e.desk === "a" && e.cdp);
    const page = await req(base, "/api/desks/a/open", { method: "POST", cookie: adminCookie, body: { workspaceId: "test-workspace-switch" } });
    assert.equal(page.status, 200);
    assert.equal(page.data.mode, "tab");
    const created = ops().filter((e) => e.cdp === "Target.createTarget");
    assert.equal(created.length, 1, "one window was opened");
    const targetId = created[0].targetId;
    assert.ok(targetId, "the window has a target id");

    // To the full browser: the window is shown, not closed.
    const desktop = await req(base, "/api/desks/a/open", {
      method: "POST",
      cookie: adminCookie,
      body: { view: "desktop", workspaceId: "test-workspace-switch" },
    });
    assert.equal(desktop.status, 200);
    assert.equal(desktop.data.mode, "vnc");
    assert.equal(ops().some((e) => e.cdp === "Target.closeTarget" && e.targetId === targetId), false, "the window was not closed");
    assert.equal(ops().some((e) => e.cdp === "Target.activateTarget" && e.targetId === targetId), true, "the window was brought to the front");
    assert.equal(
      ops().some((e) => e.cdp === "Browser.setWindowBounds" && e.bounds?.windowState === "maximized"),
      true,
      "the current window is maximized",
    );
    const during = await req(base, "/api/desks/a/workspaces", { cookie: adminCookie });
    assert.deepEqual(during.data.workspaces.map((w) => w.workspaceId), ["test-workspace-switch"]);
    assert.equal(during.data.workspaces[0].available, true, "the page window is still there");

    // And back: the same seat, the same window, moved off the desktop again.
    const back = await req(base, "/api/desks/a/open", { method: "POST", cookie: adminCookie, body: { workspaceId: "test-workspace-switch" } });
    assert.equal(back.status, 200);
    assert.equal(back.data.mode, "tab");
    assert.equal(back.data.seat.id, page.data.seat.id);
    assert.equal(ops().some((e) => e.cdp === "Target.closeTarget" && e.targetId === targetId), false, "the window was not closed on the way back");
    // The window is parked again on the way back, after it was shown. Parking
    // at creation time does not count.
    const shownAt = ops().findIndex((e) => e.cdp === "Target.activateTarget" && e.targetId === targetId);
    assert.ok(shownAt >= 0, "the window was shown first");
    assert.equal(
      ops()
        .slice(shownAt + 1)
        .some((e) => e.cdp === "Browser.setWindowBounds" && typeof e.bounds?.left === "number" && e.bounds.left <= -1000),
      true,
      "the window left the desktop again",
    );
    await req(base, "/api/presence/leave", { method: "POST", cookie: adminCookie, body: { seatId: back.data.seat.id } });
  });

  it("does not send control calls to a desktop image that predates them", async () => {
    const result = await req(base, "/api/desks/old/browser-reset", { method: "POST", cookie: adminCookie, body: { mode: "restart" } });
    assert.equal(result.status, 502);
    assert.match(result.data.error, /版本过旧/);
    const touched = readLog(logFile).filter((entry) => entry.desk === "old" && entry.method === "POST");
    assert.deepEqual(touched, [], "nothing may be posted to an old desktop");
  });
});
