/**
 * Browser lifecycle on a desk, through gpc-clipd on the desktop container.
 * - kind: which profile the desktop's Chromium uses (chatgpt / browser)
 * - reset: restart the browser, optionally wiping cookies and site data
 */
const DESK_ID_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;

export const BROWSER_RESET_MODES = Object.freeze(["restart", "hard"]);

function deskId(id) {
  const value = String(id || "");
  if (!DESK_ID_RE.test(value)) throw new Error("账号 id 不合法");
  return value;
}

export function deskClipdBrowserKindUrl(id) {
  return `http://desktop-${deskId(id)}:18790/browser-kind`;
}

export function deskClipdBrowserResetUrl(id) {
  return `http://desktop-${deskId(id)}:18790/browser-reset`;
}

export function normalizeBrowserResetMode(raw) {
  const mode = String(raw || "restart").trim().toLowerCase();
  if (!BROWSER_RESET_MODES.includes(mode)) throw new Error("重置方式无效");
  return mode;
}

/**
 * Old desktop images have no /browser-kind or /browser-reset and would treat
 * those POSTs as a clipboard paste. Only talk to a desktop that reports the
 * control fields.
 */
export async function deskBrowserControlReady(id, fetchImpl = globalThis.fetch) {
  const r = await fetchImpl(`http://desktop-${deskId(id)}:18790/browser-profile`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(4_000),
  });
  if (!r.ok) throw new Error("账号容器暂时不可达");
  const runtime = await r.json();
  if (runtime?.schema !== 1 || typeof runtime.browserKind !== "string") {
    throw new Error("桌面镜像版本过旧，不支持浏览器重置；请更新镜像后重试");
  }
  return runtime;
}

/** Idempotent on the desktop: an unchanged kind does not restart Chromium. */
export async function applyDeskBrowserKindLive(id, kind, fetchImpl = globalThis.fetch) {
  const value = String(kind || "") === "browser" ? "browser" : "chatgpt";
  const before = await deskBrowserControlReady(id, fetchImpl);
  if (before.browserKind === value) return value;
  const r = await fetchImpl(deskClipdBrowserKindUrl(id), {
    method: "POST",
    headers: { "content-type": "text/plain; charset=utf-8" },
    body: value,
    signal: AbortSignal.timeout(8_000),
  });
  if (!r.ok) throw new Error("browser kind live apply failed");
  return value;
}

/**
 * Best-effort sync for a freshly started container: gpc-clipd may still be
 * coming up. Returns true when the desktop confirmed the kind.
 */
export async function syncDeskBrowserKind(id, kind, { fetchImpl = globalThis.fetch, attempts = 12, delayMs = 500 } = {}) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await applyDeskBrowserKindLive(id, kind, fetchImpl);
      return true;
    } catch (error) {
      lastError = error;
      if (attempt + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastError || new Error("browser kind live apply failed");
}

/** mode "restart" keeps the login; "hard" also wipes cookies, caches and site storage. */
export async function resetDeskBrowserLive(id, { mode = "restart" } = {}, fetchImpl = globalThis.fetch) {
  const value = normalizeBrowserResetMode(mode);
  await deskBrowserControlReady(id, fetchImpl);
  const r = await fetchImpl(deskClipdBrowserResetUrl(id), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: value }),
    // The desktop waits for Chromium to exit before it answers.
    signal: AbortSignal.timeout(45_000),
  });
  if (!r.ok) {
    let message = "";
    let browserReplaced = false;
    try {
      const body = await r.json();
      message = String(body?.error || "");
      browserReplaced = body?.browserReplaced === true;
    } catch {
      /* non-JSON error body */
    }
    const error = new Error(message || "浏览器没有停下来，请稍后再试");
    // True when the reset failed but the old browser is gone anyway (a hard
    // reset that could not remove everything). Callers must stop pointing at it.
    error.browserReplaced = browserReplaced;
    throw error;
  }
  return value;
}
