import { after, before, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const client = fileURLToPath(new URL("../scripts/chatgpt_ask.py", import.meta.url));
const seen = [];
let server, base, dir;
const workspaces = [{ workspaceId: "window-one", conversationId: "12345678", available: true }];

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "gpc-ask-client-"));
  server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    seen.push({ path: req.url, body: raw ? JSON.parse(raw) : null });
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/login") {
      res.setHeader("set-cookie", "gpc_session=test; Path=/");
      return res.end('{}');
    }
    assert.match(req.headers.cookie || "", /gpc_session=test/);
    if (req.url.endsWith("/workspaces")) return res.end(JSON.stringify({ workspaces }));
    if (req.url.endsWith("/automation")) return res.end(JSON.stringify({ job: { id: "test-job" } }));
    if (req.url.endsWith("/automation/test-job")) return res.end(JSON.stringify({
      job: { status: "completed", result: { answer: "test answer", conversationUrl: "https://chatgpt.com/c/12345678" } },
    }));
    res.end('{}');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [client, "--url", base, "--username", "test", "--password", "test", ...args], {
      cwd: dir, stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("client timed out")); }, 10000);
    child.stdout.on("data", (data) => { stdout += data; });
    child.stderr.on("data", (data) => { stderr += data; });
    child.on("error", reject);
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

it("lists window/conversation IDs without reading a prompt or submitting a job", async () => {
  const start = seen.length;
  const result = await run(["--list"]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), workspaces);
  assert.deepEqual(seen.slice(start).map((item) => item.path), ["/api/login", "/api/desks/a/workspaces", "/api/logout"]);
});

it("passes the exact workspace and attachment, polls and saves the returned answer locally", async () => {
  await writeFile(join(dir, "note.txt"), "attachment");
  const start = seen.length;
  const result = await run(["--workspace-id", "window-one", "--prompt", "question", "--file", "note.txt"]);
  assert.equal(result.code, 0, result.stderr);
  const body = seen.slice(start).find((item) => item.path.endsWith("/automation")).body;
  assert.equal(body.workspaceId, "window-one");
  assert.equal(body.conversationUrl, "");
  assert.equal(body.prompt, "question");
  assert.equal(Buffer.from(body.files[0].data, "base64").toString(), "attachment");
  assert.equal(await readFile(join(dir, "chatgpt-answer-12345678.md"), "utf8"), "test answer\n");
});

it("accepts a conversation ID and rejects conflicting target selectors before login", async () => {
  const start = seen.length;
  const result = await run(["--conversation-id", "12345678", "--prompt", "question"]);
  assert.equal(result.code, 0, result.stderr);
  const body = seen.slice(start).find((item) => item.path.endsWith("/automation")).body;
  assert.equal(body.conversationUrl, "https://chatgpt.com/c/12345678");
  assert.equal(body.workspaceId, "");
  const end = seen.length;
  const rejected = await run(["--workspace-id", "window-one", "--conversation-id", "12345678"]);
  assert.notEqual(rejected.code, 0);
  assert.equal(seen.length, end);
});
