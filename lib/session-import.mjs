import { deskBrowsers, isChatGPTPage } from "./cdp.mjs";

const DESK_ID_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
const MAX_INPUT_LENGTH = 128 * 1024;
const MAX_COOKIES = 100;
const COOKIE_ATTRIBUTE_NAMES = new Set(["domain", "expires", "httponly", "max-age", "path", "samesite", "secure"]);

export function isChatGptCookieDomain(value) {
  const domain = String(value || "").trim().toLowerCase().replace(/^\./, "");
  return domain === "chatgpt.com" || domain.endsWith(".chatgpt.com") || domain === "openai.com" || domain.endsWith(".openai.com");
}

export function isSessionCookieName(value) {
  return /session-token(?:\.\d+)?$/i.test(String(value || ""));
}

function cookieSameSite(value) {
  const normalized = String(value || "").trim().toLowerCase().replaceAll("_", "-");
  if (normalized === "strict") return "Strict";
  if (normalized === "lax") return "Lax";
  if (normalized === "none" || normalized === "no-restriction") return "None";
  return undefined;
}

function validateCookieName(name) {
  const value = String(name || "").trim();
  if (!value || value.length > 256 || /[\s;=]/.test(value)) throw new Error("Cookie 名称无效");
  return value;
}

function validateCookieValue(value) {
  const text = String(value ?? "").trim();
  if (!text || text.length > 32 * 1024 || /[\r\n]/.test(text)) throw new Error("Cookie 内容无效");
  return text;
}

function fromCookieObject(raw) {
  const name = validateCookieName(raw?.name);
  const value = validateCookieValue(raw?.value);
  const rawDomain = String(raw?.domain || "").trim();
  if (rawDomain && !isChatGptCookieDomain(rawDomain)) throw new Error("只允许导入 ChatGPT / OpenAI 域的 Cookie");
  const host = rawDomain.replace(/^\./, "") || "chatgpt.com";
  const path = String(raw?.path || "/");
  if (!path.startsWith("/") || path.length > 1024) throw new Error("Cookie 路径无效");
  const cookie = {
    name,
    value,
    path,
    secure: raw?.secure !== false,
    httpOnly: raw?.httpOnly === true || isSessionCookieName(name),
  };
  if (name.startsWith("__Host-") || !rawDomain) cookie.url = `https://${host}${path}`;
  else cookie.domain = rawDomain;
  const sameSite = cookieSameSite(raw?.sameSite);
  if (sameSite) cookie.sameSite = sameSite;
  const expires = Number(raw?.expires ?? raw?.expirationDate);
  if (Number.isFinite(expires) && expires > Date.now() / 1000) cookie.expires = expires;
  return cookie;
}

function parseCookieHeader(text) {
  const source = text.replace(/^cookie\s*:\s*/i, "");
  const cookies = [];
  for (const part of source.split(";")) {
    const separator = part.indexOf("=");
    if (separator <= 0) continue;
    const name = part.slice(0, separator).trim();
    if (COOKIE_ATTRIBUTE_NAMES.has(name.toLowerCase())) continue;
    const value = part.slice(separator + 1).trim();
    cookies.push(fromCookieObject({ name, value }));
  }
  return cookies;
}

function parseJsonCookies(parsed) {
  if (typeof parsed === "string") return parseSessionCookies(parsed);
  if (Array.isArray(parsed)) return parsed.map(fromCookieObject);
  if (Array.isArray(parsed?.cookies)) return parsed.cookies.map(fromCookieObject);
  if (parsed && typeof parsed === "object" && "name" in parsed && "value" in parsed) return [fromCookieObject(parsed)];
  if (parsed && typeof parsed === "object") {
    return Object.entries(parsed).map(([name, value]) => fromCookieObject({ name, value }));
  }
  throw new Error("无法识别 Session Cookie 格式");
}

export function parseSessionCookies(input) {
  const text = String(input || "").trim();
  if (!text) throw new Error("请粘贴 Session Cookie");
  if (text.length > MAX_INPUT_LENGTH) throw new Error("Session Cookie 内容过大");
  let cookies;
  if (text.startsWith("[") || text.startsWith("{")) {
    try {
      cookies = parseJsonCookies(JSON.parse(text));
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error("Cookie JSON 格式无效");
      throw error;
    }
  } else if (text.includes("=")) {
    cookies = parseCookieHeader(text);
  } else {
    cookies = [fromCookieObject({ name: "__Secure-next-auth.session-token", value: text })];
  }
  if (!cookies.length) throw new Error("没有找到可导入的 Cookie");
  if (cookies.length > MAX_COOKIES) throw new Error(`一次最多导入 ${MAX_COOKIES} 个 Cookie`);
  if (!cookies.some((cookie) => isSessionCookieName(cookie.name))) {
    throw new Error("没有找到 ChatGPT session-token Cookie");
  }
  const unique = new Map();
  for (const cookie of cookies) {
    const scope = cookie.domain || cookie.url || "";
    unique.set(`${cookie.name}\n${scope}\n${cookie.path}`, cookie);
  }
  return [...unique.values()];
}

async function oldSessionCookies(cdp) {
  let current = [];
  try {
    current = (await cdp.send("Storage.getCookies")).cookies || [];
  } catch {
    current = (await cdp.send("Network.getAllCookies")).cookies || [];
  }
  return current.filter((cookie) => isSessionCookieName(cookie.name) && isChatGptCookieDomain(cookie.domain));
}

function cookieScope(cookie) {
  let domain = String(cookie.domain || "").replace(/^\./, "").toLowerCase();
  if (!domain && cookie.url) {
    try {
      domain = new URL(cookie.url).hostname.toLowerCase();
    } catch {
      domain = "";
    }
  }
  return `${cookie.name}\n${domain}\n${cookie.path || "/"}`;
}

async function removeStaleSessionCookies(cdp, old, imported) {
  const importedScopes = new Set(imported.filter((cookie) => isSessionCookieName(cookie.name)).map(cookieScope));
  const stale = old.filter((cookie) => !importedScopes.has(cookieScope(cookie)));
  await Promise.all(
    stale.map((cookie) =>
      cdp.send("Network.deleteCookies", {
        name: cookie.name,
        domain: cookie.domain,
        path: cookie.path || "/",
      }),
    ),
  );
  return stale.length;
}

async function reloadChatGptPages(cdp) {
  const listed = await cdp.send("Target.getTargets");
  const pages = (listed.targetInfos || []).filter(isChatGPTPage);
  let refreshed = 0;
  for (const page of pages) {
    let sessionId = "";
    try {
      const attached = await cdp.send("Target.attachToTarget", { targetId: page.targetId, flatten: true });
      sessionId = attached.sessionId || "";
      if (!sessionId) continue;
      await cdp.send("Page.reload", { ignoreCache: true }, sessionId);
      refreshed += 1;
    } finally {
      if (sessionId) await cdp.send("Target.detachFromTarget", { sessionId }).catch(() => {});
    }
  }
  return refreshed;
}

export async function importChatGptSession(deskId, input, { fetchImpl = globalThis.fetch, pool = deskBrowsers } = {}) {
  if (!DESK_ID_RE.test(String(deskId || ""))) throw new Error("账号 id 不合法");
  const cookies = parseSessionCookies(input);
  const cdp = await pool.get(deskId, { fetchImpl });
  const old = await oldSessionCookies(cdp);
  await cdp.send("Storage.setCookies", { cookies });
  const removed = await removeStaleSessionCookies(cdp, old, cookies);
  const refreshed = await reloadChatGptPages(cdp);
  return {
    imported: cookies.length,
    sessionCookies: cookies.filter((cookie) => isSessionCookieName(cookie.name)).length,
    replaced: old.length,
    removed,
    refreshed,
  };
}
