const WebSocket = require("ws");

const DESKS = process.argv.slice(2).length ? process.argv.slice(2) : ["a", "b"];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function inspectDesk(id) {
  const host = `desktop-${id}:9223`;
  const versionResponse = await fetch(`http://${host}/json/version`);
  if (!versionResponse.ok) throw new Error(`DevTools HTTP ${versionResponse.status}`);
  const version = await versionResponse.json();
  const wsUrl = version.webSocketDebuggerUrl
    .replace("127.0.0.1:9222", host)
    .replace("localhost:9222", host);
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });

  let nextId = 1;
  const pending = new Map();
  ws.on("message", (raw) => {
    const message = JSON.parse(raw);
    if (!message.id || !pending.has(message.id)) return;
    const waiter = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message));
    else waiter.resolve(message.result || {});
  });
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  const evaluate = async (expression, sessionId, options = {}) => {
    let lastError;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      try {
        return await send("Runtime.evaluate", { expression, returnByValue: true, ...options }, sessionId);
      } catch (error) {
        lastError = error;
        await sleep(300);
      }
    }
    throw lastError;
  };

  let targetId;
  try {
    ({ targetId } = await send("Target.createTarget", { url: "about:blank", background: true }));
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    await send("Page.enable", {}, sessionId);
    await send("Runtime.enable", {}, sessionId);
    await send("Page.navigate", { url: "https://free.freeipapi.com/api/v1/json" }, sessionId);
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const ready = await evaluate("({ ready: document.readyState, url: location.href })", sessionId);
      if (ready.result?.value?.ready === "complete" && ready.result.value.url.startsWith("https://free.freeipapi.com")) {
        const loaded = await evaluate("document.body ? document.body.innerText : ''", sessionId);
        try {
          if (JSON.parse(String(loaded.result?.value || ""))?.ipAddress) break;
        } catch {
          /* page is not the JSON document yet */
        }
      }
      await sleep(250);
    }

    const expression = `(async () => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      let ip = "";
      let ipCountry = "";
      try {
        const raw = JSON.parse(document.body.innerText);
        ip = String(raw.ipAddress || "");
        ipCountry = String(raw.countryCode || "").toUpperCase();
      } catch {}
      const permission = await navigator.permissions.query({ name: "geolocation" })
        .then((value) => value.state).catch(() => "error");
      const location = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ error: "timeout" }), 3000);
        navigator.geolocation.getCurrentPosition(
          (position) => {
            clearTimeout(timer);
            resolve({
              latitude: position.coords.latitude,
              longitude: position.coords.longitude,
              accuracy: position.coords.accuracy
            });
          },
          (error) => {
            clearTimeout(timer);
            resolve({ error: error.message });
          }
        );
      });
      const webrtcCandidates = [];
      try {
        const connection = new RTCPeerConnection({
          iceServers: [{ urls: "stun:stun.l.google.com:19302" }]
        });
        connection.createDataChannel("probe");
        connection.onicecandidate = (event) => {
          if (event.candidate) webrtcCandidates.push(event.candidate.candidate);
        };
        await connection.setLocalDescription(await connection.createOffer());
        await sleep(4000);
        connection.close();
      } catch (error) {
        webrtcCandidates.push("error: " + error.message);
      }
      return {
        ip,
        ipCountry,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        language: navigator.language,
        languages: navigator.languages,
        geolocationPermission: permission,
        location,
        userAgent: navigator.userAgent,
        platform: navigator.platform,
        webdriver: navigator.webdriver,
        hardwareConcurrency: navigator.hardwareConcurrency,
        deviceMemory: navigator.deviceMemory ?? null,
        screen: { width: screen.width, height: screen.height, colorDepth: screen.colorDepth },
        webrtcCandidates
      };
    })()`;
    const evaluated = await evaluate(expression, sessionId, { awaitPromise: true });
    if (evaluated.exceptionDetails) throw new Error(evaluated.exceptionDetails.text || "runtime exception");
    return evaluated.result?.value || { error: "empty result" };
  } finally {
    if (targetId) await send("Target.closeTarget", { targetId }).catch(() => {});
    ws.close();
  }
}

(async () => {
  let failed = false;
  for (const id of DESKS) {
    try {
      console.log(JSON.stringify({ desk: id, ...(await inspectDesk(id)) }, null, 2));
    } catch (error) {
      failed = true;
      console.error(JSON.stringify({ desk: id, error: error.message }, null, 2));
    }
  }
  if (failed) process.exitCode = 1;
})();
