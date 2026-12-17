import tzLookup from "tz-lookup";
import { createCdpConnection, deskCdpBase, deskJsonNewUrl, rewriteCdpWs, targetIdFromJsonNew } from "../lib/cdp.mjs";
import { IP_LOCATION_URL, normalizeBrowserProfile } from "../lib/browser-profile.mjs";

export { IP_LOCATION_URL };

function localeFromLocation(languages, countryCode) {
  const country = String(countryCode || "").trim().toUpperCase();
  const list = Array.isArray(languages) ? languages : String(languages || "").split(",");
  for (const raw of list) {
    let candidate = String(raw || "").trim().replaceAll("_", "-");
    if (!candidate) continue;
    if (/^[A-Za-z]{2,3}$/.test(candidate) && country) candidate = `${candidate}-${country}`;
    try {
      const [locale] = Intl.getCanonicalLocales(candidate);
      if (/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})+$/.test(locale)) return locale;
    } catch {
      /* try the next provider language */
    }
  }
  return country ? `en-${country}` : "en-US";
}

export function locationProfileFromFreeIpApi(raw, now = new Date()) {
  const latitude = Number(raw?.latitude);
  const longitude = Number(raw?.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) throw new Error("定位服务没有返回有效经纬度");
  let timezone;
  try {
    timezone = tzLookup(latitude, longitude);
  } catch {
    throw new Error("无法从代理位置确定时区");
  }
  const locale = localeFromLocation(raw?.languages, raw?.countryCode);
  const label = [raw?.cityName, raw?.regionName, raw?.countryName]
    .map((value) => String(value || "").trim())
    .filter((value, index, all) => value && all.indexOf(value) === index)
    .join(", ");
  return normalizeBrowserProfile({
    timezone,
    locale,
    latitude,
    longitude,
    accuracy: 50_000,
    locationLabel: label,
    sourceIp: raw?.ipAddress,
    countryCode: raw?.countryCode,
    updatedAt: now.toISOString(),
  });
}

async function createProbeTarget(deskId, fetchImpl) {
  const url = deskJsonNewUrl(deskId, IP_LOCATION_URL);
  let lastError = "无法打开代理定位页";
  for (const method of ["PUT", "GET"]) {
    try {
      const response = await fetchImpl(url, { method, signal: AbortSignal.timeout(4_000) });
      if (!response.ok) {
        lastError = `代理定位页返回 ${response.status}`;
        continue;
      }
      const info = await response.json();
      const targetId = targetIdFromJsonNew(info);
      if (!targetId || !info?.webSocketDebuggerUrl) {
        lastError = "代理定位页没有调试地址";
        continue;
      }
      return { targetId, wsUrl: rewriteCdpWs(info.webSocketDebuggerUrl, deskId) };
    } catch (error) {
      lastError = error?.message || lastError;
    }
  }
  throw new Error(lastError);
}

export async function probeDeskProxyLocation(
  deskId,
  {
    fetchImpl = globalThis.fetch,
    connect = createCdpConnection,
    // The location page takes about 10 s through a residential chain; three
    // slow attempts must still fit, with room for a slower exit.
    timeoutMs = 45_000,
    pollMs = 400,
    now = () => new Date(),
  } = {},
) {
  const { targetId, wsUrl } = await createProbeTarget(deskId, fetchImpl);
  const cdp = connect(wsUrl);
  const deadline = Date.now() + timeoutMs;
  let lastError = "代理出口定位超时";
  try {
    await cdp.ready;
    while (Date.now() < deadline) {
      try {
        const result = await cdp.send("Runtime.evaluate", {
          expression: "document.body ? document.body.innerText : ''",
          returnByValue: true,
        });
        const text = String(result?.result?.value || "").trim();
        if (text) {
          const raw = JSON.parse(text);
          return locationProfileFromFreeIpApi(raw, now());
        }
      } catch (error) {
        lastError = error instanceof SyntaxError ? "定位服务返回了非 JSON 页面" : error?.message || lastError;
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    throw new Error(lastError);
  } finally {
    try {
      await cdp.send("Page.close");
    } catch {
      try {
        await fetchImpl(`${deskCdpBase(deskId)}/json/close/${encodeURIComponent(targetId)}`, {
          signal: AbortSignal.timeout(2_500),
        });
      } catch {
        /* target may already be closed */
      }
    }
    cdp.close();
  }
}
