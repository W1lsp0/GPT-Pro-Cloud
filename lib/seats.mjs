/**
 * Independent page seats share one account-wide cap and Chromium profile.
 * Workspace windows may belong to different members without page assist.
 * CDP / 多人分屏 on → every occupant (including the first) gets a
 * chatgpt.com tab streamed via CDP — they never receive other targets
 * or the shared Kasm desktop. VNC is only the exclusive single-user
 * path when CDP is off.
 */
import { randomUUID } from "node:crypto";

export const DEFAULT_TAB_SEAT_CAP = 3;
/** Workspace id of the whole-desktop view. It never shares a seat with a page window. */
export const DESKTOP_SEAT_ID = "gpc-desktop";

/** A page window stays alive while its owner is looking at the whole desktop. */
export function heldByDesktopView(seat, deskSeats) {
  return seat?.mode === "tab" && (deskSeats || []).some((o) => o.userId === seat.userId && o.mode === "vnc");
}
export const TAB_SEAT_IDLE_MS = 45_000;

export function parseTabSeatCap(raw, fallback = DEFAULT_TAB_SEAT_CAP) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 8) return fallback;
  return n;
}

export function seatCapError(cap) {
  const e = new Error(`这个账号的 ${cap} 个页面名额已用完，请先关闭一个工作台窗口`);
  e.code = "SEAT_CAP";
  e.status = 409;
  return e;
}

export function multiUserOffError() {
  const e = new Error("该账号正在使用中");
  e.code = "CDP_OFF";
  e.status = 409;
  return e;
}

/**
 * Decide how a member should enter a desk.
 * - Same member already seated on a tab (or VNC while CDP is off) → attach.
 * - Leftover VNC seat while CDP is on → do not attach; upgrade to a tab.
 * - CDP / 多人分屏 on → every occupant including the first gets a tab.
 *   Concurrent first-opens must not fall through to VNC.
 * - CDP off → first occupant gets exclusive VNC; anyone else is rejected
 *   (do not share one VNC mouse).
 *
 * hasSession is true / false / null (probe failed). A failed cookie probe
 * must not force VNC on a CDP-on desk — phoenix/#10 swallowed
 * "无法连接页面" as hasSession=false and both users got mode:"vnc".
 */
export function decideOpenMode({ occupants = [], userId, tabCount = 0, cap = DEFAULT_TAB_SEAT_CAP, existing, cdp = false, hasSession = null } = {}) {
  if (existing && !(cdp && existing.mode === "vnc")) {
    return { mode: existing.mode, attach: true, seat: existing };
  }
  const others = occupants.filter((o) => o.userId && o.userId !== userId);
  if (cdp) {
    if (tabCount >= cap) throw seatCapError(cap);
    return { mode: "tab", attach: false, hasSession };
  }
  if (others.length === 0) return { mode: "vnc", attach: false };
  throw multiUserOffError();
}

/** Client-safe seat. Never includes targetId or debugger URLs. */
export function publicSeat(seat) {
  if (!seat) return null;
  return {
    id: seat.id,
    deskId: seat.deskId,
    mode: seat.mode,
    userId: seat.userId,
    username: seat.username,
    workspaceId: seat.workspaceId === DESKTOP_SEAT_ID ? null : seat.workspaceId || null,
  };
}

/** Isolation: a seat may only observe its own CDP target. */
export function targetsVisibleToSeat(seat, targets) {
  if (!seat?.targetId) return [];
  return (targets || [])
    .filter((t) => t && t.id === seat.targetId)
    .map((t) => ({ id: t.id, type: t.type || "page" }));
}

export function createSeatRegistry({ cap = DEFAULT_TAB_SEAT_CAP, idleMs = TAB_SEAT_IDLE_MS } = {}) {
  /** deskId → Map<seatId, seat> */
  const rooms = new Map();

  const list = (deskId) => [...(rooms.get(deskId)?.values() || [])];

  const forget = (seat) => {
    const room = rooms.get(seat.deskId);
    if (!room) return;
    room.delete(seat.id);
    if (room.size === 0) rooms.delete(seat.deskId);
  };

  return {
    cap,
    idleMs,
    decide(deskId, user, { cdp = false, workspace = false, workspaceId = "", hasSession = null, extraOccupants = [] } = {}) {
      const seats = list(deskId);
      const existing = workspaceId
        ? seats.find((s) => s.userId === user.id && s.workspaceId === workspaceId)
        : seats.find((s) => s.userId === user.id);
      const tabCount = seats.filter((s) => s.mode === "tab").length;
      const seen = new Set();
      const occupants = [];
      for (const o of [...seats, ...extraOccupants]) {
        const uid = o.userId || o.id;
        if (!uid || seen.has(uid)) continue;
        seen.add(uid);
        occupants.push({ userId: uid });
      }
      // A full-desktop viewer can see every window, so keep VNC exclusive.
      if (workspace && seats.some((s) => s.mode === "vnc" && s.userId !== user.id)) {
        throw multiUserOffError();
      }
      return decideOpenMode({
        occupants,
        userId: user.id,
        tabCount,
        cap,
        existing,
        cdp: cdp || workspace,
        hasSession,
      });
    },
    claim(deskId, user, { mode, targetId, projectUrl, workspaceId = "", now = Date.now() } = {}) {
      if (!deskId || !user?.id) throw new Error("seat claim missing desk or user");
      const existing = workspaceId
        ? list(deskId).find((s) => s.userId === user.id && s.workspaceId === workspaceId)
        : list(deskId).find((s) => s.userId === user.id);
      if (existing) {
        existing.lastBeat = now;
        if (mode) existing.mode = mode;
        if (targetId) existing.targetId = targetId;
        if (projectUrl) existing.projectUrl = projectUrl;
        return existing;
      }
      if (mode === "tab") {
        const tabCount = list(deskId).filter((s) => s.mode === "tab").length;
        if (tabCount >= cap) throw seatCapError(cap);
      }
      const seat = {
        id: randomUUID(),
        deskId,
        userId: user.id,
        username: user.username,
        mode: mode || "vnc",
        targetId: targetId || null,
        projectUrl: projectUrl || null,
        workspaceId: workspaceId || null,
        createdAt: now,
        lastBeat: now,
      };
      if (!rooms.has(deskId)) rooms.set(deskId, new Map());
      rooms.get(deskId).set(seat.id, seat);
      return seat;
    },
    get(seatId) {
      if (!seatId) return undefined;
      for (const room of rooms.values()) {
        if (room.has(seatId)) return room.get(seatId);
      }
      return undefined;
    },
    ofUser(deskId, userId) {
      return list(deskId).find((s) => s.userId === userId);
    },
    ofWorkspace(deskId, userId, workspaceId) {
      if (!workspaceId) return undefined;
      return list(deskId).find((s) => s.userId === userId && s.workspaceId === workspaceId);
    },
    beat(seatId, now = Date.now()) {
      const seat = this.get(seatId);
      if (seat) seat.lastBeat = now;
      return seat;
    },
    release(seatId) {
      const seat = this.get(seatId);
      if (!seat) return undefined;
      forget(seat);
      return seat;
    },
    releaseByUser(userId) {
      const dropped = [];
      if (!userId) return dropped;
      for (const room of rooms.values()) {
        for (const seat of [...room.values()]) {
          if (seat.userId === userId) {
            forget(seat);
            dropped.push(seat);
          }
        }
      }
      return dropped;
    },
    releaseDesk(deskId) {
      const dropped = list(deskId);
      rooms.delete(deskId);
      return dropped;
    },
    idleSeats(now = Date.now()) {
      const stale = [];
      for (const room of rooms.values()) {
        for (const seat of room.values()) {
          if (now - seat.lastBeat > idleMs) stale.push(seat);
        }
      }
      return stale;
    },
    idleTabs(now = Date.now()) {
      return this.idleSeats(now).filter((seat) => seat.mode === "tab");
    },
    list,
    tabCount(deskId) {
      return list(deskId).filter((s) => s.mode === "tab").length;
    },
  };
}
