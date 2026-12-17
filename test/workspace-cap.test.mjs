import { after, before, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";

const root = fileURLToPath(new URL("../", import.meta.url));
let child, dir, base;
const cookies = [];
const created = [];
let sequence = 0;

async function req(user, path, body, method = body ? "POST" : "GET") {
  const response = await fetch(base + path, {
    method,
    headers: { ...(cookies[user] ? { cookie: cookies[user] } : {}), ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (path === "/api/login") cookies[user] = response.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
  return { status: response.status, ...await response.json() };
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "gpc-workspace-cap-"));
  child = spawn(process.execPath, ["--import", join(root, "test/fixtures/workspace-browser.mjs"), join(root, "gateway/server.mjs")], {
    cwd: root,
    env: { ...process.env, PORT: "0", AUTH_USER: "admin", AUTH_PASSWORD: "test-password", USERS_FILE: join(dir, "users.json"), INSTANCES: "a,b", TAB_SEATS_MAX: "3", DOCKER_SOCKET: join(dir, "no-docker.sock") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error(`gateway did not start: ${output}`)), 10000);
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const match = output.match(/gateway on :(\d+)/);
      if (match) { clearTimeout(timer); base = `http://127.0.0.1:${match[1]}`; resolve(); }
    });
    child.stderr.on("data", (chunk) => { output += chunk; });
  });
  assert.equal((await req(0, "/api/login", { username: "admin", password: "test-password" })).status, 200);
  for (let i = 1; i < 3; i++) {
    assert.equal((await req(0, "/api/admin/users", { username: `member${i}`, password: "test-password", desks: ["a"] })).status, 200);
    assert.equal((await req(i, "/api/login", { username: `member${i}`, password: "test-password" })).status, 200);
  }
});

after(async () => {
  if (child && child.exitCode === null) { const stopped = once(child, "exit"); child.kill(); await stopped; }
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function open(user) {
  const response = await req(user, "/api/desks/a/open", { workspaceId: `test-workspace-${++sequence}` });
  if (response.status === 200) created.push({ user, seat: response.seat });
  return response;
}

async function clear() {
  for (const item of created.splice(0)) await req(item.user, "/api/presence/leave", { seatId: item.seat.id });
}

for (const owners of [[0, 0, 0], [0, 0, 1], [0, 1, 2]]) {
  it(`allocates a shared three-page cap for ${owners.join("+")} and releases only the chosen page`, async () => {
    for (const owner of owners) assert.equal((await open(owner)).status, 200);
    const counts = await req(1, "/api/presence");
    assert.deepEqual(counts.windowCounts, { a: 3 });
    assert.equal(counts.presence.a.length, new Set(owners).size);
    for (const user of [0, 1, 2]) assert.equal((await open(user)).code, "SEAT_CAP");
    const first = created[0];
    const attached = await req(first.user, "/api/desks/a/open", { workspaceId: first.seat.workspaceId });
    assert.equal(attached.seat.id, first.seat.id);
    const alien = await req((first.user + 1) % 3, `/api/desks/a/conversation?seat=${first.seat.id}`);
    assert.equal(alien.status, 404);
    await req(first.user, "/api/presence/leave", { seatId: first.seat.id });
    created.shift();
    assert.equal((await req(0, "/api/presence")).windowCounts.a, 2);
    assert.equal((await open(2)).status, 200);
    await clear();
  });
}

it("reserves capacity before concurrent browser creation and counts script-created pages too", async () => {
  const responses = await Promise.all([0, 1, 2, 0, 1].map(open));
  assert.equal(responses.filter((r) => r.status === 200).length, 3);
  assert.equal(responses.filter((r) => r.code === "SEAT_CAP").length, 2);
  const full = await req(0, "/api/desks/a/automation", { prompt: "test", conversationUrl: "https://chatgpt.com/c/12345678" });
  assert.equal(full.code, "SEAT_CAP");
  await clear();
  const job = await req(0, "/api/desks/a/automation", { prompt: "test", conversationUrl: "https://chatgpt.com/c/12345678" });
  assert.equal(job.status, 202);
  assert.ok(job.job.workspaceId);
  assert.equal((await req(1, "/api/presence")).windowCounts.a, 1);
  assert.deepEqual((await req(1, "/api/desks/a/workspaces")).workspaces, []);
  const mine = (await req(0, "/api/desks/a/workspaces")).workspaces;
  assert.equal(mine.length, 1);
  assert.equal(mine[0].workspaceId, job.job.workspaceId);
  await req(0, "/api/presence/leave", { seatId: mine[0].seatId });
});

it("returns capacity when automatic page creation fails", async () => {
  const result = await req(0, "/api/desks/a/automation", { prompt: "test", conversationUrl: "https://chatgpt.com/c/fail12345" });
  assert.equal(result.status, 202);
  let job;
  for (let attempt = 0; attempt < 30; attempt++) {
    job = (await req(0, `/api/desks/a/automation/${result.job.id}`)).job;
    if (job.status === "failed") break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(job.status, "failed");
  assert.equal((await req(0, "/api/presence")).windowCounts.a, 0);
});
