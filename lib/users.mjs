import { writeFileSync, readFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { hashPassword, passwordMatches, needsRehash } from "./auth.mjs";
import { canonicalizeProjectUrl } from "./project-jail.mjs";
import { EMPTY_BROWSER_PROFILE, normalizeBrowserProfile } from "./browser-profile.mjs";

function projectDesksOf(u) {
  return u?.projectDesks && typeof u.projectDesks === "object" ? { ...u.projectDesks } : {};
}

function projectUrlsOf(u) {
  if (!u?.projectUrls || typeof u.projectUrls !== "object") return {};
  const out = {};
  for (const [id, url] of Object.entries(u.projectUrls)) {
    const home = canonicalizeProjectUrl(url);
    if (home) out[id] = home;
  }
  return out;
}

function publicSettings() {
  return {};
}

function deskCdpMap(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [id, on] of Object.entries(raw)) {
    if (on) out[id] = true;
  }
  return out;
}

export function publicUser(u) {
  const projectDesks = projectDesksOf(u);
  const projectUrls = projectUrlsOf(u);
  return {
    id: u.id,
    username: u.username,
    role: u.role,
    builtIn: !!u.builtIn,
    desks: [...(u.desks || [])],
    disabled: !!u.disabled,
    projectReady: !!u.projectReady || Object.values(projectDesks).some(Boolean),
    projectDesks,
    projectUrls,
    projectName: u.projectName || u.username || "",
  };
}

export function createUserStore({ file, adminUser, adminPassword, deskIds: seedDeskIds, defaultProxy = "" }) {
  if (!file) throw new Error("users file required");
  mkdirSync(dirname(file), { recursive: true });
  let data = { users: [] };
  if (existsSync(file)) {
    try {
      data = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      data = { users: [] };
    }
  }
  if (!Array.isArray(data.users)) data.users = [];
  data.settings = publicSettings();
  data.deskCdp = deskCdpMap(data.deskCdp);
  if (!data.deskNames || typeof data.deskNames !== "object") data.deskNames = {};
  if (!data.deskTypes || typeof data.deskTypes !== "object") data.deskTypes = {};
  if (!data.deskSharing || typeof data.deskSharing !== "object") data.deskSharing = {};
  if (!data.deskProxies || typeof data.deskProxies !== "object") data.deskProxies = {};
  if (!data.deskBrowserProfiles || typeof data.deskBrowserProfiles !== "object") data.deskBrowserProfiles = {};
  if (!Array.isArray(data.extraDeskIds)) data.extraDeskIds = [];
  if (!Array.isArray(data.proxyPresets)) data.proxyPresets = [];

  const seedSet = new Set(seedDeskIds || []);
  const deskIds = [];
  const seen = new Set();
  for (const id of [...(seedDeskIds || []), ...data.extraDeskIds]) {
    if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]{0,30}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    deskIds.push(id);
  }
  data.extraDeskIds = data.extraDeskIds.filter((id) => typeof id === "string" && seen.has(id) && !seedSet.has(id));
  for (const [id, mode] of Object.entries(data.deskSharing)) {
    if (!seen.has(id) || (mode !== "shared" && mode !== "isolated")) delete data.deskSharing[id];
  }
  for (const [id, type] of Object.entries(data.deskTypes)) {
    if (!seen.has(id) || (type !== "chatgpt" && type !== "browser")) delete data.deskTypes[id];
  }

  const PROXY_RE = /^(https?|socks5?):\/\/\S+$/i;
  const PRESET_CAP = 8;
  // Fallback for a desk that has no proxy record of its own. A record, even an
  // empty one, always wins: saving an empty proxy means "this desk goes direct".
  const defaultProxyValue = (() => {
    const u = String(defaultProxy || "").trim();
    return u && u.length <= 200 && PROXY_RE.test(u) ? u : "";
  })();

  const normalizeProxy = (url) => {
    const u = String(url || "").trim();
    if (u.length > 200) throw new Error("代理地址太长");
    if (u && !PROXY_RE.test(u)) throw new Error("代理格式应为 http:// https:// 或 socks5://");
    return u;
  };

  const rememberProxy = (u) => {
    if (!u) return;
    data.proxyPresets = [u, ...data.proxyPresets.filter((x) => x !== u)].slice(0, PRESET_CAP);
  };

  data.proxyPresets = data.proxyPresets.filter((u) => typeof u === "string" && PROXY_RE.test(u.trim()));
  if (defaultProxyValue && !data.proxyPresets.includes(defaultProxyValue)) data.proxyPresets.push(defaultProxyValue);
  for (const u of Object.values(data.deskProxies)) {
    if (typeof u === "string" && PROXY_RE.test(u) && !data.proxyPresets.includes(u)) data.proxyPresets.push(u);
  }
  data.proxyPresets = data.proxyPresets.slice(0, PRESET_CAP);
  for (const [id, raw] of Object.entries(data.deskBrowserProfiles)) {
    try {
      const profile = normalizeBrowserProfile(raw);
      if (profile.timezone || profile.locale || profile.latitude != null) data.deskBrowserProfiles[id] = profile;
      else delete data.deskBrowserProfiles[id];
    } catch {
      delete data.deskBrowserProfiles[id];
    }
  }

  const persist = () => {
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2));
    renameSync(tmp, file);
  };

  // Migrate the retired UI model out of users.json. The desk itself remains
  // intact. Its container and Profile are the isolation boundary now.
  if (Object.keys(data.deskTypes).length || Object.keys(data.deskSharing).length) {
    data.deskTypes = {};
    data.deskSharing = {};
    persist();
  }

  // 预设了 AUTH_PASSWORD（自动化部署）才在启动时建管理员；否则留给首次访问的网页向导。
  if (adminPassword && !data.users.some((u) => u.role === "admin")) {
    data.users.push({
      id: randomUUID(),
      username: adminUser || "admin",
      role: "admin",
      builtIn: true,
      passwordHash: hashPassword(adminPassword),
      desks: [...deskIds],
      disabled: false,
      projectReady: false,
      projectDesks: {},
      projectUrls: {},
      projectName: "",
    });
    persist();
  }

  const findByUsername = (name) => data.users.find((u) => u.username === name);
  const findById = (id) => data.users.find((u) => u.id === id);

  // The built-in administrator is permanent: it can never be removed or
  // demoted. A record written before this existed is recognised by the
  // configured admin name, or else as the first administrator on file.
  let flagged = false;
  if (!data.users.some((u) => u.builtIn === true)) {
    const named = data.users.find((u) => u.role === "admin" && u.username === String(adminUser || "admin").trim());
    const first = named || data.users.find((u) => u.role === "admin");
    if (first) {
      first.builtIn = true;
      flagged = true;
    }
  }
  if (flagged) persist();

  return {
    hasAdmin() {
      return data.users.some((u) => u.role === "admin");
    },
    createAdmin({ username, password }) {
      if (data.users.some((u) => u.role === "admin")) throw new Error("管理员已存在");
      return this.create({ username, password, role: "admin", desks: [...deskIds] });
    },
    login(username, password) {
      const u = findByUsername(String(username || "").trim());
      if (!u || u.disabled) return null;
      if (!passwordMatches(String(password || ""), u.passwordHash)) return null;
      if (needsRehash(u.passwordHash)) {
        u.passwordHash = hashPassword(String(password));
        persist();
      }
      return publicUser(u);
    },
    get(id) {
      const u = findById(id);
      return u ? publicUser(u) : null;
    },
    list() {
      return data.users.map(publicUser);
    },
    create({ username, password, desks, role }) {
      const name = String(username || "").trim();
      if (!name || name.length > 32) throw new Error("用户名 1–32 个字符");
      if (findByUsername(name)) throw new Error("用户名已存在");
      if (String(password || "").length < 6) throw new Error("密码至少 6 位");
      const r = role === "admin" ? "admin" : "member";
      const allowed = (desks || []).filter((d) => deskIds.includes(d));
      const u = {
        id: randomUUID(),
        username: name,
        role: r,
        // The first administrator of a deployment is the built-in one.
        builtIn: r === "admin" && !data.users.some((o) => o.builtIn === true),
        passwordHash: hashPassword(password),
        desks: r === "admin" ? [...deskIds] : allowed,
        disabled: false,
        projectReady: false,
        projectDesks: {},
        projectUrls: {},
        projectName: "",
      };
      data.users.push(u);
      persist();
      return publicUser(u);
    },
    update(id, patch) {
      const u = findById(id);
      if (!u) throw new Error("用户不存在");
      if (patch.desks) {
        const nextDesks = patch.desks.filter((d) => deskIds.includes(d));
        if (u.role !== "admin") {
          for (const deskId of nextDesks) {
            if (this.deskSharingOf(deskId) !== "isolated") continue;
            const occupied = data.users.some((other) => other.id !== u.id && other.role !== "admin" && (other.desks || []).includes(deskId));
            if (occupied) throw new Error("这个浏览器设置为独立模式，只能分配给一位成员");
          }
        }
        u.desks = u.role === "admin" ? [...deskIds] : nextDesks;
      }
      if (patch.role !== undefined) {
        const next = patch.role === "admin" ? "admin" : patch.role === "member" ? "member" : "";
        if (!next) throw new Error("角色无效");
        if (next !== u.role) {
          if (u.builtIn) throw new Error("内置管理员不能取消管理员");
          if (next === "member" && !data.users.some((o) => o.id !== u.id && o.role === "admin")) {
            throw new Error("至少保留一位管理员");
          }
          u.role = next;
          if (next === "admin") u.desks = [...deskIds];
        }
      }
      if (patch.password) {
        if (String(patch.password).length < 6) throw new Error("密码至少 6 位");
        u.passwordHash = hashPassword(patch.password);
      }
      if (typeof patch.disabled === "boolean" && u.role !== "admin") u.disabled = patch.disabled;
      if (typeof patch.projectReady === "boolean") u.projectReady = patch.projectReady;
      if (patch.projectName != null) u.projectName = String(patch.projectName).trim();
      if (patch.projectDesk) {
        const deskId = String(patch.projectDesk);
        u.projectDesks = { ...projectDesksOf(u), [deskId]: true };
        u.projectReady = true;
        const home = canonicalizeProjectUrl(patch.projectUrl);
        if (home) u.projectUrls = { ...projectUrlsOf(u), [deskId]: home };
      }
      persist();
      return publicUser(u);
    },
    readyOn(id, deskId) {
      const u = findById(id);
      if (!u) return false;
      return !!projectDesksOf(u)[deskId];
    },
    projectUrlOn(id, deskId) {
      const u = findById(id);
      if (!u) return "";
      return projectUrlsOf(u)[deskId] || "";
    },
    remove(id) {
      const u = findById(id);
      if (!u) throw new Error("用户不存在");
      if (u.builtIn) throw new Error("内置管理员不能删除");
      if (u.role === "admin" && !data.users.some((o) => o.id !== u.id && o.role === "admin")) {
        throw new Error("至少保留一位管理员");
      }
      data.users = data.users.filter((x) => x.id !== id);
      persist();
    },
    listDeskIds() {
      return [...deskIds];
    },
    extraDeskIds() {
      return [...data.extraDeskIds];
    },
    isExtraDesk(id) {
      return data.extraDeskIds.includes(id);
    },
    addDesk(id, name, _sharing = "isolated", _browserType = "chatgpt") {
      if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(id)) throw new Error("账号 id 不合法");
      if (deskIds.includes(id)) throw new Error("账号已存在");
      const n = String(name || "").trim();
      if (n.length > 24) throw new Error("名字最多 24 个字符");
      deskIds.push(id);
      if (!seedSet.has(id) && !data.extraDeskIds.includes(id)) data.extraDeskIds.push(id);
      if (n) data.deskNames[id] = n;
      for (const u of data.users) {
        if (u.role === "admin") u.desks = [...deskIds];
      }
      persist();
      return { id, name: n };
    },
    removeDesk(id) {
      if (!deskIds.includes(id)) throw new Error("账号不存在");
      if (seedSet.has(id) || !data.extraDeskIds.includes(id)) throw new Error("内置账号不能删除");
      deskIds.splice(deskIds.indexOf(id), 1);
      data.extraDeskIds = data.extraDeskIds.filter((x) => x !== id);
      delete data.deskNames[id];
      delete data.deskTypes[id];
      delete data.deskSharing[id];
      delete data.deskProxies[id];
      delete data.deskBrowserProfiles[id];
      delete data.deskCdp[id];
      for (const u of data.users) {
        u.desks = u.role === "admin" ? [...deskIds] : (u.desks || []).filter((d) => d !== id);
        if (u.projectDesks && typeof u.projectDesks === "object") delete u.projectDesks[id];
        if (u.projectUrls && typeof u.projectUrls === "object") delete u.projectUrls[id];
      }
      persist();
    },
    deskNameOf(id) {
      return data.deskNames[id] || "";
    },
    deskTypeOf(id) {
      // Kept as a compatibility method for old callers. A desk is one browser
      // profile now, so its website is never part of the stored desk type.
      return "chatgpt";
    },
    setDeskType(id, browserType) {
      if (!deskIds.includes(id)) throw new Error("账号不存在");
      // Legacy no-op. ChatGPT is just the default start page.
      delete data.deskTypes[id];
      persist();
      return "chatgpt";
    },
    deskSharingOf(id) {
      // Every desk owns one isolated /config/<deskId> profile. The old
      // shared/isolated switch is intentionally no longer part of the model.
      return "isolated";
    },
    setDeskSharing(id, sharing) {
      if (!deskIds.includes(id)) throw new Error("账号不存在");
      // Compatibility no-op. Keep the persisted legacy field out of the
      // product model and always report the single-member profile mode.
      delete data.deskSharing[id];
      persist();
      return "isolated";
    },
    renameDesk(id, name) {
      if (!deskIds.includes(id)) throw new Error("账号不存在");
      const n = String(name || "").trim();
      if (n.length > 24) throw new Error("名字最多 24 个字符");
      if (n) data.deskNames[id] = n;
      else delete data.deskNames[id];
      persist();
      return n;
    },
    deskProxyOf(id) {
      return Object.hasOwn(data.deskProxies, id) ? String(data.deskProxies[id] || "") : defaultProxyValue;
    },
    defaultDeskProxy() {
      return defaultProxyValue;
    },
    proxyPresets() {
      return [...data.proxyPresets];
    },
    setDeskProxy(id, url) {
      if (!deskIds.includes(id)) throw new Error("账号不存在");
      const u = normalizeProxy(url);
      // Keep an explicit record even when empty, so the default does not come back.
      data.deskProxies[id] = u;
      if (u) rememberProxy(u);
      persist();
      return u;
    },
    setAllDeskProxies(url) {
      const u = normalizeProxy(url);
      for (const id of deskIds) data.deskProxies[id] = u;
      if (u) rememberProxy(u);
      persist();
      return u;
    },
    deskBrowserProfileOf(id) {
      return { ...EMPTY_BROWSER_PROFILE, ...(data.deskBrowserProfiles[id] || {}) };
    },
    setDeskBrowserProfile(id, profile) {
      if (!deskIds.includes(id)) throw new Error("账号不存在");
      const normalized = normalizeBrowserProfile(profile);
      if (normalized.timezone || normalized.locale || normalized.latitude != null) data.deskBrowserProfiles[id] = normalized;
      else delete data.deskBrowserProfiles[id];
      persist();
      return { ...normalized };
    },
    canOpen(user, deskId) {
      if (!user) return false;
      if (user.role === "admin") return deskIds.includes(deskId);
      return (user.desks || []).includes(deskId);
    },
    settings() {
      return publicSettings();
    },
    setSettings() {
      data.settings = publicSettings();
      persist();
      return publicSettings();
    },
    deskCdpOn(_id) {
      // Production lock: 多人分屏 is closed. Stored deskCdp flags are ignored.
      return false;
    },
    setDeskCdp(id, on) {
      if (!deskIds.includes(id)) throw new Error("账号不存在");
      if (on) throw new Error("多人分屏暂未开放");
      return false;
    },
    /** Folded into per-desk CDP. Page assist only runs when that desk's debug port is on. */
    assistOn(id) {
      return this.deskCdpOn(id);
    },
  };
}
