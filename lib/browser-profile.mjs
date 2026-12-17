export const EMPTY_BROWSER_PROFILE = Object.freeze({
  timezone: "",
  locale: "",
  latitude: null,
  longitude: null,
  accuracy: null,
  locationLabel: "",
  sourceIp: "",
  countryCode: "",
  updatedAt: "",
});

/** Provider used to derive the environment from the proxy exit, and to check a WebRTC candidate's country. */
export const IP_LOCATION_URL = "https://free.freeipapi.com/api/v1/json";

function optionalNumber(value) {
  if (value == null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : NaN;
}

function shortText(value, max, message) {
  const text = String(value || "").trim();
  if (text.length > max) throw new Error(message);
  return text;
}

export function normalizeBrowserProfile(raw = {}) {
  let timezone = String(raw?.timezone || "").trim();
  if (timezone.length > 64) throw new Error("时区名称太长");
  if (timezone) {
    try {
      timezone = new Intl.DateTimeFormat("en-US", { timeZone: timezone }).resolvedOptions().timeZone;
    } catch {
      throw new Error("时区必须是有效的 IANA 名称，例如 Asia/Shanghai");
    }
  }

  const localeInput = String(raw?.locale || "").trim();
  if (localeInput.length > 35) throw new Error("语言标签太长");
  let locale = "";
  if (localeInput) {
    try {
      [locale] = Intl.getCanonicalLocales(localeInput);
      if (!/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/.test(locale)) throw new Error("unsupported locale shape");
    } catch {
      throw new Error("语言必须是有效的 BCP 47 标签，例如 zh-CN");
    }
  }

  const latitude = optionalNumber(raw?.latitude);
  const longitude = optionalNumber(raw?.longitude);
  let accuracy = optionalNumber(raw?.accuracy);
  if ((latitude == null) !== (longitude == null)) throw new Error("位置必须同时包含经纬度");
  if (latitude != null && (!Number.isFinite(latitude) || latitude < -90 || latitude > 90)) {
    throw new Error("纬度必须在 -90 到 90 之间");
  }
  if (longitude != null && (!Number.isFinite(longitude) || longitude < -180 || longitude > 180)) {
    throw new Error("经度必须在 -180 到 180 之间");
  }
  if (latitude == null) accuracy = null;
  else if (accuracy == null) accuracy = 50_000;
  else if (!Number.isFinite(accuracy) || accuracy < 1_000 || accuracy > 200_000) {
    throw new Error("位置精度必须在 1 到 200 公里之间");
  }

  const locationLabel = shortText(raw?.locationLabel, 120, "位置名称太长");
  const sourceIp = shortText(raw?.sourceIp, 64, "出口 IP 太长");
  const countryCode = shortText(raw?.countryCode, 2, "国家代码无效").toUpperCase();
  if (countryCode && !/^[A-Z]{2}$/.test(countryCode)) throw new Error("国家代码无效");
  const updatedAt = shortText(raw?.updatedAt, 40, "位置更新时间无效");
  if (updatedAt && !Number.isFinite(Date.parse(updatedAt))) throw new Error("位置更新时间无效");

  return {
    timezone,
    locale,
    latitude,
    longitude,
    accuracy,
    locationLabel: latitude == null ? "" : locationLabel,
    sourceIp: latitude == null ? "" : sourceIp,
    countryCode: latitude == null ? "" : countryCode,
    updatedAt: latitude == null ? "" : updatedAt,
  };
}

export function deskClipdBrowserProfileUrl(id) {
  return `http://desktop-${id}:18790/browser-profile`;
}

export async function applyDeskBrowserProfileLive(id, profile, fetchImpl = globalThis.fetch) {
  const normalized = normalizeBrowserProfile(profile);
  const r = await fetchImpl(deskClipdBrowserProfileUrl(id), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(normalized),
  });
  if (!r.ok) throw new Error("browser profile live apply failed");
  return normalized;
}
