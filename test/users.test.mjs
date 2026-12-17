import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUserStore } from "../lib/users.mjs";
import { EMPTY_BROWSER_PROFILE } from "../lib/browser-profile.mjs";
import { createPresence } from "../lib/presence.mjs";
import { hashPassword } from "../lib/auth.mjs";

describe("users + presence", () => {
  let store;
  before(() => {
    const dir = mkdtempSync(join(tmpdir(), "gpc-users-"));
    store = createUserStore({
      file: join(dir, "users.json"),
      adminUser: "admin",
      adminPassword: "admin-secret",
      deskIds: ["a", "b"],
    });
  });

  it("boots an admin and rejects a bad password", () => {
    assert.equal(store.login("admin", "nope"), null);
    const u = store.login("admin", "admin-secret");
    assert.ok(u);
    assert.equal(u.role, "admin");
    assert.ok(store.canOpen(u, "a"));
  });

  it("lets admin create a member bound to one desk", () => {
    const m = store.create({ username: "ada", password: "secret6", desks: ["a"] });
    assert.equal(m.username, "ada");
    assert.deepEqual(m.desks, ["a"]);
    assert.equal(store.canOpen(m, "a"), true);
    assert.equal(store.canOpen(m, "b"), false);
    assert.equal(store.login("ada", "secret6").id, m.id);
    assert.equal(m.projectReady, false);
  });

  it("marks a member project ready after first desk open", () => {
    const m = store.create({ username: "bob", password: "secret6", desks: ["a"] });
    const u = store.update(m.id, {
      projectReady: true,
      projectName: "bob",
      projectDesk: "a",
      projectUrl: "https://chatgpt.com/g/g-p-bbb222-bob/c/x",
    });
    assert.equal(u.projectReady, true);
    assert.equal(u.projectName, "bob");
    assert.equal(u.projectUrls.a, "https://chatgpt.com/g/g-p-bbb222-bob/project");
    assert.equal(store.get(m.id).projectReady, true);
    assert.equal(store.projectUrlOn(m.id, "a"), "https://chatgpt.com/g/g-p-bbb222-bob/project");
    assert.equal(store.readyOn(m.id, "a"), true);
    assert.equal(store.readyOn(m.id, "b"), false);
    assert.equal(store.projectUrlOn(m.id, "b"), "");
  });

  it("creates on a second desk even if the first desk is ready", () => {
    const m = store.create({ username: "cara", password: "secret6", desks: ["a", "b"] });
    store.update(m.id, { projectDesk: "a", projectName: "cara" });
    assert.equal(store.readyOn(m.id, "a"), true);
    assert.equal(store.readyOn(m.id, "b"), false);
    const u = store.update(m.id, { projectDesk: "b" });
    assert.equal(u.projectDesks.b, true);
    assert.equal(store.readyOn(m.id, "b"), true);
    assert.equal(store.projectUrlOn(m.id, "b"), "");
    store.update(m.id, {
      projectDesk: "b",
      projectUrl: "https://chatgpt.com/g/g-p-ccc333-cara/project",
    });
    assert.equal(store.readyOn(m.id, "b"), true);
    assert.equal(store.projectUrlOn(m.id, "b"), "https://chatgpt.com/g/g-p-ccc333-cara/project");
  });

  it("tracks who is on a desk", () => {
    const p = createPresence();
    const ada = { id: "1", username: "ada" };
    const bob = { id: "2", username: "bob" };
    p.beat("a", ada, 1000);
    p.beat("a", bob, 1000);
    assert.deepEqual(
      p.list("a", 1000).map((x) => x.username).sort(),
      ["ada", "bob"],
    );
    assert.deepEqual(
      p.list("a", 1000).map((x) => x.id).sort(),
      ["1", "2"],
    );
    assert.deepEqual(p.desksOf("1", 1000), ["a"]);
    assert.equal(p.list("a", 1000 + 30_000).length, 0);
  });

  it("locks per-desk CDP / multi-user off and rejects turning it on", () => {
    assert.equal(store.deskCdpOn("a"), false);
    assert.equal(store.deskCdpOn("b"), false);
    assert.equal(store.assistOn("a"), false);
    assert.deepEqual(store.settings(), {});
    assert.throws(() => store.setDeskCdp("a", true), /多人分屏暂未开放/);
    assert.equal(store.deskCdpOn("a"), false);
    assert.equal(store.assistOn("a"), false);
    assert.equal(store.setDeskCdp("a", false), false);
    assert.equal(store.deskCdpOn("a"), false);
    assert.throws(() => store.setDeskCdp("zz", true), /账号不存在/);
    assert.throws(() => store.setDeskCdp("a", true), (err) => err.message === "多人分屏暂未开放");
  });

  it("ignores leftover deskCdp=true and a leftover global settings.assist", () => {
    const dir = mkdtempSync(join(tmpdir(), "gpc-assist-"));
    const file = join(dir, "users.json");
    writeFileSync(
      file,
      JSON.stringify({
        users: [],
        settings: { assist: true },
        deskCdp: { a: true, ghost: true },
      }),
    );
    const s = createUserStore({ file, adminUser: "admin", adminPassword: "admin-secret", deskIds: ["a", "b"] });
    assert.equal(s.deskCdpOn("a"), false);
    assert.equal(s.deskCdpOn("b"), false);
    assert.equal(s.assistOn("a"), false);
    assert.equal(s.assistOn("b"), false);
    assert.deepEqual(s.settings(), {});
  });

  it("lets admin reset a password, revoke desks and disable login", () => {
    store.addDesk("c", "测试环境");
    const m = store.create({ username: "dora", password: "secret6", desks: ["c"] });
    store.update(m.id, { desks: ["c"], password: "newpass6" });
    assert.equal(store.login("dora", "secret6"), null);
    const u = store.login("dora", "newpass6");
    assert.deepEqual(u.desks, ["c"]);
    store.update(m.id, { disabled: true });
    assert.equal(store.login("dora", "newpass6"), null);
    store.update(m.id, { disabled: false });
    assert.ok(store.login("dora", "newpass6"));
  });

  it("renames a desk for everyone and clears back to the default", () => {
    assert.equal(store.deskNameOf("a"), "");
    store.renameDesk("a", "老板号");
    assert.equal(store.deskNameOf("a"), "老板号");
    store.renameDesk("a", "  ");
    assert.equal(store.deskNameOf("a"), "");
    assert.throws(() => store.renameDesk("zz", "x"), /账号不存在/);
    assert.throws(() => store.renameDesk("a", "x".repeat(25)), /24/);
  });

  it("boots without an admin and creates one via the setup path", () => {
    const dir = mkdtempSync(join(tmpdir(), "gpc-setup-"));
    const s = createUserStore({ file: join(dir, "users.json"), adminUser: "admin", adminPassword: "", deskIds: ["a"] });
    assert.equal(s.hasAdmin(), false);
    assert.equal(s.login("admin", "anything"), null);
    const admin = s.createAdmin({ username: "boss", password: "secret6" });
    assert.equal(admin.role, "admin");
    assert.deepEqual(admin.desks, ["a"]);
    assert.equal(s.hasAdmin(), true);
    assert.throws(() => s.createAdmin({ username: "b2", password: "secret6" }), /已存在/);
    assert.ok(s.login("boss", "secret6"));
  });

  it("stores a per-desk proxy and validates the scheme", () => {
    assert.equal(store.deskProxyOf("a"), "");
    store.setDeskProxy("a", "socks5://10.0.0.2:1080");
    assert.equal(store.deskProxyOf("a"), "socks5://10.0.0.2:1080");
    store.setDeskProxy("a", "");
    assert.equal(store.deskProxyOf("a"), "");
    assert.throws(() => store.setDeskProxy("a", "ftp://x"), /代理格式/);
    assert.throws(() => store.setDeskProxy("zz", "http://x:1"), /账号不存在/);
  });

  it("stores a stable per-desk browser timezone and locale", () => {
    assert.deepEqual(store.deskBrowserProfileOf("a"), EMPTY_BROWSER_PROFILE);
    const profile = store.setDeskBrowserProfile("a", { timezone: "America/New_York", locale: "en-us" });
    assert.deepEqual(profile, { ...EMPTY_BROWSER_PROFILE, timezone: "America/New_York", locale: "en-US" });
    assert.deepEqual(store.deskBrowserProfileOf("a"), profile);
    assert.throws(() => store.setDeskBrowserProfile("a", { timezone: "Moon/Base" }), /IANA/);
    assert.throws(() => store.setDeskBrowserProfile("a", { locale: "bad_locale" }), /BCP 47/);
    assert.throws(() => store.setDeskBrowserProfile("zz", {}), /账号不存在/);
    store.setDeskBrowserProfile("a", {});
    assert.deepEqual(store.deskBrowserProfileOf("a"), EMPTY_BROWSER_PROFILE);
  });

  it("remembers saved proxies and applies one to every desk", () => {
    store.setDeskProxy("a", "http://127.0.0.1:7890");
    store.setDeskProxy("b", "socks5://10.0.0.2:1080");
    assert.deepEqual(store.proxyPresets(), ["socks5://10.0.0.2:1080", "http://127.0.0.1:7890"]);
    const all = store.setAllDeskProxies("http://127.0.0.1:7890");
    assert.equal(all, "http://127.0.0.1:7890");
    assert.equal(store.deskProxyOf("a"), "http://127.0.0.1:7890");
    assert.equal(store.deskProxyOf("b"), "http://127.0.0.1:7890");
    assert.deepEqual(store.proxyPresets(), ["http://127.0.0.1:7890", "socks5://10.0.0.2:1080"]);
    store.setAllDeskProxies("");
    assert.equal(store.deskProxyOf("a"), "");
    assert.equal(store.deskProxyOf("b"), "");
    assert.ok(store.proxyPresets().includes("socks5://10.0.0.2:1080"));
    assert.throws(() => store.setAllDeskProxies("ftp://x"), /代理格式/);
  });

  it("reloads proxy presets from users.json and hydrates from deskProxies", () => {
    const dir = mkdtempSync(join(tmpdir(), "gpc-proxy-"));
    const file = join(dir, "users.json");
    const a = createUserStore({ file, adminUser: "admin", adminPassword: "admin-secret", deskIds: ["a", "b"] });
    a.setDeskProxy("a", "http://10.0.0.8:7890");
    a.setAllDeskProxies("socks5://10.0.0.9:1080");
    const b = createUserStore({ file, adminUser: "admin", adminPassword: "admin-secret", deskIds: ["a", "b"] });
    assert.equal(b.deskProxyOf("a"), "socks5://10.0.0.9:1080");
    assert.equal(b.deskProxyOf("b"), "socks5://10.0.0.9:1080");
    assert.deepEqual(b.proxyPresets(), ["socks5://10.0.0.9:1080", "http://10.0.0.8:7890"]);
  });

  it("persists an extra desk across reload and grants it to admin", () => {
    const dir = mkdtempSync(join(tmpdir(), "gpc-desk-"));
    const file = join(dir, "users.json");
    const a = createUserStore({ file, adminUser: "admin", adminPassword: "admin-secret", deskIds: ["a", "b"] });
    const saved = a.addDesk("c", "客户号");
    assert.deepEqual(saved, { id: "c", name: "客户号" });
    assert.deepEqual(a.listDeskIds(), ["a", "b", "c"]);
    assert.deepEqual(a.extraDeskIds(), ["c"]);
    assert.equal(a.deskNameOf("c"), "客户号");
    const admin = a.login("admin", "admin-secret");
    assert.ok(a.canOpen(admin, "c"));
    assert.deepEqual(admin.desks, ["a", "b", "c"]);
    const m = a.create({ username: "erin", password: "secret6", desks: ["c"] });
    assert.deepEqual(m.desks, ["c"]);
    assert.equal(a.canOpen(m, "c"), true);
    assert.equal(a.canOpen(m, "a"), false);
    assert.equal(a.deskCdpOn("c"), false);
    assert.throws(() => a.setDeskCdp("c", true), /多人分屏暂未开放/);
    const b = createUserStore({ file, adminUser: "admin", adminPassword: "admin-secret", deskIds: ["a", "b"] });
    assert.deepEqual(b.listDeskIds(), ["a", "b", "c"]);
    assert.deepEqual(b.extraDeskIds(), ["c"]);
    assert.equal(b.deskNameOf("c"), "客户号");
    assert.equal(b.deskCdpOn("c"), false);
    assert.ok(b.canOpen(b.login("admin", "admin-secret"), "c"));
    assert.throws(() => a.addDesk("c", "重复"), /已存在/);
    assert.throws(() => a.addDesk("Bad_ID", "x"), /不合法/);
    a.setAllDeskProxies("http://127.0.0.1:7890");
    assert.equal(a.deskProxyOf("c"), "http://127.0.0.1:7890");
    assert.equal(a.deskProxyOf("a"), "http://127.0.0.1:7890");
    assert.equal(a.isExtraDesk("c"), true);
    assert.equal(a.isExtraDesk("a"), false);
    a.removeDesk("c");
    assert.equal(a.deskCdpOn("c"), false);
    assert.deepEqual(a.listDeskIds(), ["a", "b"]);
    assert.deepEqual(a.extraDeskIds(), []);
    assert.equal(a.deskNameOf("c"), "");
    assert.equal(a.canOpen(a.login("admin", "admin-secret"), "c"), false);
    assert.equal(a.canOpen(a.login("erin", "secret6"), "c"), false);
    assert.throws(() => a.removeDesk("a"), /内置/);
    assert.throws(() => a.removeDesk("missing"), /不存在/);
  });

  it("keeps every browser profile isolated", () => {
    const dir = mkdtempSync(join(tmpdir(), "gpc-sharing-"));
    const file = join(dir, "users.json");
    const a = createUserStore({ file, adminUser: "admin", adminPassword: "admin-secret", deskIds: ["a"] });
    a.addDesk("private", "独立号", "shared");
    assert.equal(a.deskSharingOf("a"), "isolated");
    assert.equal(a.deskSharingOf("private"), "isolated");
    const first = a.create({ username: "first", password: "secret6", desks: ["private"] });
    const second = a.create({ username: "second", password: "secret6", desks: [] });
    assert.throws(() => a.update(second.id, { desks: ["private"] }), /独立模式/);
    a.update(second.id, { desks: [] });
    a.update(first.id, { desks: [] });
  });

  it("treats ChatGPT as the default site of every browser profile", () => {
    const dir = mkdtempSync(join(tmpdir(), "gpc-browser-type-"));
    const file = join(dir, "users.json");
    const a = createUserStore({ file, adminUser: "admin", adminPassword: "admin-secret", deskIds: ["a"] });
    a.addDesk("web", "普通浏览器", "shared", "browser");
    assert.equal(a.deskTypeOf("a"), "chatgpt");
    assert.equal(a.deskTypeOf("web"), "chatgpt");
    const b = createUserStore({ file, adminUser: "admin", adminPassword: "admin-secret", deskIds: ["a"] });
    assert.equal(b.deskTypeOf("web"), "chatgpt");
  });

  it("clears a user from every desk", () => {
    const p = createPresence();
    const ada = { id: "1", username: "ada" };
    p.beat("a", ada, 1000);
    p.beat("b", ada, 1000);
    p.leaveAll("1");
    assert.equal(p.list("a", 1000).length, 0);
    assert.equal(p.list("b", 1000).length, 0);
    p.beat("a", ada, 1000);
    p.clear("a");
    assert.equal(p.list("a", 1000).length, 0);
  });
});

describe("default desk proxy", () => {
  const make = (extra = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "gpc-default-proxy-"));
    const file = join(dir, "users.json");
    return createUserStore({ file, adminUser: "admin", adminPassword: "admin-secret", deskIds: ["a", "b"], ...extra });
  };

  it("applies to a desk without a record and never overrides an explicit one", () => {
    const s = make({ defaultProxy: "socks5://mihomo:7890" });
    assert.equal(s.defaultDeskProxy(), "socks5://mihomo:7890");
    assert.equal(s.deskProxyOf("a"), "socks5://mihomo:7890");
    assert.equal(s.deskProxyOf("b"), "socks5://mihomo:7890");

    s.setDeskProxy("b", "http://10.0.0.2:8080");
    assert.equal(s.deskProxyOf("b"), "http://10.0.0.2:8080");
    assert.equal(s.deskProxyOf("a"), "socks5://mihomo:7890");

    // An explicit empty record means "this desk goes direct", even with a default set.
    s.setDeskProxy("b", "");
    assert.equal(s.deskProxyOf("b"), "");
    assert.equal(s.deskProxyOf("a"), "socks5://mihomo:7890");
  });

  it("survives a reload from disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "gpc-default-proxy-"));
    const file = join(dir, "users.json");
    const first = createUserStore({ file, adminUser: "admin", adminPassword: "admin-secret", deskIds: ["a", "b"], defaultProxy: "socks5://mihomo:7890" });
    first.setDeskProxy("b", "");
    const again = createUserStore({ file, adminUser: "admin", adminPassword: "", deskIds: ["a", "b"], defaultProxy: "socks5://mihomo:7890" });
    assert.equal(again.deskProxyOf("b"), "");
    assert.equal(again.deskProxyOf("a"), "socks5://mihomo:7890");
  });

  it("ignores a default that is not a valid proxy address", () => {
    for (const bad of ["", "   ", "ftp://x", "mihomo:7890", "socks5://" + "x".repeat(300)]) {
      const s = make({ defaultProxy: bad });
      assert.equal(s.defaultDeskProxy(), "");
      assert.equal(s.deskProxyOf("a"), "");
    }
  });

  it("stays empty when no default is configured", () => {
    const s = make();
    assert.equal(s.defaultDeskProxy(), "");
    assert.equal(s.deskProxyOf("a"), "");
    s.setDeskProxy("a", "");
    assert.equal(s.deskProxyOf("a"), "");
  });
});

describe("built-in administrator and admin roles", () => {
  const make = (extra = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "gpc-admin-role-"));
    return createUserStore({ file: join(dir, "users.json"), adminUser: "admin", adminPassword: "admin-secret", deskIds: ["a", "b"], ...extra });
  };

  it("keeps the seeded administrator permanent", () => {
    const s = make();
    const admin = s.login("admin", "admin-secret");
    assert.equal(admin.builtIn, true);
    assert.throws(() => s.remove(admin.id), /内置管理员不能删除/);
    assert.throws(() => s.update(admin.id, { role: "member" }), /内置管理员不能取消管理员/);
    assert.equal(s.update(admin.id, { disabled: true }).disabled, false, "the built-in administrator cannot be disabled");
    assert.ok(s.login("admin", "admin-secret"));
    assert.equal(s.hasAdmin(), true);
  });

  it("promotes a member to administrator and demotes them again", () => {
    const s = make();
    const m = s.create({ username: "ada", password: "secret6", desks: ["a"] });
    assert.equal(m.role, "member");
    assert.equal(m.builtIn, false);
    const up = s.update(m.id, { role: "admin" });
    assert.equal(up.role, "admin");
    assert.deepEqual(up.desks, ["a", "b"], "an administrator can open every desk");
    assert.equal(up.builtIn, false);
    const down = s.update(m.id, { role: "member" });
    assert.equal(down.role, "member");
    assert.throws(() => s.update(m.id, { role: "owner" }), /角色无效/);
  });

  it("creates an administrator directly and opens a new desk to them", () => {
    const s = make();
    const co = s.create({ username: "co", password: "secret6", role: "admin" });
    assert.equal(co.role, "admin");
    assert.equal(co.builtIn, false);
    s.addDesk("c", "Extra");
    assert.equal(s.canOpen(s.get(co.id), "c"), true);
    s.remove(co.id);
    assert.equal(s.list().some((u) => u.id === co.id), false);
    assert.equal(s.hasAdmin(), true);
  });

  it("marks the first administrator of a wizard-created deployment as built-in", () => {
    const dir = mkdtempSync(join(tmpdir(), "gpc-admin-role-"));
    const s = createUserStore({ file: join(dir, "users.json"), adminUser: "admin", adminPassword: "", deskIds: ["a"] });
    const first = s.createAdmin({ username: "boss", password: "secret6" });
    assert.equal(first.builtIn, true);
    const second = s.create({ username: "co", password: "secret6", role: "admin" });
    assert.equal(second.builtIn, false);
  });

  it("recognises an administrator saved before the flag existed", () => {
    const dir = mkdtempSync(join(tmpdir(), "gpc-admin-role-"));
    const file = join(dir, "users.json");
    writeFileSync(
      file,
      JSON.stringify({
        users: [
          { id: "u1", username: "admin", role: "admin", passwordHash: hashPassword("secret6"), desks: ["a"], disabled: false },
          { id: "u2", username: "co", role: "admin", passwordHash: hashPassword("secret6"), desks: ["a"], disabled: false },
        ],
      }),
    );
    const s = createUserStore({ file, adminUser: "admin", adminPassword: "", deskIds: ["a"] });
    assert.equal(s.get("u1").builtIn, true);
    assert.equal(s.get("u2").builtIn, false);
    assert.throws(() => s.remove("u1"), /内置管理员不能删除/);
    s.remove("u2");
    assert.equal(s.hasAdmin(), true);
    // The flag is persisted, so a later reload sees the same built-in account.
    const again = createUserStore({ file, adminUser: "admin", adminPassword: "", deskIds: ["a"] });
    assert.equal(again.get("u1").builtIn, true);
  });
});
