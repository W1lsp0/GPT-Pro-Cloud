import { normalizeBrowserProfile } from "./browser-profile.mjs";

const DESK_ID_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;

export function deskBrowserStatusUrl(id) {
  if (!DESK_ID_RE.test(String(id || ""))) throw new Error("账号 id 不合法");
  return `http://desktop-${id}:18790/browser-profile`;
}

export async function readDeskBrowserRuntime(id, fetchImpl = globalThis.fetch) {
  const response = await fetchImpl(deskBrowserStatusUrl(id), {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(4_000),
  });
  if (!response.ok) throw new Error(`browser status ${response.status}`);
  const runtime = await response.json();
  if (runtime?.schema !== 1) throw new Error("desktop image does not expose browser status");
  return runtime;
}

/**
 * Wait until a desktop answers its status endpoint. Resolves with the runtime,
 * or null when it did not answer within the timeout (still starting, or down).
 */
export async function waitForDeskRuntime(
  id,
  { fetchImpl = globalThis.fetch, timeoutMs = 90_000, intervalMs = 2_000 } = {},
) {
  // An id that is not valid will never become valid by waiting: fail at once
  // instead of retrying until the timeout.
  deskBrowserStatusUrl(id);
  const deadline = Date.now() + Math.max(0, timeoutMs);
  for (;;) {
    try {
      return await readDeskBrowserRuntime(id, fetchImpl);
    } catch {
      /* the desktop is still starting */
    }
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, intervalMs)));
  }
}

export function assessBrowserEnvironment({ proxy = "", browserProfile = {}, runtime = null, error = "" } = {}) {
  const profile = normalizeBrowserProfile(browserProfile);
  const protections = runtime?.protections || {};
  const effective = runtime?.effective || {};
  const configured = runtime?.configured || {};
  const pending = runtime?.environmentPending === true;
  const checks = {
    running: runtime?.chromiumRunning === true,
    persistentProfile: protections.persistentProfile === true,
    sandbox: protections.sandbox === true,
    webrtc: protections.webrtcLeakMitigation === true,
    quic: protections.quicDisabled === true,
    proxy: runtime?.proxyConfigured === true,
    timezone:
      !!profile.timezone &&
      configured.timezone === true &&
      effective.timezone === profile.timezone,
    locale:
      !!profile.locale &&
      configured.locale === true &&
      String(effective.locale || "").toLowerCase() === profile.locale.toLowerCase(),
    location:
      profile.latitude != null &&
      profile.longitude != null &&
      configured.location === true &&
      protections.locationOverride === true &&
      Math.abs(Number(effective.latitude) - profile.latitude) < 0.000001 &&
      Math.abs(Number(effective.longitude) - profile.longitude) < 0.000001,
  };
  const available = !!runtime;
  const enabled = available && !pending && Object.values(checks).every(Boolean);
  return {
    status: enabled ? "enabled" : pending ? "pending" : available ? "incomplete" : "unavailable",
    pending,
    checks,
    effective: {
      timezone: String(effective.timezone || ""),
      locale: String(effective.locale || ""),
      latitude: effective.latitude != null && Number.isFinite(Number(effective.latitude)) ? Number(effective.latitude) : null,
      longitude: effective.longitude != null && Number.isFinite(Number(effective.longitude)) ? Number(effective.longitude) : null,
    },
    configured: {
      proxy: !!String(proxy || "").trim(),
      timezone: profile.timezone,
      locale: profile.locale,
      latitude: profile.latitude,
      longitude: profile.longitude,
      locationLabel: profile.locationLabel,
      sourceIp: profile.sourceIp,
    },
    error: available ? "" : String(error || "无法读取桌面运行状态"),
  };
}

export async function inspectDeskBrowserEnvironment(
  { id, name, proxy = "", browserProfile = {} },
  fetchImpl = globalThis.fetch,
) {
  try {
    const runtime = await readDeskBrowserRuntime(id, fetchImpl);
    return { id, name, ...assessBrowserEnvironment({ proxy, browserProfile, runtime }) };
  } catch (error) {
    return {
      id,
      name,
      ...assessBrowserEnvironment({ proxy, browserProfile, error: error?.message || String(error) }),
    };
  }
}
