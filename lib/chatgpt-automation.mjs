import {
  applyFilesToChooser,
  classifyDeskFiles,
  dropFilesOnPage,
  FILE_STAGE_HOLD_MS,
  findFileInputNode,
} from "./file-chooser.mjs";

export const CHATGPT_AUTOMATION_PROMPT_MAX = 64 * 1024;
export const CHATGPT_AUTOMATION_TIMEOUT_MIN = 30;
export const CHATGPT_AUTOMATION_TIMEOUT_MAX = 1800;
export const CHATGPT_AUTOMATION_TIMEOUT_DEFAULT = 900;
export const CHATGPT_AUTOMATION_CONCURRENCY_MAX = 3;

export class ChatGptAutomationError extends Error {
  constructor(message, { status = 502, code = "AUTOMATION_FAILED" } = {}) {
    super(message);
    this.name = "ChatGptAutomationError";
    this.status = status;
    this.code = code;
  }
}

function fail(message, status, code) {
  throw new ChatGptAutomationError(message, { status, code });
}

export function normalizeConversationUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || !/^(?:www\.)?chatgpt\.com$/i.test(url.hostname) || url.port || url.username || url.password) {
      return "";
    }
    const match = url.pathname.match(/^\/(?:g\/[^/]+\/)?c\/([a-z0-9_-]{8,128})\/?$/i);
    if (!match) return "";
    return `https://chatgpt.com/c/${match[1]}`;
  } catch {
    return "";
  }
}

export function conversationDetails(target) {
  const conversationUrl = normalizeConversationUrl(target?.url);
  return {
    title: String(target?.title || "ChatGPT"),
    conversationUrl,
    conversationId: conversationUrl ? conversationUrl.split("/").at(-1) : "",
  };
}

export function selectAutomationTarget({ targets, seats = [], userId, workspaceId = "", conversationUrl = "" }) {
  const pages = targets.filter((target) => {
    if (target.type !== "page") return false;
    try {
      const url = new URL(target.url);
      return url.protocol === "https:" && /^(?:www\.)?chatgpt\.com$/i.test(url.hostname);
    } catch {
      return false;
    }
  });
  if (workspaceId) {
    const seat = seats.find((item) => item.userId === userId && item.workspaceId === workspaceId);
    const target = seat && pages.find((item) => item.id === seat.targetId);
    if (!target) fail("指定窗口已关闭或不属于当前用户，请重新查看窗口列表", 404, "WORKSPACE_NOT_OPEN");
    return { targetId: target.id, seatId: seat.id, workspaceId, ...conversationDetails(target), pageUrl: target.url, reused: true };
  }
  const available = pages.filter((target) => !seats.some((seat) => seat.targetId === target.id && seat.userId !== userId));
  if (conversationUrl) {
    const target = available.find((item) => normalizeConversationUrl(item.url) === conversationUrl);
    return target ? { targetId: target.id, conversationUrl, reused: true } : { conversationUrl, reused: false };
  }
  if (available.length > 1) {
    fail("有多个 ChatGPT 窗口，请使用 --workspace-id 或 --conversation-id 指定目标；--list 可查看窗口", 409, "AMBIGUOUS_CHAT_TARGET");
  }
  const target = available[0];
  if (!target) fail("当前没有打开 ChatGPT 会话", 409, "NO_CHAT_TARGET");
  return { targetId: target.id, ...conversationDetails(target), pageUrl: target.url, reused: true };
}

export function normalizeAutomationRequest(body = {}) {
  const prompt = typeof body.prompt === "string" ? body.prompt : "";
  if (!prompt.trim()) fail("问题不能为空", 400, "EMPTY_PROMPT");
  if (Buffer.byteLength(prompt, "utf8") > CHATGPT_AUTOMATION_PROMPT_MAX) {
    fail("问题太长，请控制在 64KB 以内", 413, "PROMPT_TOO_BIG");
  }

  const rawFiles = Array.isArray(body.files) ? body.files : [];
  let files = [];
  if (rawFiles.length) {
    const classified = classifyDeskFiles(rawFiles);
    if (!classified.ok) fail(classified.error, classified.status, "INVALID_FILES");
    files = classified.files;
  }

  const rawTimeout = body.timeoutSeconds == null ? CHATGPT_AUTOMATION_TIMEOUT_DEFAULT : Number(body.timeoutSeconds);
  if (!Number.isFinite(rawTimeout)) fail("等待时间格式错误", 400, "INVALID_TIMEOUT");
  const timeoutSeconds = Math.floor(rawTimeout);
  if (timeoutSeconds < CHATGPT_AUTOMATION_TIMEOUT_MIN || timeoutSeconds > CHATGPT_AUTOMATION_TIMEOUT_MAX) {
    fail("等待时间必须在 30 到 1800 秒之间", 400, "INVALID_TIMEOUT");
  }

  const rawConversationUrl = typeof body.conversationUrl === "string" ? body.conversationUrl.trim() : "";
  const conversationUrl = normalizeConversationUrl(rawConversationUrl);
  if (rawConversationUrl && !conversationUrl) {
    fail("会话地址必须是 https://chatgpt.com/c/<会话ID>", 400, "INVALID_CONVERSATION_URL");
  }
  const workspaceId = String(body.workspaceId || "").trim();
  if (workspaceId && !/^[A-Za-z0-9_-]{8,80}$/.test(workspaceId)) {
    fail("窗口 ID 格式错误", 400, "INVALID_WORKSPACE_ID");
  }
  if (workspaceId && conversationUrl) fail("窗口 ID 和会话地址只能指定一个", 400, "AMBIGUOUS_TARGET");

  return {
    prompt,
    files,
    timeoutSeconds,
    replaceDraft: body.replaceDraft === true,
    conversationUrl,
    workspaceId,
  };
}

export function createAutomationLimiter({ maxPerDesk = CHATGPT_AUTOMATION_CONCURRENCY_MAX } = {}) {
  const cap = Math.max(1, Math.floor(Number(maxPerDesk) || CHATGPT_AUTOMATION_CONCURRENCY_MAX));
  const active = new Map();

  function acquire(deskId, job) {
    const jobs = active.get(deskId) || new Map();
    const conversationUrl = String(job?.conversationUrl || "");
    const targetId = String(job?.targetId || "");
    if (!conversationUrl && !targetId && jobs.size) {
      return { ok: false, code: "AUTOMATION_BUSY", error: "这个 ChatGPT 工作台已有自动任务在运行" };
    }
    if (conversationUrl || targetId) {
      if ([...jobs.values()].some((item) => !item.conversationUrl && !item.targetId)) {
        return { ok: false, code: "AUTOMATION_BUSY", error: "当前页面自动任务正在运行，请稍候" };
      }
      if ([...jobs.values()].some((item) =>
        (conversationUrl && item.conversationUrl === conversationUrl) || (targetId && item.targetId === targetId))) {
        return { ok: false, code: "CONVERSATION_BUSY", error: "这个 ChatGPT 会话已有自动任务在运行" };
      }
      if (jobs.size >= cap) {
        return { ok: false, code: "AUTOMATION_LIMIT", error: `这个工作台同时最多运行 ${cap} 个会话任务` };
      }
    }
    jobs.set(job.id, { conversationUrl, targetId });
    active.set(deskId, jobs);
    return { ok: true };
  }

  function release(deskId, jobId) {
    const jobs = active.get(deskId);
    if (!jobs) return;
    jobs.delete(jobId);
    if (!jobs.size) active.delete(deskId);
  }

  function count(deskId) {
    return active.get(deskId)?.size || 0;
  }

  function bindTarget(deskId, jobId, targetId) {
    const jobs = active.get(deskId);
    const job = jobs?.get(jobId);
    if (!job) return;
    if ([...jobs.entries()].some(([id, item]) => id !== jobId && item.targetId === targetId)) {
      fail("这个 ChatGPT 窗口已有自动任务在运行", 409, "CONVERSATION_BUSY");
    }
    job.targetId = targetId;
  }

  return { acquire, release, count, bindTarget };
}

export const CHATGPT_SNAPSHOT_EXPRESSION = `(() => {
  /* gpc:chat-snapshot */
  const visible = (el) => {
    if (!el || !el.isConnected) return false;
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
  };
  const legacy = [...document.querySelectorAll('[data-message-author-role="assistant"]')]
    .map((node, index) => ({
      node,
      content: node.querySelector(".markdown") || node.querySelector('[class*="markdown"]') || node,
      id: String((node.closest("article") || node).getAttribute("data-testid") || node.getAttribute("data-message-id") || index),
    }));
  const current = [...document.querySelectorAll('[data-conversation-role="assistant"]')]
    .map((heading, index) => {
      const node = heading.parentElement || heading;
      const ids = String(node.getAttribute("data-chatgpt-search-message-ids") || "").trim().split(/\\s+/).filter(Boolean);
      return {
        node,
        content: node.querySelector('[class*="MarkdownRoot"]') || node.querySelector('[class*="markdown"]') || node,
        id: ids.at(-1) || String(index),
      };
    });
  const assistants = legacy.length ? legacy : current;
  const last = assistants.at(-1) || null;
  const content = last?.content || null;
  const answer = String(content?.innerText || content?.textContent || "").trim();
  const lastAssistantId = last?.id || "";
  const legacyUsers = [...document.querySelectorAll('[data-message-author-role="user"]')];
  const currentUsers = [...document.querySelectorAll('[data-user-message-bubble="true"]')];
  const users = legacyUsers.length ? legacyUsers : currentUsers;
  const lastUser = users.at(-1) || null;
  const lastUserHost = lastUser?.closest('article,[data-testid^="conversation-turn-"]') || lastUser;
  const lastUserText = String(lastUser?.innerText || lastUser?.textContent || "").trim();
  const lastUserId = String(
    lastUserHost?.getAttribute("data-testid") ||
    lastUser?.getAttribute("data-message-id") ||
    (lastUser ? users.length - 1 : "")
  );
  const assistantAfterLastUser = !!(last?.node && lastUser &&
    (lastUser.compareDocumentPosition(last.node) & Node.DOCUMENT_POSITION_FOLLOWING));
  const stop = [...document.querySelectorAll(
    'button[data-testid="stop-button"],button[aria-label*="Stop"],button[aria-label*="停止生成"]'
  )].some(visible);
  const loading = [...document.querySelectorAll('[role="status"],[aria-live="polite"]')]
    .some((el) => visible(el) && /loading (chat|conversation)|正在加载(聊天|对话)/i.test(el.innerText || el.textContent || ""));
  const alert = [...document.querySelectorAll('[role="alert"],[data-testid="conversation-turn-error"]')]
    .find((el) => visible(el) && /error|wrong|failed|错误|失败|重试/i.test(el.innerText || el.textContent || ""));
  return {
    url: location.href,
    assistantCount: assistants.length,
    userCount: users.length,
    lastUserId,
    lastUserText,
    lastAssistantId,
    answer,
    assistantAfterLastUser,
    generating: stop,
    loading,
    error: String(alert?.innerText || alert?.textContent || "").trim().slice(0, 500),
  };
})()`;

export const CHATGPT_PREPARE_COMPOSER_EXPRESSION = `(() => {
  /* gpc:prepare-composer */
  const visible = (el) => {
    if (!el || !el.isConnected) return false;
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0 &&
      rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth;
  };
  const candidates = [...document.querySelectorAll(
    '#prompt-textarea,[data-composer-markdown][contenteditable="true"],[contenteditable="true"][role="textbox"],textarea'
  )];
  const composer = candidates.find(visible);
  if (!composer) return { ok: false, error: "找不到 ChatGPT 输入框" };
  const form = composer.closest("form") || composer.parentElement;
  const removeButtons = [...(form?.querySelectorAll("button[aria-label]") || [])]
    .filter((button) => visible(button) && /^(移除|Remove)\\s/i.test(button.getAttribute("aria-label") || ""));
  const draft = String(composer.value ?? composer.innerText ?? composer.textContent ?? "").trim();
  composer.focus();
  return { ok: true, draft, attachmentCount: removeButtons.length, url: location.href };
})()`;

export const CHATGPT_CLEAR_COMPOSER_EXPRESSION = `(() => {
  /* gpc:clear-composer */
  const visible = (el) => {
    if (!el || !el.isConnected) return false;
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
  };
  const composer = [...document.querySelectorAll(
    '#prompt-textarea,[data-composer-markdown][contenteditable="true"],[contenteditable="true"][role="textbox"],textarea'
  )].find(visible);
  if (!composer) return { ok: false, error: "找不到 ChatGPT 输入框" };
  const form = composer.closest("form") || composer.parentElement;
  for (const button of form?.querySelectorAll("button[aria-label]") || []) {
    if (visible(button) && /^(移除|Remove)\s/i.test(button.getAttribute("aria-label") || "")) button.click();
  }
  composer.focus();
  if ("value" in composer) {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(composer), "value")?.set;
    if (setter) setter.call(composer, "");
    else composer.value = "";
    composer.dispatchEvent(new Event("input", { bubbles: true }));
  } else {
    document.execCommand("selectAll", false, null);
    document.execCommand("delete", false, null);
    composer.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward", data: null }));
  }
  return { ok: true };
})()`;

export const CHATGPT_CONTROL_STATE_EXPRESSION = `(() => {
  /* gpc:control-state */
  const visible = (el) => {
    if (!el || !el.isConnected) return false;
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0 &&
      rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth;
  };
  const composer = [...document.querySelectorAll(
    '#prompt-textarea,[data-composer-markdown][contenteditable="true"],[contenteditable="true"][role="textbox"],textarea'
  )].find(visible);
  if (!composer) return { ok: false, error: "找不到 ChatGPT 输入框" };
  const form = composer.closest("form") || composer.parentElement;
  const removeButtons = [...(form?.querySelectorAll("button[aria-label]") || [])]
    .filter((button) => visible(button) && /^(移除|Remove)\\s/i.test(button.getAttribute("aria-label") || ""));
  const sendButton = [...(form?.querySelectorAll(
    'button[data-testid="send-button"],button[aria-label="发送"],button[aria-label^="Send"],button[aria-label*="发送提示"]'
  ) || [])].find(visible);
  const draft = String(composer.value ?? composer.innerText ?? composer.textContent ?? "").trim();
  return {
    ok: true,
    draft,
    attachmentCount: removeButtons.length,
    sendReady: !!sendButton && !sendButton.disabled && sendButton.getAttribute("aria-disabled") !== "true",
  };
})()`;

export const CHATGPT_SEND_POINT_EXPRESSION = `(() => {
  /* gpc:send-point */
  const visible = (el) => {
    if (!el || !el.isConnected) return false;
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
  };
  const composer = [...document.querySelectorAll(
    '#prompt-textarea,[data-composer-markdown][contenteditable="true"],[contenteditable="true"][role="textbox"],textarea'
  )].find(visible);
  const form = composer ? (composer.closest("form") || composer.parentElement) : null;
  const button = [...(form?.querySelectorAll(
    'button[data-testid="send-button"],button[aria-label="发送"],button[aria-label^="Send"],button[aria-label*="发送提示"]'
  ) || [])].find((el) => visible(el) && !el.disabled && el.getAttribute("aria-disabled") !== "true");
  if (!button) return { ok: false, error: "发送按钮尚未就绪" };
  const rect = button.getBoundingClientRect();
  return { ok: true, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
})()`;

async function evaluate(send, expression) {
  const raw = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (raw?.exceptionDetails) throw new ChatGptAutomationError("ChatGPT 页面操作失败");
  return raw?.result?.value;
}

async function waitFor(check, {
  timeoutMs,
  intervalMs = 1000,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  timeoutMessage,
} = {}) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    last = await check();
    if (last?.done) return last.value;
    if (last?.fatal) throw new ChatGptAutomationError(last.fatal, { code: "CHATGPT_PAGE_ERROR" });
    await sleepImpl(intervalMs);
  }
  throw new ChatGptAutomationError(last?.error || timeoutMessage || "等待 ChatGPT 超时", {
    status: 504,
    code: "AUTOMATION_TIMEOUT",
  });
}

export function isNewAssistant(snapshot, baseline) {
  if (!snapshot?.answer) return false;
  if (snapshot.assistantAfterLastUser === false) return false;
  if (snapshot.assistantAfterLastUser === true) return true;
  return (
    Number(snapshot.assistantCount || 0) > Number(baseline?.assistantCount || 0) ||
    (!!snapshot.lastAssistantId && snapshot.lastAssistantId !== baseline?.lastAssistantId)
  );
}

export function composerDraftMatches(draft, prompt) {
  const normalize = (value) => String(value ?? "")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\u00A0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return !!normalize(prompt) && normalize(draft) === normalize(prompt);
}

function snapshotSignature(snapshot) {
  return JSON.stringify([
    Number(snapshot?.assistantCount || 0),
    Number(snapshot?.userCount || 0),
    String(snapshot?.lastAssistantId || ""),
    String(snapshot?.lastUserId || ""),
    String(snapshot?.lastUserText || ""),
    String(snapshot?.answer || ""),
  ]);
}

async function waitForStableConversation(send, timeoutMs, sleepImpl) {
  let previous = "";
  let stablePolls = 0;
  return waitFor(async () => {
    const snapshot = await evaluate(send, CHATGPT_SNAPSHOT_EXPRESSION);
    if (snapshot?.generating) {
      previous = "";
      stablePolls = 0;
      return { done: false, error: snapshot?.error };
    }
    const signature = snapshotSignature(snapshot);
    stablePolls = signature === previous ? stablePolls + 1 : 1;
    previous = signature;
    return { done: stablePolls >= 4, value: snapshot, error: snapshot?.error };
  }, {
    timeoutMs,
    intervalMs: 700,
    sleepImpl,
    timeoutMessage: "等待 ChatGPT 会话历史加载超时",
  });
}

function isSubmittedPrompt(snapshot, baseline, prompt) {
  if (!composerDraftMatches(snapshot?.lastUserText, prompt)) return false;
  return (
    Number(snapshot?.userCount || 0) > Number(baseline?.userCount || 0) ||
    (!!snapshot?.lastUserId && snapshot.lastUserId !== baseline?.lastUserId) ||
    snapshot.lastUserText !== String(baseline?.lastUserText || "")
  );
}

async function waitForAnswer(send, baseline, prompt, timeoutMs, sleepImpl) {
  let seen = false;
  let lastAnswer = "";
  let stable = 0;
  let polls = 0;
  return waitFor(async () => {
    const snapshot = await evaluate(send, CHATGPT_SNAPSHOT_EXPRESSION);
    polls += 1;
    if (composerDraftMatches(snapshot?.lastUserText, prompt) && isNewAssistant(snapshot, baseline)) seen = true;
    if (seen && snapshot.answer) {
      if (snapshot.answer === lastAnswer) stable += 1;
      else stable = 0;
      lastAnswer = snapshot.answer;
      if (!snapshot.generating && stable >= 2) return { done: true, value: snapshot };
    }
    if (!seen && polls >= 8 && snapshot.error) return { fatal: snapshot.error };
    return { done: false };
  }, { timeoutMs, intervalMs: 1000, sleepImpl, timeoutMessage: "等待 ChatGPT 回答超时" });
}

/** Operates the currently open ChatGPT tab. Files are already validated/classified. */
export async function automateChatGpt({
  prompt,
  files = [],
  replaceDraft = false,
  timeoutMs = CHATGPT_AUTOMATION_TIMEOUT_DEFAULT * 1000,
  targetId,
  attach,
  stage,
  sleepImpl,
  cleanupDelayMs = Math.max(FILE_STAGE_HOLD_MS, 120_000),
  conversationUrl = "",
  expectedPageUrl = "",
} = {}) {
  if (!targetId || typeof attach !== "function") fail("当前没有打开 ChatGPT 会话", 409, "NO_CHAT_TARGET");
  if (files.length && typeof stage !== "function") fail("无法暂存附件", 502, "FILE_STAGE_FAILED");

  const attached = await attach(targetId);
  const send = (method, params) => attached.cdp.send(method, params, attached.sessionId);
  let staged;
  let cleanupScheduled = false;
  const started = Date.now();
  const expectedConversationUrl = normalizeConversationUrl(conversationUrl);
  const checkPage = (url) => {
    if ((expectedConversationUrl && normalizeConversationUrl(url) !== expectedConversationUrl) ||
        (!expectedConversationUrl && expectedPageUrl && url !== expectedPageUrl)) {
      fail("目标窗口的会话已切换，已停止发送", 409, "CONVERSATION_NOT_OPEN");
    }
  };
  try {
    const composer = await waitFor(async () => {
      const state = await evaluate(send, CHATGPT_PREPARE_COMPOSER_EXPRESSION);
      return { done: !!state?.ok, value: state, error: state?.error || "找不到 ChatGPT 输入框" };
    }, {
      timeoutMs: Math.min(timeoutMs, 60_000),
      intervalMs: 700,
      sleepImpl,
      timeoutMessage: "等待 ChatGPT 会话加载超时",
    });
    if (conversationUrl && !expectedConversationUrl) {
      fail("ChatGPT 会话地址不合法", 400, "INVALID_CONVERSATION_URL");
    }
    checkPage(composer.url);
    const baseline = await waitForStableConversation(send, Math.min(timeoutMs, 60_000), sleepImpl);
    checkPage(baseline?.url);
    if ((composer.draft || composer.attachmentCount) && !replaceDraft) {
      fail("ChatGPT 输入框已有草稿或附件；请先清空，或使用 --replace-draft", 409, "DRAFT_NOT_EMPTY");
    }
    if (replaceDraft && (composer.draft || composer.attachmentCount)) {
      const cleared = await evaluate(send, CHATGPT_CLEAR_COMPOSER_EXPRESSION);
      if (!cleared?.ok) fail(cleared?.error || "无法清空 ChatGPT 输入框", 409, "CLEAR_DRAFT_FAILED");
      await waitFor(async () => {
        const state = await evaluate(send, CHATGPT_CONTROL_STATE_EXPRESSION);
        return { done: state?.ok && !state.draft && state.attachmentCount === 0 };
      }, { timeoutMs: 20_000, intervalMs: 500, sleepImpl, timeoutMessage: "无法清空 ChatGPT 输入框" });
    }

    if (expectedConversationUrl || expectedPageUrl) checkPage(await evaluate(send, "location.href"));
    await send("Input.insertText", { text: prompt });
    await waitFor(async () => {
      const state = await evaluate(send, CHATGPT_CONTROL_STATE_EXPRESSION);
      return {
        done: state?.ok && composerDraftMatches(state.draft, prompt),
        error: state?.error || "问题没有写入 ChatGPT 输入框",
      };
    }, { timeoutMs: 15_000, intervalMs: 400, sleepImpl, timeoutMessage: "问题没有写入 ChatGPT 输入框" });

    if (files.length) {
      staged = await stage(files);
      const nodeId = await findFileInputNode(send, files);
      if (nodeId) await applyFilesToChooser(send, { nodeId, paths: staged.paths });
      else await dropFilesOnPage(send, { x: 640, y: 400, paths: staged.paths });
    }

    await waitFor(async () => {
      const state = await evaluate(send, CHATGPT_CONTROL_STATE_EXPRESSION);
      const attachmentsReady = !files.length || Number(state?.attachmentCount || 0) >= files.length;
      return {
        done: state?.ok && composerDraftMatches(state.draft, prompt) && attachmentsReady && state.sendReady,
        error: state?.error,
      };
    }, { timeoutMs: Math.min(timeoutMs, 180_000), intervalMs: 1000, sleepImpl, timeoutMessage: "等待附件上传完成超时" });

    if (expectedConversationUrl || expectedPageUrl) checkPage(await evaluate(send, "location.href"));
    const point = await evaluate(send, CHATGPT_SEND_POINT_EXPRESSION);
    if (!point?.ok) fail(point?.error || "发送按钮尚未就绪", 409, "SEND_NOT_READY");
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", buttons: 1, clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", buttons: 0, clickCount: 1 });
    if (staged?.wipe) {
      const timer = setTimeout(() => Promise.resolve(staged.wipe()).catch(() => {}), cleanupDelayMs);
      timer.unref?.();
      cleanupScheduled = true;
    }

    await waitFor(async () => {
      const [state, snapshot] = await Promise.all([
        evaluate(send, CHATGPT_CONTROL_STATE_EXPRESSION).catch(() => null),
        evaluate(send, CHATGPT_SNAPSHOT_EXPRESSION),
      ]);
      return {
        done: isSubmittedPrompt(snapshot, baseline, prompt),
        error: snapshot?.error,
      };
    }, { timeoutMs: 30_000, intervalMs: 700, sleepImpl, timeoutMessage: "ChatGPT 没有接受这条消息" });

    const remaining = Math.max(1000, timeoutMs - (Date.now() - started));
    const answer = await waitForAnswer(send, baseline, prompt, remaining, sleepImpl);
    return {
      answer: answer.answer,
      conversationUrl: answer.url || baseline.url || "",
      elapsedMs: Date.now() - started,
      fileNames: files.map((file) => file.name),
    };
  } finally {
    if (staged?.wipe && !cleanupScheduled) {
      await staged.wipe().catch(() => {});
    }
    await attached.release?.();
  }
}
