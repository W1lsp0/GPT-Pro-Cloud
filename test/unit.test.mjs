import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  rewriteProxyUrl,
  chromiumStartUrl,
  chromiumExtraFlags,
  DEFAULT_START_URL,
  deskClipdProxyUrl,
  deskClipdProxyEnvironmentUrl,
  applyDeskProxyLive,
  applyDeskProxiesLive,
  applyDeskProxyEnvironmentLive,
} from "../lib/proxy.mjs";
import { applyDeskCdpLive, chromiumCdpArgs, deskClipdCdpUrl, parseCdpFlag } from "../lib/cdp.mjs";
import {
  applyDeskBrowserProfileLive,
  deskClipdBrowserProfileUrl,
  EMPTY_BROWSER_PROFILE,
  normalizeBrowserProfile,
} from "../lib/browser-profile.mjs";
import { assessBrowserEnvironment, deskBrowserStatusUrl, waitForDeskRuntime } from "../lib/browser-status.mjs";
import { assessLiveBrowserProbe, EXIT_PAGE_NAVIGATE_MS, EXIT_PAGE_WAIT_MS, ipKey, isPublicIp, probeDeskBrowser, publicWebrtcIps, sameIp } from "../lib/browser-probe.mjs";
import { importChatGptSession, isChatGptCookieDomain, isSessionCookieName, parseSessionCookies } from "../lib/session-import.mjs";
import { locationProfileFromFreeIpApi } from "../gateway/proxy-location.mjs";
import {
  applyDeskBrowserKindLive,
  deskClipdBrowserKindUrl,
  deskClipdBrowserResetUrl,
  normalizeBrowserResetMode,
  resetDeskBrowserLive,
  syncDeskBrowserKind,
} from "../lib/browser-control.mjs";
import {
  requirePasswordConfigured,
  hashPassword,
  passwordMatches,
  needsRehash,
  createSessionToken,
  readSession,
  createLoginLimiter,
} from "../lib/auth.mjs";
import { scryptSync } from "node:crypto";
import { parseInstances } from "../lib/instances.mjs";

describe("rewriteProxyUrl", () => {
  it("keeps empty proxy empty", () => {
    assert.equal(rewriteProxyUrl(""), "");
    assert.equal(rewriteProxyUrl("   "), "");
    assert.equal(rewriteProxyUrl(undefined), "");
  });

  it("rewrites loopback HTTP and SOCKS hosts", () => {
    assert.equal(rewriteProxyUrl("http://127.0.0.1:7890"), "http://host.docker.internal:7890");
    assert.equal(rewriteProxyUrl("socks5://localhost:7891"), "socks5://host.docker.internal:7891");
    assert.equal(rewriteProxyUrl("http://[::1]:7890"), "http://host.docker.internal:7890");
  });
});

describe("chromium flags", () => {
  it("defaults to ChatGPT", () => {
    assert.equal(chromiumStartUrl(""), DEFAULT_START_URL);
    assert.equal(DEFAULT_START_URL, "https://chatgpt.com");
  });

  it("passes rewritten proxy to --proxy-server", () => {
    const flags = chromiumExtraFlags({ startUrl: "https://chatgpt.com", proxyUrl: "http://127.0.0.1:7890" });
    assert.ok(flags.includes("https://chatgpt.com"));
    assert.equal(flags.some((flag) => flag.startsWith("--app=")), false);
    assert.ok(flags.includes("--proxy-server=http://host.docker.internal:7890"));
  });

  it("omits remote-debugging flags unless CDP is on", () => {
    assert.deepEqual(chromiumCdpArgs(false), []);
    assert.deepEqual(chromiumCdpArgs(true), [
      "--remote-debugging-port=9222",
      "--remote-debugging-address=127.0.0.1",
      "--remote-allow-origins=*",
    ]);
    assert.equal(parseCdpFlag(""), false);
    assert.equal(parseCdpFlag("0"), false);
    assert.equal(parseCdpFlag("1"), true);
    assert.equal(deskClipdCdpUrl("a"), "http://desktop-a:18790/cdp");
  });

  it("pushes a CDP toggle to clipd so Chromium restarts with or without the debug port", async () => {
    const calls = [];
    const fetchImpl = async (url, opts) => {
      calls.push({ url, method: opts.method, body: opts.body });
      return { ok: true };
    };
    await applyDeskCdpLive("a", true, fetchImpl);
    await applyDeskCdpLive("b", false, fetchImpl);
    assert.equal(calls[0].url, "http://desktop-a:18790/cdp");
    assert.equal(calls[0].body, "1");
    assert.equal(calls[1].url, "http://desktop-b:18790/cdp");
    assert.equal(calls[1].body, "0");
  });

  it("pushes a proxy to clipd for one desk and for every desk", async () => {
    assert.equal(deskClipdProxyUrl("c"), "http://desktop-c:18790/proxy");
    const calls = [];
    const fetchImpl = async (url, opts) => {
      calls.push({ url, method: opts.method, body: opts.body });
      return { ok: url.includes("desktop-b") ? false : true };
    };
    await applyDeskProxyLive("a", "http://127.0.0.1:7890", fetchImpl);
    const { failed } = await applyDeskProxiesLive(["a", "b"], "socks5://10.0.0.2:1080", fetchImpl);
    assert.deepEqual(failed, ["b"]);
    assert.equal(calls[0].url, "http://desktop-a:18790/proxy");
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].body, "http://127.0.0.1:7890");
    assert.equal(calls.length, 3);
    assert.ok(calls.slice(1).every((c) => c.body === "socks5://10.0.0.2:1080"));
    assert.deepEqual(
      calls.slice(1).map((c) => c.url).sort(),
      ["http://desktop-a:18790/proxy", "http://desktop-b:18790/proxy"],
    );
  });

  it("atomically clears or replaces proxy-derived browser fields", async () => {
    const calls = [];
    const fetchImpl = async (url, opts) => {
      calls.push({ url, ...opts });
      return { ok: true };
    };
    assert.equal(deskClipdProxyEnvironmentUrl("a"), "http://desktop-a:18790/proxy-environment");
    await applyDeskProxyEnvironmentLive(
      "a",
      { proxy: "socks5://proxy:1080", browserProfile: {}, pending: true },
      fetchImpl,
    );
    await applyDeskProxyEnvironmentLive(
      "a",
      {
        proxy: "socks5://proxy:1080",
        browserProfile: {
          timezone: "America/Los_Angeles",
          locale: "en-US",
          latitude: 34.0544,
          longitude: -118.267,
        },
        pending: false,
      },
      fetchImpl,
    );
    const pending = JSON.parse(calls[0].body);
    const ready = JSON.parse(calls[1].body);
    assert.equal(pending.pending, true);
    assert.deepEqual(pending.browserProfile, EMPTY_BROWSER_PROFILE);
    assert.equal(ready.pending, false);
    assert.equal(ready.browserProfile.timezone, "America/Los_Angeles");
    assert.equal(ready.browserProfile.accuracy, 50_000);
  });
});

describe("stable browser profile", () => {
  it("validates IANA timezones and canonicalizes BCP 47 locales", () => {
    assert.deepEqual(normalizeBrowserProfile({ timezone: " Asia/Shanghai ", locale: "EN-us" }), {
      ...EMPTY_BROWSER_PROFILE,
      timezone: "Asia/Shanghai",
      locale: "en-US",
    });
    assert.deepEqual(normalizeBrowserProfile({}), EMPTY_BROWSER_PROFILE);
    assert.deepEqual(normalizeBrowserProfile({ timezone: "america/new_york" }), {
      ...EMPTY_BROWSER_PROFILE,
      timezone: "America/New_York",
      locale: "",
    });
    assert.throws(() => normalizeBrowserProfile({ timezone: "Mars/Olympus" }), /IANA/);
    assert.throws(() => normalizeBrowserProfile({ locale: "not_a_locale" }), /BCP 47/);
    assert.throws(() => normalizeBrowserProfile({ locale: "x-private" }), /BCP 47/);
  });

  it("pushes the normalized profile to the desk control service", async () => {
    const calls = [];
    const fetchImpl = async (url, opts) => {
      calls.push({ url, ...opts });
      return { ok: true };
    };
    const profile = await applyDeskBrowserProfileLive(
      "a",
      { timezone: "America/New_York", locale: "en-us" },
      fetchImpl,
    );
    assert.equal(deskClipdBrowserProfileUrl("a"), "http://desktop-a:18790/browser-profile");
    assert.deepEqual(profile, { ...EMPTY_BROWSER_PROFILE, timezone: "America/New_York", locale: "en-US" });
    assert.equal(calls[0].url, "http://desktop-a:18790/browser-profile");
    assert.equal(calls[0].headers["content-type"], "application/json");
    assert.deepEqual(JSON.parse(calls[0].body), profile);
  });
});

describe("browser environment status", () => {
  const runtime = {
    schema: 1,
    chromiumRunning: true,
    environmentPending: false,
    proxyConfigured: true,
    configured: { timezone: true, locale: true, location: true },
    effective: { timezone: "America/New_York", locale: "en-US", latitude: 40.7128, longitude: -74.006 },
    protections: {
      persistentProfile: true,
      sandbox: true,
      webrtcLeakMitigation: true,
      quicDisabled: true,
      locationOverride: true,
    },
  };

  it("reports enabled only when the fixed environment is active", () => {
    assert.equal(deskBrowserStatusUrl("account-1"), "http://desktop-account-1:18790/browser-profile");
    assert.throws(() => deskBrowserStatusUrl("../bad"), /id/);
    const result = assessBrowserEnvironment({
      proxy: "socks5://proxy:1080",
      browserProfile: {
        timezone: "America/New_York",
        locale: "en-us",
        latitude: 40.7128,
        longitude: -74.006,
      },
      runtime,
    });
    assert.equal(result.status, "enabled");
    assert.equal(Object.values(result.checks).every(Boolean), true);
  });

  it("does not mistake defaults or saved-only settings for an active environment", () => {
    const defaults = assessBrowserEnvironment({ runtime });
    assert.equal(defaults.status, "incomplete");
    assert.equal(defaults.checks.timezone, false);
    assert.equal(defaults.checks.locale, false);
    const unavailable = assessBrowserEnvironment({
      proxy: "http://proxy:8080",
      browserProfile: { timezone: "UTC", locale: "en-US" },
      error: "legacy image",
    });
    assert.equal(unavailable.status, "unavailable");
    assert.equal(unavailable.error, "legacy image");
    const pending = assessBrowserEnvironment({
      proxy: "http://proxy:8080",
      browserProfile: {},
      runtime: { ...runtime, environmentPending: true },
    });
    assert.equal(pending.status, "pending");
    assert.equal(pending.pending, true);
  });
});

describe("live browser environment probe", () => {
  const profile = {
    timezone: "America/Los_Angeles",
    locale: "en-US",
    latitude: 36.1716,
    longitude: -115.139,
    accuracy: 50_000,
    sourceIp: "198.51.100.42",
    countryCode: "US",
    locationLabel: "Las Vegas, Nevada, United States",
  };
  const live = {
    ip: "198.51.100.42",
    ipCountry: "US",
    timezone: "America/Los_Angeles",
    language: "en-US",
    languages: ["en-US", "en"],
    geolocationPermission: "granted",
    location: { latitude: 36.1716, longitude: -115.139, accuracy: 50_000 },
    userAgent: "Mozilla/5.0 Chrome/149.0.0.0 Safari/537.36",
    platform: "Linux x86_64",
    webdriver: false,
    hardwareConcurrency: 6,
    deviceMemory: 32,
    screen: { width: 1024, height: 768, colorDepth: 24 },
    canvasHash: "0123456789abcdef",
    webglVendor: "Google Inc.",
    webglRenderer: "ANGLE",
    webrtcCandidates: [],
    webrtcError: "",
  };

  it("recognizes public WebRTC candidates but ignores private and mDNS addresses", () => {
    assert.equal(isPublicIp("179.253.233.127"), true);
    assert.equal(isPublicIp("192.168.1.9"), false);
    assert.equal(isPublicIp("fd12::1"), false);
    assert.deepEqual(
      publicWebrtcIps([
        { candidate: "candidate:1 1 udp 1 192.168.1.9 53000 typ host", address: "192.168.1.9" },
        { candidate: "candidate:2 1 udp 1 workstation.local 53001 typ host", address: "workstation.local" },
        { candidate: "candidate:3 1 udp 1 179.253.233.127 53002 typ srflx", address: "179.253.233.127" },
      ]),
      ["179.253.233.127"],
    );
  });

  it("treats one address written two ways as the same IP", () => {
    assert.equal(sameIp("2600:1702:6db5:9e00::44", "2600:1702:6DB5:9E00:0:0:0:44"), true);
    assert.equal(sameIp("2600:1702:6db5:9e00::44", "2600:1702:6db5:9e01::44"), false);
    assert.equal(sameIp("::ffff:179.253.233.127", "179.253.233.127"), true);
    assert.equal(sameIp("179.253.233.127", "179.253.233.128"), false);
    assert.equal(sameIp("179.253.233.127", "workstation.local"), false);
    assert.equal(ipKey("2600::1::2"), "");
    assert.equal(ipKey("2600:1:2:3:4:5:6:7:8"), "");
  });

  it("passes only when live proxy-derived values and privacy checks agree", () => {
    const passed = assessLiveBrowserProbe(live, profile);
    assert.equal(passed.status, "passed");
    assert.equal(Object.values(passed.checks).every(Boolean), true);
    assert.equal(Object.values(passed.checks).every((value) => typeof value === "boolean"), true);
    assert.match(passed.observed.fingerprintId, /^[0-9a-f]{16}$/);

    const wrongTimezone = assessLiveBrowserProbe({ ...live, timezone: "UTC" }, profile);
    assert.equal(wrongTimezone.status, "failed");
    assert.equal(wrongTimezone.checks.timezone, false);

    const wrongCountry = assessLiveBrowserProbe({ ...live, ipCountry: "BR" }, profile);
    assert.equal(wrongCountry.status, "failed");
    assert.equal(wrongCountry.checks.ip, false);

    const brokenRtc = assessLiveBrowserProbe({ ...live, webrtcError: "boom" }, profile);
    assert.equal(brokenRtc.status, "failed");
    assert.equal(brokenRtc.checks.webrtc, false);
  });

  it("accepts a dual-stack exit and reports WebRTC candidates without failing on them", () => {
    // IPv6 exit, IPv4 WebRTC candidate on the same dual-stack host.
    const dualStack = assessLiveBrowserProbe(
      {
        ...live,
        ip: "2600:1702:6db5:9e00:0:0:0:44",
        webrtcCandidates: [{ candidate: "candidate:3 1 udp 1 179.253.233.127 53002 typ srflx" }],
      },
      { ...profile, sourceIp: "2600:1702:6db5:9e00::44" },
    );
    assert.equal(dualStack.status, "passed");
    assert.equal(dualStack.checks.ip, true);
    assert.equal(dualStack.checks.webrtc, true);
    assert.deepEqual(dualStack.observed.publicWebrtcIps, ["179.253.233.127"]);

    // The same exit reached over IPv4, and a rotated address in the same country.
    const v4 = assessLiveBrowserProbe({ ...live, ip: "179.253.233.127" }, profile);
    assert.equal(v4.status, "passed");
    const rotated = assessLiveBrowserProbe({ ...live, ip: "198.51.100.99" }, profile);
    assert.equal(rotated.status, "passed");
  });

  it("falls back to an exact IP match when either side has no country", () => {
    const legacy = { ...profile, countryCode: "" };
    assert.equal(assessLiveBrowserProbe({ ...live, ipCountry: "" }, legacy).checks.ip, true);
    assert.equal(assessLiveBrowserProbe({ ...live, ip: "198.51.100.9", ipCountry: "" }, legacy).checks.ip, false);
    // The provider answered without a country while the profile has one.
    assert.equal(assessLiveBrowserProbe({ ...live, ipCountry: "" }, profile).checks.ip, true);
    assert.equal(assessLiveBrowserProbe({ ...live, ip: "198.51.100.9", ipCountry: "" }, profile).checks.ip, false);
  });

  it("fails the exit check when the page never loaded through the proxy", () => {
    const empty = assessLiveBrowserProbe({ ...live, ip: "", ipCountry: "US" }, profile);
    assert.equal(empty.checks.ip, false);
    assert.equal(empty.status, "failed");
  });
});

describe("ChatGPT session import", () => {
  it("accepts a raw token, Cookie header, and browser cookie JSON", () => {
    const raw = parseSessionCookies("raw-token-value");
    assert.equal(raw[0].name, "__Secure-next-auth.session-token");
    assert.equal(raw[0].value, "raw-token-value");
    assert.equal(raw[0].url, "https://chatgpt.com/");

    const header = parseSessionCookies(
      "__Secure-authjs.session-token.0=first=part; __Secure-authjs.session-token.1=second; cf_clearance=clear",
    );
    assert.equal(header.length, 3);
    assert.equal(header[0].value, "first=part");
    assert.equal(header.filter((cookie) => isSessionCookieName(cookie.name)).length, 2);

    const exported = parseSessionCookies(
      JSON.stringify({
        cookies: [
          { name: "__Secure-next-auth.session-token", value: "session", domain: ".chatgpt.com", httpOnly: true },
          { name: "cf_clearance", value: "clearance", domain: ".chatgpt.com", sameSite: "no_restriction" },
        ],
      }),
    );
    assert.equal(exported[0].domain, ".chatgpt.com");
    assert.equal(exported[1].sameSite, "None");
    assert.equal(isChatGptCookieDomain("auth.openai.com"), true);
  });

  it("rejects exports for unrelated domains or without a session cookie", () => {
    assert.throws(
      () => parseSessionCookies('[{"name":"session-token","value":"secret","domain":".example.com"}]'),
      /只允许/,
    );
    assert.throws(() => parseSessionCookies("cf_clearance=only-clearance"), /session-token/);
    assert.throws(() => parseSessionCookies(""), /粘贴/);
  });

  it("replaces old session fragments, imports once, and reloads ChatGPT", async () => {
    const calls = [];
    const cdp = {
      async send(method, params, sessionId) {
        calls.push({ method, params, sessionId });
        if (method === "Storage.getCookies") {
          return {
            cookies: [
              { name: "__Secure-next-auth.session-token.0", domain: ".chatgpt.com", path: "/" },
              { name: "other", domain: ".chatgpt.com", path: "/" },
            ],
          };
        }
        if (method === "Target.getTargets") {
          return { targetInfos: [{ targetId: "page-1", type: "page", url: "https://chatgpt.com/" }] };
        }
        if (method === "Target.attachToTarget") return { sessionId: "session-1" };
        return {};
      },
    };
    const result = await importChatGptSession(
      "a",
      "__Secure-next-auth.session-token=new-session; cf_clearance=new-clearance",
      { pool: { get: async () => cdp } },
    );
    assert.deepEqual(result, { imported: 2, sessionCookies: 1, replaced: 1, removed: 1, refreshed: 1 });
    assert.equal(calls.filter((call) => call.method === "Network.deleteCookies").length, 1);
    assert.equal(calls.find((call) => call.method === "Storage.setCookies").params.cookies.length, 2);
    assert.ok(
      calls.findIndex((call) => call.method === "Storage.setCookies") <
        calls.findIndex((call) => call.method === "Network.deleteCookies"),
    );
    assert.equal(calls.filter((call) => call.method === "Page.reload").length, 1);
    assert.equal(calls.filter((call) => call.method === "Target.detachFromTarget").length, 1);
  });
});

describe("proxy IP location", () => {
  it("maps provider coordinates to a stable timezone, locale, and coarse position", () => {
    const profile = locationProfileFromFreeIpApi(
      {
        ipAddress: "203.0.113.10",
        latitude: 34.0544,
        longitude: -118.267,
        cityName: "Los Angeles",
        regionName: "California",
        countryName: "United States",
        countryCode: "US",
        languages: ["en", "es"],
      },
      new Date("2026-09-20T12:00:00.000Z"),
    );
    assert.equal(profile.timezone, "America/Los_Angeles");
    assert.equal(profile.locale, "en-US");
    assert.equal(profile.locationLabel, "Los Angeles, California, United States");
    assert.equal(profile.sourceIp, "203.0.113.10");
    assert.equal(profile.accuracy, 50_000);
    assert.equal(profile.updatedAt, "2026-09-20T12:00:00.000Z");
  });
});

describe("auth", () => {
  it("refuses empty password", () => {
    assert.throws(() => requirePasswordConfigured(""), /empty/);
    assert.throws(() => requirePasswordConfigured("  "), /empty/);
  });

  it("rejects a wrong password and accepts the configured one", () => {
    const expected = hashPassword("unit-login-pass");
    assert.equal(passwordMatches("wrong-password", expected), false);
    assert.equal(passwordMatches("unit-login-pass", expected), true);
    const sessions = new Map();
    const token = createSessionToken();
    sessions.set(token, { expires: Date.now() + 60_000 });
    assert.equal(readSession(sessions, token).expires > Date.now(), true);
    assert.equal(readSession(sessions, "nope"), null);
  });

  it("salts every hash and flags the legacy format for rehash", () => {
    const a = hashPassword("same-password");
    const b = hashPassword("same-password");
    assert.notEqual(a, b);
    assert.equal(needsRehash(a), false);
    const legacy = scryptSync("old-pass", "gpc-v0", 32).toString("base64");
    assert.equal(needsRehash(legacy), true);
    assert.equal(passwordMatches("old-pass", legacy), true);
    assert.equal(passwordMatches("wrong", legacy), false);
  });

  it("locks a key after repeated login failures and resets on success", () => {
    const limiter = createLoginLimiter({ maxFails: 3, windowMs: 1000 });
    const now = 1_000_000;
    assert.equal(limiter.blocked("ip|u", now), false);
    limiter.fail("ip|u", now);
    limiter.fail("ip|u", now);
    assert.equal(limiter.blocked("ip|u", now), false);
    limiter.fail("ip|u", now);
    assert.equal(limiter.blocked("ip|u", now), true);
    assert.equal(limiter.blocked("ip|other", now), false);
    assert.equal(limiter.blocked("ip|u", now + 1001), false);
    limiter.fail("ip|u", now + 2000);
    limiter.ok("ip|u");
    assert.equal(limiter.blocked("ip|u", now + 2000), false);
  });
});

describe("instances", () => {
  it("parses two isolated desktops", () => {
    const list = parseInstances("a,b");
    assert.equal(list.length, 2);
    assert.equal(list[0].id, "a");
    assert.equal(list[1].id, "b");
    assert.equal(list[0].target, "http://desktop-a:3000");
    assert.equal(list[0].name, "ChatGPT");
    assert.equal(list[1].name, "ChatGPT 2");
    assert.notEqual(list[0].target, list[1].target);
  });
});

describe("browser control client", () => {
  const runtime = (extra = {}) => ({ schema: 1, browserKind: "chatgpt", ...extra });

  it("builds desktop URLs and rejects unsafe ids", () => {
    assert.equal(deskClipdBrowserKindUrl("a"), "http://desktop-a:18790/browser-kind");
    assert.equal(deskClipdBrowserResetUrl("account-1"), "http://desktop-account-1:18790/browser-reset");
    assert.throws(() => deskClipdBrowserKindUrl("../bad"), /id/);
    assert.throws(() => deskClipdBrowserResetUrl("../bad"), /id/);
  });

  it("accepts only the two reset modes", () => {
    assert.equal(normalizeBrowserResetMode("restart"), "restart");
    assert.equal(normalizeBrowserResetMode("HARD"), "hard");
    assert.equal(normalizeBrowserResetMode(undefined), "restart");
    assert.equal(normalizeBrowserResetMode(""), "restart");
    assert.throws(() => normalizeBrowserResetMode("wipe"), /重置方式无效/);
  });

  it("posts the reset mode and surfaces the desktop's refusal", async () => {
    const calls = [];
    const ok = async (url, opts) => {
      calls.push({ url, ...opts });
      if (url.endsWith("/browser-profile")) return { ok: true, status: 200, json: async () => runtime() };
      return { ok: true, status: 204 };
    };
    assert.equal(await resetDeskBrowserLive("a", { mode: "hard" }, ok), "hard");
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, "http://desktop-a:18790/browser-profile");
    assert.equal(calls[1].url, "http://desktop-a:18790/browser-reset");
    assert.equal(calls[1].method, "POST");
    assert.deepEqual(JSON.parse(calls[1].body), { mode: "hard" });

    const refused = async (url) => {
      if (url.endsWith("/browser-profile")) return { ok: true, status: 200, json: async () => runtime() };
      return { ok: false, status: 503, json: async () => ({ error: "browser did not stop" }) };
    };
    await assert.rejects(() => resetDeskBrowserLive("a", { mode: "restart" }, refused), /browser did not stop/);
  });

  it("never posts to a desktop that does not report browser control", async () => {
    const posted = [];
    const fetchImpl = async (url, opts = {}) => {
      if (opts.method === "POST") posted.push(url);
      return { ok: true, status: 200, json: async () => ({ schema: 1 }) };
    };
    await assert.rejects(() => resetDeskBrowserLive("a", { mode: "restart" }, fetchImpl), /版本过旧/);
    await assert.rejects(() => applyDeskBrowserKindLive("a", "browser", fetchImpl), /版本过旧/);
    assert.deepEqual(posted, []);
  });

  it("does not touch a desktop whose kind already matches", async () => {
    const posted = [];
    const fetchImpl = async (url, opts = {}) => {
      if (opts.method === "POST") posted.push(url);
      return { ok: true, status: 200, json: async () => runtime({ browserKind: "browser" }) };
    };
    assert.equal(await applyDeskBrowserKindLive("a", "browser", fetchImpl), "browser");
    assert.deepEqual(posted, []);

    const switching = async (url, opts = {}) => {
      if (opts.method === "POST") posted.push({ url, body: opts.body });
      return { ok: true, status: 200, json: async () => runtime({ browserKind: "chatgpt" }) };
    };
    assert.equal(await applyDeskBrowserKindLive("a", "browser", switching), "browser");
    assert.deepEqual(posted, [{ url: "http://desktop-a:18790/browser-kind", body: "browser" }]);
  });

  it("retries a kind sync while the desktop is still starting", async () => {
    let attempts = 0;
    const fetchImpl = async (url, opts = {}) => {
      if (opts.method === "POST") return { ok: true, status: 204 };
      attempts += 1;
      if (attempts < 3) throw new Error("connection refused");
      return { ok: true, status: 200, json: async () => runtime() };
    };
    assert.equal(await syncDeskBrowserKind("a", "browser", { fetchImpl, attempts: 5, delayMs: 1 }), true);
    assert.equal(attempts, 3);
  });
});

describe("desktop runtime wait", () => {
  const runtime = { schema: 1, chromiumRunning: true };

  it("returns the runtime as soon as the desktop answers", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      if (calls < 3) throw new Error("connection refused");
      return { ok: true, status: 200, json: async () => runtime };
    };
    const out = await waitForDeskRuntime("a", { fetchImpl, timeoutMs: 5_000, intervalMs: 1 });
    assert.deepEqual(out, runtime);
    assert.equal(calls, 3);
  });

  it("treats a non-ok status and an unknown schema as not ready yet", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      if (calls === 1) return { ok: false, status: 502 };
      if (calls === 2) return { ok: true, status: 200, json: async () => ({ schema: 2 }) };
      return { ok: true, status: 200, json: async () => runtime };
    };
    const out = await waitForDeskRuntime("a", { fetchImpl, timeoutMs: 5_000, intervalMs: 1 });
    assert.deepEqual(out, runtime);
    assert.equal(calls, 3);
  });

  it("gives up with null when the desktop stays unreachable", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      throw new Error("connection refused");
    };
    assert.equal(await waitForDeskRuntime("a", { fetchImpl, timeoutMs: 30, intervalMs: 1 }), null);
    assert.ok(calls >= 1);
  });

  it("tries once and stops when the timeout is zero", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      throw new Error("down");
    };
    assert.equal(await waitForDeskRuntime("a", { fetchImpl, timeoutMs: 0, intervalMs: 1 }), null);
    assert.equal(calls, 1);
  });

  it("rejects an unsafe desk id", async () => {
    await assert.rejects(() => waitForDeskRuntime("../bad", { fetchImpl: async () => ({ ok: true, status: 200, json: async () => runtime }) }), /id/);
  });
});

describe("browser reset: incomplete wipe", () => {
  it("surfaces the desktop's partial-wipe refusal instead of reporting success", async () => {
    const fetchImpl = async (url) => {
      if (url.endsWith("/browser-profile")) return { ok: true, status: 200, json: async () => ({ schema: 1, browserKind: "chatgpt" }) };
      return { ok: false, status: 503, json: async () => ({ error: "部分站点数据没能清除" }) };
    };
    await assert.rejects(() => resetDeskBrowserLive("a", { mode: "hard" }, fetchImpl), /部分站点数据没能清除/);
  });

  it("reports success only when the desktop answers 204", async () => {
    const fetchImpl = async (url) => {
      if (url.endsWith("/browser-profile")) return { ok: true, status: 200, json: async () => ({ schema: 1, browserKind: "chatgpt" }) };
      return { ok: true, status: 204 };
    };
    assert.equal(await resetDeskBrowserLive("a", { mode: "hard" }, fetchImpl), "hard");
  });
});

describe("live browser probe waits for a slow exit page", () => {
  const live = { ip: "203.0.113.10", ipCountry: "US", timezone: "America/Chicago", webrtcCandidates: [], webrtcError: "" };

  // A fake debugger whose exit page only finishes after `readyAtPoll` readiness
  // checks. Until then the probe script reads no address, like the real page.
  function fakePool({ readyAtPoll = 1, neverLoads = false, pollCostMs = 0 } = {}) {
    const state = { polls: 0, closed: 0, navigated: 0, exitReady: false };
    const cdp = {
      async send(method, params = {}) {
        if (method === "Target.createTarget") return { targetId: "t1" };
        if (method === "Target.attachToTarget") return { sessionId: "s1" };
        if (method === "Page.navigate") {
          state.navigated += 1;
          return {};
        }
        if (method === "Target.closeTarget") {
          state.closed += 1;
          return {};
        }
        if (method === "Runtime.evaluate") {
          const expression = String(params.expression || "");
          if (expression.includes("document.readyState")) {
            state.polls += 1;
            if (pollCostMs) await new Promise((r) => setTimeout(r, pollCostMs));
            state.exitReady = !neverLoads && state.polls >= readyAtPoll;
            return { result: { value: { ready: state.exitReady ? "complete" : "loading", url: "https://free.freeipapi.com/api/v1/json" } } };
          }
          // The exit-page readiness check is the only expression that asks for "ok" : "".
          if (expression.includes('"ok" : ""')) return { result: { value: state.exitReady ? "ok" : "" } };
          return { result: { value: state.exitReady ? live : { ...live, ip: "", ipCountry: "" } } };
        }
        return {};
      },
    };
    return { pool: { get: async () => cdp }, state };
  }

  it("keeps waiting until the exit page has loaded", async () => {
    const { pool, state } = fakePool({ readyAtPoll: 6 });
    const out = await probeDeskBrowser("a", { pool, navigateMs: 1_000, exitWaitMs: 5_000, pollMs: 1 });
    assert.equal(out.ip, "203.0.113.10");
    assert.ok(state.polls >= 6, `polled ${state.polls} times`);
    assert.equal(state.closed, 1, "the temporary page is closed");
  });

  it("waits past the old fixed 40-check budget when the exit is slow", async () => {
    // Each readiness check costs 5 ms; the old loop slept 250 ms between checks
    // and gave up after 40, so it never reached the 45th.
    const { pool, state } = fakePool({ readyAtPoll: 45, pollCostMs: 5 });
    const out = await probeDeskBrowser("a", { pool, navigateMs: 1_000, exitWaitMs: 5_000, pollMs: 5 });
    assert.equal(out.ip, "203.0.113.10");
    assert.ok(state.polls >= 45, `polled ${state.polls} times`);
  });

  it("fails with a clear error when the exit page never arrives", async () => {
    const { pool, state } = fakePool({ neverLoads: true });
    await assert.rejects(() => probeDeskBrowser("a", { pool, navigateMs: 1_000, exitWaitMs: 300, pollMs: 1 }), /出口定位页没有加载完成/);
    assert.equal(state.closed, 1, "the temporary page is closed even on failure");
  });

  it("gives a slow exit a budget of at least half a minute", () => {
    assert.ok(EXIT_PAGE_WAIT_MS >= 30_000, `exit wait ${EXIT_PAGE_WAIT_MS}`);
    assert.ok(EXIT_PAGE_NAVIGATE_MS >= 20_000, `navigate ${EXIT_PAGE_NAVIGATE_MS}`);
  });
});
