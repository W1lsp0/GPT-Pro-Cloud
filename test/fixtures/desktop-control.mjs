// Preloaded only by browser-control.test.mjs. No real browser, desktop or network.
import { appendFileSync } from "node:fs";

const fetchOriginal = globalThis.fetch;
const WebSocketOriginal = globalThis.WebSocket;
const targets = new Map();
let serial = 0;
const logFile = process.env.GPC_TEST_LOG || "";
// "desk:mode" → what the desktop answers instead of 204 (a failed reset).
const resetFailures = (() => {
  try {
    return JSON.parse(process.env.GPC_TEST_RESET_FAIL || "{}");
  } catch {
    return {};
  }
})();

function record(entry) {
  if (!logFile) return;
  try {
    appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
  } catch {
    /* the test reads what was written */
  }
}

function clipdRuntime(desk) {
  // "old" stands for a desktop image built before browser control existed.
  const old = desk === "old";
  return {
    schema: 1,
    chromiumRunning: true,
    environmentPending: false,
    ...(old ? {} : { browserKind: "chatgpt" }),
    proxyConfigured: true,
    configured: { timezone: true, locale: true, location: true },
    effective: { timezone: "America/Chicago", locale: "en-US", latitude: 30.3411, longitude: -97.5577 },
    protections: {
      persistentProfile: true,
      sandbox: true,
      webrtcLeakMitigation: true,
      quicDisabled: true,
      locationOverride: true,
    },
  };
}

globalThis.fetch = (url, options = {}) => {
  const match = String(url).match(/^http:\/\/desktop-([a-z0-9-]+):(\d+)(\/[^?]*)/);
  if (!match) return fetchOriginal(url, options);
  const [, desk, port, path] = match;
  const method = String(options.method || "GET").toUpperCase();
  if (port === "9223") {
    record({ desk, path, method, devtools: true });
    return Promise.resolve(Response.json({ webSocketDebuggerUrl: `ws://desktop-${desk}:9223/devtools/browser/test` }));
  }
  if (path === "/browser-profile" && method === "GET") {
    return Promise.resolve(Response.json(clipdRuntime(desk)));
  }
  if (path === "/browser-reset" && method === "POST") {
    let mode = "";
    try {
      mode = String(JSON.parse(String(options.body || "{}")).mode || "");
    } catch {
      mode = "?";
    }
    record({ desk, path, method, mode });
    const failure = resetFailures[`${desk}:${mode}`];
    if (failure) {
      return Promise.resolve(
        Response.json({ error: failure.error, browserReplaced: failure.browserReplaced === true }, { status: 503 }),
      );
    }
    return Promise.resolve(new Response(null, { status: 204 }));
  }
  if (path === "/browser-kind" && method === "POST") {
    record({ desk, path, method, kind: String(options.body || "") });
    return Promise.resolve(new Response(null, { status: 204 }));
  }
  record({ desk, path, method, unexpected: true });
  return Promise.resolve(new Response(null, { status: 404 }));
};

globalThis.WebSocket = class extends EventTarget {
  constructor(url) {
    super();
    if (!String(url).startsWith("ws://desktop-")) return new WebSocketOriginal(url);
    this.desk = String(url).match(/^ws:\/\/desktop-([a-z0-9-]+):/)?.[1] || "";
    this.readyState = 1;
    queueMicrotask(() => this.dispatchEvent(new Event("open")));
  }

  send(raw) {
    const { id, method, params = {} } = JSON.parse(raw);
    let result = {};
    let error;
    const logOp = ["Target.createTarget", "Target.closeTarget", "Target.activateTarget", "Browser.setWindowBounds"].includes(method);
    switch (method) {
      case "Target.createTarget": {
        const targetId = `test-target-${++serial}`;
        targets.set(targetId, { targetId, type: "page", url: params.url, title: "Test page" });
        result = { targetId };
        break;
      }
      case "Target.getTargets":
        result = { targetInfos: [...targets.values()] };
        break;
      case "Target.attachToTarget":
        result = { sessionId: "test-session" };
        break;
      case "Target.closeTarget":
        result = { success: targets.delete(params.targetId) };
        break;
      case "Browser.getWindowForTarget":
        result = { windowId: 1, bounds: { windowState: "normal" } };
        break;
      case "Runtime.evaluate":
        error = { message: "test browser cannot send messages" };
        break;
      default:
        break;
    }
    if (logOp) {
      // createTarget has no target id in its request; it is in the answer.
      record({ desk: this.desk, cdp: method, targetId: params.targetId || result.targetId || "", bounds: params.bounds || null });
    }
    queueMicrotask(() =>
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ id, ...(error ? { error } : { result }) }) })),
    );
  }

  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
};
