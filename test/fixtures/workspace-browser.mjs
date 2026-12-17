// Preloaded only by workspace-cap.test.mjs. No real browser or ChatGPT traffic.
const fetchOriginal = globalThis.fetch;
const WebSocketOriginal = globalThis.WebSocket;
const targets = new Map();
let serial = 0;

globalThis.fetch = (url, options) => {
  if (String(url).startsWith("http://desktop-a:9223/")) {
    return Promise.resolve(Response.json({ webSocketDebuggerUrl: "ws://desktop-a:9223/devtools/browser/test" }));
  }
  return fetchOriginal(url, options);
};

globalThis.WebSocket = class extends EventTarget {
  constructor(url) {
    super();
    if (!String(url).startsWith("ws://desktop-a:9223/")) return new WebSocketOriginal(url);
    this.readyState = 1;
    queueMicrotask(() => this.dispatchEvent(new Event("open")));
  }

  send(raw) {
    const { id, method, params = {} } = JSON.parse(raw);
    let result = {};
    let error;
    switch (method) {
      case "Target.createTarget": {
        if (params.url.endsWith("/fail12345")) {
          error = { message: "test creation failed" };
          break;
        }
        const targetId = `test-target-${++serial}`;
        targets.set(targetId, { targetId, type: "page", url: params.url, title: "Test chat" });
        result = { targetId };
        break;
      }
      case "Target.getTargets": result = { targetInfos: [...targets.values()] }; break;
      case "Target.attachToTarget": result = { sessionId: "test-session" }; break;
      case "Target.closeTarget": result = { success: targets.delete(params.targetId) }; break;
      case "Browser.getWindowForTarget": result = { windowId: 1, bounds: { windowState: "normal" } }; break;
      case "Runtime.evaluate": error = { message: "test browser cannot send messages" }; break;
    }
    queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", {
      data: JSON.stringify({ id, ...(error ? { error } : { result }) }),
    })));
  }

  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
};
