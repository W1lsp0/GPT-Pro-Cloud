import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { deskBrowsers } from "./cdp.mjs";
import { IP_LOCATION_URL, normalizeBrowserProfile } from "./browser-profile.mjs";

const DESK_ID_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
const IP_CHECK_HOST = new URL(IP_LOCATION_URL).origin;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function isPublicIpv4(value) {
  const octets = value.split(".").map(Number);
  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && (b === 168 || (b === 0 && c === 0) || (b === 0 && c === 2))) return false;
  if (a === 192 && b === 88 && c === 99) return false;
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

function isPublicIpv6(value) {
  const ip = value.toLowerCase().split("%")[0];
  if (ip === "::" || ip === "::1" || ip.startsWith("fe8") || ip.startsWith("fe9") || ip.startsWith("fea") || ip.startsWith("feb")) return false;
  if (ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("ff") || ip.startsWith("2001:db8:")) return false;
  if (ip.startsWith("::ffff:")) return isPublicIpv4(ip.slice(7));
  return true;
}

export function isPublicIp(value) {
  const clean = String(value || "").replace(/^\[|\]$/g, "").split("%")[0];
  const family = isIP(clean);
  return family === 4 ? isPublicIpv4(clean) : family === 6 ? isPublicIpv6(clean) : false;
}

function expandIpv6(clean) {
  let text = clean;
  const embedded = text.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (embedded) {
    if (isIP(embedded[1]) !== 4) return null;
    const o = embedded[1].split(".").map(Number);
    text = `${text.slice(0, -embedded[1].length)}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  if (text.indexOf("::") !== text.lastIndexOf("::")) return null;
  const compressed = text.includes("::");
  const [head, tail = ""] = text.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const fill = 8 - left.length - right.length;
  if (fill < 0 || (!compressed && fill !== 0)) return null;
  const groups = [...left, ...Array(compressed ? fill : 0).fill("0"), ...right];
  if (groups.length !== 8) return null;
  return groups.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? g.replace(/^0+(?=.)/, "") : null));
}

/**
 * Canonical form of an address so the same IP written two ways compares equal
 * ("2600:1702:6db5:9e00::44" and "2600:1702:6db5:9e00:0:0:0:44"; "::ffff:1.2.3.4" and "1.2.3.4").
 * Empty string when the value is not an IP.
 */
export function ipKey(value) {
  const clean = String(value || "").trim().replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
  const family = isIP(clean);
  if (family === 4) return `4:${clean.split(".").map((part) => String(Number(part))).join(".")}`;
  if (family !== 6) return "";
  const groups = expandIpv6(clean);
  if (!groups || groups.some((g) => g === null)) return "";
  const mapped = groups.slice(0, 5).every((g) => g === "0") && groups[5] === "ffff";
  if (mapped) {
    const hi = Number.parseInt(groups[6], 16);
    const lo = Number.parseInt(groups[7], 16);
    return `4:${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return `6:${groups.join(":")}`;
}

export function sameIp(a, b) {
  const left = ipKey(a);
  return !!left && left === ipKey(b);
}

/** Public addresses seen in WebRTC candidates. Reported for information only. */
export function publicWebrtcIps(candidates = []) {
  const addresses = [];
  for (const entry of Array.isArray(candidates) ? candidates : []) {
    const candidate = typeof entry === "string" ? entry : String(entry?.candidate || "");
    const explicit = typeof entry === "object" ? String(entry?.address || "") : "";
    const tokens = [explicit, ...candidate.split(/\s+/)]
      .map((token) => token.replace(/^[\[(]|[\]),]$/g, "").split("%")[0])
      .filter(Boolean);
    for (const token of tokens) {
      if (isPublicIp(token)) addresses.push(token);
    }
  }
  return [...new Set(addresses)];
}

function stableFingerprintId(live = {}) {
  const screen = live.screen || {};
  const data = {
    userAgent: String(live.userAgent || ""),
    platform: String(live.platform || ""),
    hardwareConcurrency: Number(live.hardwareConcurrency) || null,
    deviceMemory: Number(live.deviceMemory) || null,
    screen: {
      width: Number(screen.width) || null,
      height: Number(screen.height) || null,
      colorDepth: Number(screen.colorDepth) || null,
    },
    canvasHash: String(live.canvasHash || ""),
    webglVendor: String(live.webglVendor || ""),
    webglRenderer: String(live.webglRenderer || ""),
  };
  if (!data.userAgent || !data.platform || !data.canvasHash) return "";
  return createHash("sha256").update(JSON.stringify(data)).digest("hex").slice(0, 16);
}

function countryCode(value) {
  const code = String(value || "").trim().toUpperCase();
  return /^[A-Z]{2}$/.test(code) ? code : "";
}

/**
 * The exit may be reached over IPv4 or IPv6 and a residential exit may rotate
 * addresses, so the exit is verified by country whenever both sides know it.
 * An exact-IP match is only the fallback for a provider answer or a profile
 * without a country. An empty exit address means the page never loaded through
 * the proxy, which always fails.
 *
 * WebRTC candidates are reported but never fail the check on their address:
 * a dual-stack host legitimately shows an IPv4 candidate next to an IPv6 exit.
 * Whether the WebRTC policy is in place (flag, preferences, extension) is
 * checked separately by the configuration-level status.
 */
export function assessLiveBrowserProbe(live = {}, browserProfile = {}) {
  const profile = normalizeBrowserProfile(browserProfile);
  const publicIps = publicWebrtcIps(live.webrtcCandidates);
  const latitude = Number(live.location?.latitude);
  const longitude = Number(live.location?.longitude);
  const fingerprintId = stableFingerprintId(live);
  const expectedCountry = countryCode(profile.countryCode);
  const exitCountry = countryCode(live.ipCountry);
  const exitIp = String(live.ip || "").trim();
  let ip = false;
  if (exitIp) {
    ip = exitCountry && expectedCountry
      ? exitCountry === expectedCountry
      : !!profile.sourceIp && sameIp(exitIp, profile.sourceIp);
  }
  const checks = {
    ip,
    timezone: !!profile.timezone && live.timezone === profile.timezone,
    locale: !!profile.locale && String(live.language || "").toLowerCase() === profile.locale.toLowerCase(),
    location:
      profile.latitude != null &&
      profile.longitude != null &&
      live.geolocationPermission === "granted" &&
      Number.isFinite(latitude) &&
      Number.isFinite(longitude) &&
      Math.abs(latitude - profile.latitude) < 0.000001 &&
      Math.abs(longitude - profile.longitude) < 0.000001,
    webrtc: !live.webrtcError,
    webdriver: live.webdriver === false,
    fingerprint: !!fingerprintId,
  };
  return {
    status: Object.values(checks).every(Boolean) ? "passed" : "failed",
    checks,
    observed: {
      ip: String(live.ip || ""),
      ipCountry: exitCountry,
      expectedCountry,
      timezone: String(live.timezone || ""),
      language: String(live.language || ""),
      languages: Array.isArray(live.languages) ? live.languages.map(String) : [],
      geolocationPermission: String(live.geolocationPermission || ""),
      latitude: Number.isFinite(latitude) ? latitude : null,
      longitude: Number.isFinite(longitude) ? longitude : null,
      accuracy: Number.isFinite(Number(live.location?.accuracy)) ? Number(live.location.accuracy) : null,
      publicWebrtcIps: publicIps,
      webrtcCandidateCount: Array.isArray(live.webrtcCandidates) ? live.webrtcCandidates.length : 0,
      webdriver: live.webdriver,
      userAgent: String(live.userAgent || ""),
      platform: String(live.platform || ""),
      hardwareConcurrency: Number(live.hardwareConcurrency) || null,
      deviceMemory: Number(live.deviceMemory) || null,
      screen: live.screen || null,
      canvasHash: String(live.canvasHash || ""),
      webglVendor: String(live.webglVendor || ""),
      webglRenderer: String(live.webglRenderer || ""),
      fingerprintId,
    },
  };
}

async function evaluate(cdp, sessionId, expression, { awaitPromise = false, timeoutMs = 4_000 } = {}) {
  let lastError;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try {
      return await withTimeout(
        cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise }, sessionId),
        timeoutMs,
        "浏览器实测超时",
      );
    } catch (error) {
      lastError = error;
      await sleep(250);
    }
  }
  throw lastError;
}

const PROBE_EXPRESSION = String.raw`(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let ip = "";
  let ipCountry = "";
  try {
    const raw = JSON.parse(document.body.innerText);
    ip = String(raw.ipAddress || "");
    ipCountry = String(raw.countryCode || "").toUpperCase();
  } catch {}
  const geolocationPermission = await navigator.permissions.query({ name: "geolocation" })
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
  let webrtcError = "";
  try {
    const connection = new RTCPeerConnection({ iceServers: [{ urls: "stun:stun.l.google.com:19302" }] });
    connection.createDataChannel("probe");
    connection.onicecandidate = (event) => {
      if (!event.candidate) return;
      webrtcCandidates.push({
        candidate: event.candidate.candidate,
        address: event.candidate.address || "",
        type: event.candidate.type || "",
        protocol: event.candidate.protocol || ""
      });
    };
    await connection.setLocalDescription(await connection.createOffer());
    await sleep(4000);
    connection.close();
  } catch (error) {
    webrtcError = error.message || String(error);
  }

  let canvasHash = "";
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 240;
    canvas.height = 60;
    const context = canvas.getContext("2d");
    context.fillStyle = "#f2f0ea";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.font = "18px sans-serif";
    context.fillStyle = "#1b1a17";
    context.fillText("GPT-Pro Cloud 2026", 12, 36);
    const bytes = new TextEncoder().encode(canvas.toDataURL());
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    canvasHash = Array.from(digest.slice(0, 8), (byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch {}

  let webglVendor = "";
  let webglRenderer = "";
  try {
    const gl = document.createElement("canvas").getContext("webgl");
    if (gl) {
      const debug = gl.getExtension("WEBGL_debug_renderer_info");
      webglVendor = String(gl.getParameter(debug ? debug.UNMASKED_VENDOR_WEBGL : gl.VENDOR) || "");
      webglRenderer = String(gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER) || "");
    }
  } catch {}

  return {
    ip,
    ipCountry,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    language: navigator.language,
    languages: navigator.languages,
    geolocationPermission,
    location,
    userAgent: navigator.userAgent,
    platform: navigator.platform,
    webdriver: navigator.webdriver,
    hardwareConcurrency: navigator.hardwareConcurrency,
    deviceMemory: navigator.deviceMemory ?? null,
    screen: { width: screen.width, height: screen.height, colorDepth: screen.colorDepth },
    canvasHash,
    webglVendor,
    webglRenderer,
    webrtcCandidates,
    webrtcError
  };
})()`;

/** True once the location page shows its JSON with an address. */
const EXIT_READY_EXPRESSION = String.raw`(() => {
  try {
    const raw = JSON.parse(document.body ? document.body.innerText : "");
    return raw && raw.ipAddress ? "ok" : "";
  } catch {
    return "";
  }
})()`;

/**
 * The exit page takes about 10 s through a residential chain (4 s of it TLS),
 * so the budgets are generous on purpose. A slow exit is not a failed check.
 */
export const EXIT_PAGE_NAVIGATE_MS = 30_000;
export const EXIT_PAGE_WAIT_MS = 45_000;
const EXIT_PAGE_POLL_MS = 250;
/** Geolocation wait (3 s) + WebRTC gathering (4 s) plus the slow exit. */
const PROBE_SCRIPT_MS = 25_000;

export async function probeDeskBrowser(
  id,
  { fetchImpl = globalThis.fetch, pool = deskBrowsers, navigateMs = EXIT_PAGE_NAVIGATE_MS, exitWaitMs = EXIT_PAGE_WAIT_MS, pollMs = EXIT_PAGE_POLL_MS } = {},
) {
  if (!DESK_ID_RE.test(String(id || ""))) throw new Error("账号 id 不合法");
  const cdp = await pool.get(id, { fetchImpl });
  let targetId = "";
  try {
    const created = await withTimeout(
      cdp.send("Target.createTarget", { url: "about:blank", background: true }),
      4_000,
      "无法创建浏览器实测页面",
    );
    targetId = created.targetId || "";
    if (!targetId) throw new Error("无法创建浏览器实测页面");
    const attached = await withTimeout(
      cdp.send("Target.attachToTarget", { targetId, flatten: true }),
      4_000,
      "无法连接浏览器实测页面",
    );
    const sessionId = attached.sessionId;
    await withTimeout(cdp.send("Page.enable", {}, sessionId), 4_000, "浏览器实测超时");
    await withTimeout(cdp.send("Runtime.enable", {}, sessionId), 4_000, "浏览器实测超时");
    await withTimeout(cdp.send("Page.navigate", { url: IP_LOCATION_URL }, sessionId), navigateMs, "出口 IP 检测超时");
    const deadline = Date.now() + Math.max(0, exitWaitMs);
    let exitLoaded = false;
    while (Date.now() < deadline) {
      const ready = await evaluate(cdp, sessionId, "({ ready: document.readyState, url: location.href })");
      if (ready.result?.value?.ready === "complete" && String(ready.result.value.url).startsWith(IP_CHECK_HOST)) {
        const loaded = await evaluate(cdp, sessionId, EXIT_READY_EXPRESSION);
        if (loaded.result?.value === "ok") {
          exitLoaded = true;
          break;
        }
      }
      await sleep(Math.max(0, pollMs));
    }
    // Never report a failed check as "environment not matching" when the exit
    // page simply never arrived.
    if (!exitLoaded) throw new Error("出口定位页没有加载完成");
    const result = await evaluate(cdp, sessionId, PROBE_EXPRESSION, { awaitPromise: true, timeoutMs: PROBE_SCRIPT_MS });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || "浏览器实测脚本失败");
    if (!result.result?.value) throw new Error("浏览器实测没有返回结果");
    return result.result.value;
  } finally {
    if (targetId) {
      await withTimeout(cdp.send("Target.closeTarget", { targetId }), 2_000, "关闭实测页面超时").catch(() => {});
    }
  }
}
