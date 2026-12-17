/**
 * Remote ChatGPT file inputs must not open the desk's Linux picker.
 * Exclusive VNC uses CDP as a private pipe: intercept
 * Page.fileChooserOpened, let the user's OS pick, then apply via
 * DOM.setFileInputFiles (paths staged in the desk container).
 * This is not 多人分屏 / tab seats.
 */

export const FILE_UPLOAD_MAX = 12 * 1024 * 1024;
export const FILE_UPLOAD_MAX_COUNT = 8;
// Chromium reads DOM.setFileInputFiles paths after the CDP command returns.
// Keep staged files around long enough for ChatGPT's asynchronous upload.
export const FILE_STAGE_HOLD_MS = 60_000;
export const FILE_TOO_BIG = "文件太大，请选择 12MB 以内的文件";
export const FILE_EMPTY = "空文件";
export const FILE_UPLOAD_FAIL = "无法上传文件";
export const FILE_NEED_CHAT = "请先在对话里点回形针再选文件";

export function safeUploadName(name) {
  const base = String(name || "file")
    .split(/[/\\]/)
    .pop()
    .replace(/^\.+/, "");
  const cleaned = base.replace(/[^\w.\u4e00-\u9fff-]+/g, "_").slice(0, 120);
  return cleaned || "file";
}

export function classifyDeskFiles(files) {
  const list = Array.isArray(files) ? files : [];
  if (!list.length) return { ok: false, error: FILE_EMPTY, status: 400 };
  if (list.length > FILE_UPLOAD_MAX_COUNT) {
    return { ok: false, error: FILE_TOO_BIG, status: 413 };
  }
  let total = 0;
  const out = [];
  for (const f of list) {
    const bytes = Buffer.isBuffer(f?.bytes)
      ? f.bytes
      : typeof f?.data === "string"
        ? Buffer.from(f.data, "base64")
        : Buffer.from(f?.bytes || []);
    if (!bytes.length) return { ok: false, error: FILE_EMPTY, status: 400 };
    total += bytes.length;
    if (total > FILE_UPLOAD_MAX || bytes.length > FILE_UPLOAD_MAX) {
      return { ok: false, error: FILE_TOO_BIG, status: 413 };
    }
    out.push({
      name: safeUploadName(f.name),
      mime: String(f.mime || "application/octet-stream").split(";")[0].trim() || "application/octet-stream",
      bytes,
    });
  }
  return { ok: true, files: out };
}

export function fileChooserClientMessage(msg) {
  if (!msg || typeof msg !== "object") return null;
  if (msg.type === "file-chooser") {
    return {
      type: "file-chooser",
      mode: msg.mode === "selectMultiple" ? "selectMultiple" : "selectSingle",
    };
  }
  if (msg.type === "file-chooser-done") {
    return { type: "file-chooser-done", ok: !!msg.ok, error: String(msg.error || "") };
  }
  return null;
}

export async function armFileChooser({ send, on, sessionId, onOpened } = {}) {
  if (typeof send !== "function") return { armed: false, dispose() {} };
  await send("Page.enable", {}, sessionId);
  await send("Page.setInterceptFileChooserDialog", { enabled: true }, sessionId);
  const off =
    typeof on === "function"
      ? on((msg) => {
          if (msg?.method !== "Page.fileChooserOpened") return;
          if (sessionId && msg.sessionId && msg.sessionId !== sessionId) return;
          const params = msg.params || {};
          onOpened?.({
            backendNodeId: params.backendNodeId,
            mode: params.mode === "selectMultiple" ? "selectMultiple" : "selectSingle",
          });
        })
      : () => {};
  return {
    armed: true,
    dispose() {
      try {
        off?.();
      } catch {
        /* ignore */
      }
      send("Page.setInterceptFileChooserDialog", { enabled: false }, sessionId).catch(() => {});
    },
  };
}

export async function applyFilesToChooser(send, { backendNodeId, nodeId, objectId, paths } = {}) {
  const files = (paths || []).filter(Boolean);
  const params = { files };
  if (backendNodeId) params.backendNodeId = backendNodeId;
  if (nodeId) params.nodeId = nodeId;
  if (objectId) params.objectId = objectId;
  await send("DOM.setFileInputFiles", params);
}

export async function cancelFileChooser(send, { backendNodeId, nodeId } = {}) {
  if (!backendNodeId && !nodeId) return;
  const params = { files: [] };
  if (backendNodeId) params.backendNodeId = backendNodeId;
  if (nodeId) params.nodeId = nodeId;
  await send("DOM.setFileInputFiles", params);
}

function acceptTokens(raw) {
  return String(raw || "")
    .split(",")
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);
}

function fileExtension(name) {
  const base = String(name || "").toLowerCase().split(/[\\/]/).pop() || "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot) : "";
}

export function acceptMatchesFiles(accept, files) {
  const tokens = acceptTokens(accept);
  if (!tokens.length) return true;
  const list = Array.isArray(files) ? files : [];
  if (!list.length) return false;
  return list.every((file) => {
    const mime = String(file?.mime || file?.type || "").toLowerCase().split(";", 1)[0];
    const ext = fileExtension(file?.name);
    return tokens.some((token) => {
      if (token.startsWith(".")) return ext === token;
      if (token.endsWith("/*")) return mime.startsWith(token.slice(0, -1));
      return mime === token;
    });
  });
}

export function chooseFileInputNode(inputs, files) {
  const list = Array.isArray(inputs) ? inputs : [];
  const matching = list.filter((input) => acceptMatchesFiles(input.accept, files));
  const generic = list.filter((input) => !String(input.accept || "").trim());
  const candidates = matching.length ? matching : generic.length ? generic : list;
  const visible = candidates.filter((input) => input.visible === true);
  const notKnownHidden = candidates.filter((input) => input.visible !== false);
  return (visible.at(-1) || notKnownHidden.at(-1) || candidates.at(-1))?.nodeId || 0;
}

async function fileInputComposerVisible(send, nodeId) {
  let objectId = "";
  try {
    const resolved = await send("DOM.resolveNode", { nodeId });
    objectId = resolved?.object?.objectId || "";
    if (!objectId) return null;
    const checked = await send("Runtime.callFunctionOn", {
      objectId,
      returnByValue: true,
      functionDeclaration: `function () {
        const host = this.closest("form") || this.parentElement;
        if (!host) return false;
        for (let node = this.parentElement; node; node = node.parentElement) {
          const style = getComputedStyle(node);
          if (node.hidden || node.inert || style.display === "none" || style.visibility === "hidden") return false;
          if (node === host) break;
        }
        const rect = host.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 &&
          rect.top < innerHeight && rect.left < innerWidth;
      }`,
    });
    return checked?.result?.value === true;
  } catch {
    return null;
  } finally {
    if (objectId) await send("Runtime.releaseObject", { objectId }).catch(() => {});
  }
}

export async function findFileInputNode(send, files = []) {
  await send("DOM.enable", {});
  const doc = await send("DOM.getDocument", { depth: 0, pierce: true });
  const root = doc?.root?.nodeId;
  if (!root) return 0;
  const all = await send("DOM.querySelectorAll", { nodeId: root, selector: "input[type=file]" });
  const ids = all?.nodeIds || [];
  const inputs = [];
  for (const nodeId of ids) {
    try {
      const attrs = (await send("DOM.getAttributes", { nodeId }))?.attributes || [];
      const map = {};
      for (let i = 0; i + 1 < attrs.length; i += 2) map[String(attrs[i]).toLowerCase()] = attrs[i + 1];
      const visible = await fileInputComposerVisible(send, nodeId);
      inputs.push({ nodeId, accept: map.accept || "", visible });
    } catch {
      inputs.push({ nodeId, accept: "", visible: null });
    }
  }
  return chooseFileInputNode(inputs, files);
}

async function backendFileInputAccept(send, backendNodeId) {
  if (!backendNodeId) return null;
  try {
    const node = await send("DOM.describeNode", { backendNodeId, depth: 0, pierce: true });
    const attrs = node?.node?.attributes || [];
    for (let i = 0; i + 1 < attrs.length; i += 2) {
      if (String(attrs[i]).toLowerCase() === "accept") return String(attrs[i + 1] || "");
    }
  } catch {
    /* Keep the browser-provided target when its attributes are unavailable. */
  }
  return null;
}

export async function dropFilesOnPage(send, { x, y, paths } = {}) {
  const files = (paths || []).filter(Boolean);
  const px = Math.max(0, Number(x) || 640);
  const py = Math.max(0, Number(y) || 400);
  const data = {
    items: files.map((p) => ({ mimeType: "text/uri-list", data: `file://${p}` })),
    files,
    dragOperationsMask: 1,
  };
  await send("Input.dispatchDragEvent", { type: "dragEnter", x: px, y: py, data });
  await send("Input.dispatchDragEvent", { type: "dragOver", x: px, y: py, data });
  await send("Input.dispatchDragEvent", { type: "drop", x: px, y: py, data });
}

export function createChooserRegistry() {
  const pending = new Map();
  const waiters = new Map();

  const keyOf = (deskId, userId) => `${deskId}:${userId}`;

  return {
    set(deskId, userId, info) {
      const key = keyOf(deskId, userId);
      pending.set(key, { ...info, deskId, userId, at: Date.now() });
      const q = waiters.get(key) || [];
      waiters.delete(key);
      for (const fn of q) {
        try {
          fn(pending.get(key));
        } catch {
          /* ignore */
        }
      }
      return pending.get(key);
    },
    get(deskId, userId) {
      return pending.get(keyOf(deskId, userId)) || null;
    },
    take(deskId, userId) {
      const key = keyOf(deskId, userId);
      const info = pending.get(key) || null;
      pending.delete(key);
      return info;
    },
    clear(deskId, userId) {
      pending.delete(keyOf(deskId, userId));
    },
    wait(deskId, userId, ms = 20_000) {
      const existing = this.get(deskId, userId);
      if (existing) return Promise.resolve(existing);
      const key = keyOf(deskId, userId);
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          const q = (waiters.get(key) || []).filter((fn) => fn !== onOpen);
          if (q.length) waiters.set(key, q);
          else waiters.delete(key);
          resolve(null);
        }, ms);
        const onOpen = (info) => {
          clearTimeout(timer);
          resolve(info);
        };
        waiters.set(key, [...(waiters.get(key) || []), onOpen]);
      });
    },
  };
}

/**
 * Apply user-picked bytes to the remote ChatGPT file input.
 * stage() writes temp paths the desk Chromium can see; wipe after apply.
 * Always uses the exclusive-VNC CDP pipe — not tab seats.
 */
export async function applyDeskUpload({
  files,
  cancel = false,
  drop = null,
  pending = null,
  targetId = "",
  attach,
  stage,
  cleanupDelayMs = FILE_STAGE_HOLD_MS,
} = {}) {
  if (cancel) {
    if (pending && typeof attach === "function") {
      const attached = await attach(targetId || pending.targetId);
      try {
        await cancelFileChooser(
          (method, params) => attached.cdp.send(method, params, attached.sessionId),
          pending,
        );
      } finally {
        await attached.release?.();
      }
    }
    return { ok: true, cancelled: true };
  }

  const classified = classifyDeskFiles(files);
  if (!classified.ok) return classified;

  const tid = targetId || pending?.targetId;
  if (!tid) return { ok: false, error: FILE_NEED_CHAT, status: 409 };
  if (typeof attach !== "function" || typeof stage !== "function") {
    return { ok: false, error: FILE_UPLOAD_FAIL, status: 502 };
  }

  const staged = await stage(classified.files);
  let applied = false;
  try {
    const attached = await attach(tid);
    try {
      const send = (method, params) => attached.cdp.send(method, params, attached.sessionId);
      if (pending?.backendNodeId) {
        const accept = await backendFileInputAccept(send, pending.backendNodeId);
        if (accept == null || acceptMatchesFiles(accept, classified.files)) {
          await applyFilesToChooser(send, { backendNodeId: pending.backendNodeId, paths: staged.paths });
        } else {
          const nodeId = await findFileInputNode(send, classified.files);
          if (nodeId) await applyFilesToChooser(send, { nodeId, paths: staged.paths });
          else await dropFilesOnPage(send, { x: 640, y: 400, paths: staged.paths });
        }
      } else if (drop && (drop.x != null || drop.y != null)) {
        await dropFilesOnPage(send, { x: drop.x, y: drop.y, paths: staged.paths });
      } else {
        const nodeId = await findFileInputNode(send, classified.files);
        if (nodeId) await applyFilesToChooser(send, { nodeId, paths: staged.paths });
        else await dropFilesOnPage(send, { x: 640, y: 400, paths: staged.paths });
      }
      applied = true;
      return { ok: true, kind: "file" };
    } finally {
      await attached.release?.();
    }
  } finally {
    if (applied && typeof staged.wipe === "function") {
      const delay = Number.isFinite(Number(cleanupDelayMs)) ? Math.max(0, Number(cleanupDelayMs)) : FILE_STAGE_HOLD_MS;
      const timer = setTimeout(() => Promise.resolve(staged.wipe()).catch(() => {}), delay);
      timer.unref?.();
    } else {
      await staged.wipe?.();
    }
  }
}
