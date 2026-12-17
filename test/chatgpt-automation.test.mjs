import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  automateChatGpt,
  CHATGPT_CONTROL_STATE_EXPRESSION,
  CHATGPT_PREPARE_COMPOSER_EXPRESSION,
  ChatGptAutomationError,
  composerDraftMatches,
  createAutomationLimiter,
  isNewAssistant,
  normalizeAutomationRequest,
  normalizeConversationUrl,
  conversationDetails,
  selectAutomationTarget,
} from "../lib/chatgpt-automation.mjs";

describe("ChatGPT automation", () => {
  it("identifies conversation IDs without mistaking a new chat or workspace ID for one", () => {
    assert.deepEqual(conversationDetails({ title: "Example", url: "https://chatgpt.com/g/g-project/c/12345678?x=1" }), {
      title: "Example", conversationUrl: "https://chatgpt.com/c/12345678", conversationId: "12345678",
    });
    assert.equal(conversationDetails({ url: "https://chatgpt.com/" }).conversationId, "");
    assert.equal(conversationDetails({ url: "https://chatgpt.com.evil.example/c/12345678" }).conversationId, "");
  });

  it("pins the requested owned workspace even when another target has the same conversation URL", () => {
    const targets = [
      { id: "one", type: "page", url: "https://chatgpt.com/c/12345678" },
      { id: "two", type: "page", url: "https://chatgpt.com/c/12345678" },
    ];
    const seats = [{ id: "seat-two", userId: "owner", workspaceId: "window-two", targetId: "two" }];
    const result = selectAutomationTarget({ targets, seats, userId: "owner", workspaceId: "window-two" });
    assert.equal(result.targetId, "two");
    assert.equal(result.conversationId, "12345678");
    assert.equal(result.seatId, "seat-two");
    for (const userId of ["another", "owner"]) {
      assert.throws(() => selectAutomationTarget({ targets, seats, userId, workspaceId: userId === "owner" ? "closed-window" : "window-two" }),
        (error) => error.code === "WORKSPACE_NOT_OPEN");
    }
    assert.throws(() => selectAutomationTarget({ targets, seats, userId: "owner" }),
      (error) => error.code === "AMBIGUOUS_CHAT_TARGET");
  });

  it("targets a new chat by window ID and never chooses another user's window", () => {
    const targets = [{ id: "new", type: "page", url: "https://chatgpt.com/" }];
    const seats = [{ id: "seat-new", userId: "owner", workspaceId: "window-new", targetId: "new" }];
    const result = selectAutomationTarget({ targets, seats, userId: "owner", workspaceId: "window-new" });
    assert.equal(result.targetId, "new");
    assert.equal(result.conversationUrl, "");
    assert.equal(result.pageUrl, "https://chatgpt.com/");
    assert.throws(() => selectAutomationTarget({ targets, seats, userId: "another" }),
      (error) => error.code === "NO_CHAT_TARGET");
  });

  it("rejects ambiguous selectors and invalid workspace IDs", () => {
    assert.equal(normalizeAutomationRequest({ prompt: "ok", workspaceId: "window-one" }).workspaceId, "window-one");
    assert.throws(() => normalizeAutomationRequest({ prompt: "ok", workspaceId: "../x" }), /窗口 ID/);
    assert.throws(() => normalizeAutomationRequest({ prompt: "ok", workspaceId: "window-one", conversationUrl: "https://chatgpt.com/c/12345678" }), /只能指定一个/);
  });

  it("locks target aliases and conversation aliases while allowing independent new chats", () => {
    const limiter = createAutomationLimiter();
    const url = "https://chatgpt.com/c/12345678";
    assert.equal(limiter.acquire("a", { id: "one", targetId: "target-one" }).ok, true);
    assert.equal(limiter.acquire("a", { id: "alias", targetId: "target-one", conversationUrl: url }).code, "CONVERSATION_BUSY");
    assert.equal(limiter.acquire("a", { id: "two", targetId: "target-two" }).ok, true);
    assert.equal(limiter.acquire("a", { id: "url-job", conversationUrl: url }).ok, true);
    assert.throws(() => limiter.bindTarget("a", "url-job", "target-one"), (error) => error.code === "CONVERSATION_BUSY");
    limiter.release("a", "one");
    limiter.bindTarget("a", "url-job", "target-one");
    assert.equal(limiter.acquire("a", { id: "url-alias", targetId: "target-other", conversationUrl: url }).code, "CONVERSATION_BUSY");
  });
  it("validates prompts, files, timeout, and draft replacement", () => {
    assert.throws(() => normalizeAutomationRequest({ prompt: "" }), /问题不能为空/);
    assert.throws(() => normalizeAutomationRequest({ prompt: "ok", timeoutSeconds: 10 }), /30 到 1800/);
    assert.throws(
      () => normalizeAutomationRequest({ prompt: "ok", files: [{ name: "empty.txt", data: "" }] }),
      /空文件/,
    );
    const request = normalizeAutomationRequest({
      prompt: "分析附件",
      timeoutSeconds: 60,
      replaceDraft: true,
      files: [{ name: "note.txt", mime: "text/plain", data: Buffer.from("hello").toString("base64") }],
    });
    assert.equal(request.prompt, "分析附件");
    assert.equal(request.timeoutSeconds, 60);
    assert.equal(request.replaceDraft, true);
    assert.equal(request.files[0].bytes.toString(), "hello");
  });

  it("accepts only canonical ChatGPT conversation URLs", () => {
    const id = "6abf0e10-2414-83ea-bcd6-2bfebed2c099";
    assert.equal(normalizeConversationUrl(`https://chatgpt.com/c/${id}?model=gpt-5`), `https://chatgpt.com/c/${id}`);
    assert.equal(normalizeConversationUrl(`https://www.chatgpt.com/g/g-p-project/c/${id}`), `https://chatgpt.com/c/${id}`);
    assert.equal(normalizeConversationUrl("https://example.com/c/6abf0e10-2414-83ea-bcd6-2bfebed2c099"), "");
    assert.equal(normalizeConversationUrl("https://chatgpt.com/"), "");
    assert.throws(
      () => normalizeAutomationRequest({ prompt: "ok", conversationUrl: "https://example.com/c/not-allowed" }),
      (error) => error instanceof ChatGptAutomationError && error.code === "INVALID_CONVERSATION_URL",
    );
    assert.equal(
      normalizeAutomationRequest({ prompt: "ok", conversationUrl: `https://chatgpt.com/c/${id}` }).conversationUrl,
      `https://chatgpt.com/c/${id}`,
    );
  });

  it("allows three distinct conversation jobs but keeps current-page and same-conversation jobs exclusive", () => {
    const limiter = createAutomationLimiter({ maxPerDesk: 3 });
    const one = "https://chatgpt.com/c/11111111";
    const two = "https://chatgpt.com/c/22222222";
    const three = "https://chatgpt.com/c/33333333";
    assert.equal(limiter.acquire("a", { id: "j1", conversationUrl: one }).ok, true);
    assert.equal(limiter.acquire("a", { id: "duplicate", conversationUrl: one }).code, "CONVERSATION_BUSY");
    assert.equal(limiter.acquire("a", { id: "j2", conversationUrl: two }).ok, true);
    assert.equal(limiter.acquire("a", { id: "j3", conversationUrl: three }).ok, true);
    assert.equal(limiter.acquire("a", { id: "j4", conversationUrl: "https://chatgpt.com/c/44444444" }).code, "AUTOMATION_LIMIT");
    assert.equal(limiter.acquire("a", { id: "foreground", conversationUrl: "" }).code, "AUTOMATION_BUSY");
    assert.equal(limiter.count("a"), 3);
    limiter.release("a", "j1");
    limiter.release("a", "j2");
    limiter.release("a", "j3");
    assert.equal(limiter.acquire("a", { id: "foreground", conversationUrl: "" }).ok, true);
    assert.equal(limiter.acquire("a", { id: "background", conversationUrl: one }).code, "AUTOMATION_BUSY");
  });

  it("distinguishes a newly generated assistant answer from the existing last answer", () => {
    const baseline = { assistantCount: 2, lastAssistantId: "turn-4", answer: "old" };
    assert.equal(isNewAssistant({ ...baseline }, baseline), false);
    assert.equal(isNewAssistant({ ...baseline, answer: "old answer still hydrating" }, baseline), false);
    assert.equal(
      isNewAssistant({ assistantCount: 3, lastAssistantId: "turn-6", answer: "new", assistantAfterLastUser: false }, baseline),
      false,
    );
    assert.equal(
      isNewAssistant({ assistantCount: 3, lastAssistantId: "turn-6", answer: "new", assistantAfterLastUser: true }, baseline),
      true,
    );
  });

  it("accepts harmless whitespace changes made by the ChatGPT composer", () => {
    assert.equal(composerDraftMatches("分析附件\n第二行", "分析附件\n第二行"), true);
    assert.equal(composerDraftMatches("\u200b分析附件\u00a0\n\n第二行\ufeff", "分析附件 第二行"), true);
    assert.equal(composerDraftMatches("分析另一个附件", "分析附件"), false);
  });

  it("preserves the whitespace escape used to detect attachment remove buttons", () => {
    assert.equal(CHATGPT_PREPARE_COMPOSER_EXPRESSION.includes("/^(移除|Remove)\\s/i"), true);
    assert.equal(CHATGPT_CONTROL_STATE_EXPRESSION.includes("/^(移除|Remove)\\s/i"), true);
  });

  it("types, clicks the real send point, waits for a stable new answer, and releases CDP", async () => {
    const calls = [];
    let snapshotCalls = 0;
    let released = false;
    const send = async (method, params) => {
      calls.push({ method, params });
      if (method !== "Runtime.evaluate") return {};
      const expression = params.expression;
      if (expression.includes("gpc:prepare-composer")) {
        return { result: { value: { ok: true, draft: "", attachmentCount: 0, url: "https://chatgpt.com/c/old" } } };
      }
      if (expression.includes("gpc:control-state")) {
        return { result: { value: { ok: true, draft: "question", attachmentCount: 0, sendReady: true } } };
      }
      if (expression.includes("gpc:send-point")) {
        return { result: { value: { ok: true, x: 100, y: 200 } } };
      }
      if (expression.includes("gpc:chat-snapshot")) {
        snapshotCalls += 1;
        if (snapshotCalls <= 4) {
          return { result: { value: { url: "https://chatgpt.com/c/old", userCount: 1, lastUserId: "turn-1", lastUserText: "old question", assistantCount: 1, lastAssistantId: "turn-2", answer: "old", assistantAfterLastUser: true, generating: false, loading: false } } };
        }
        if (snapshotCalls === 5) {
          return { result: { value: { url: "https://chatgpt.com/c/old", userCount: 2, lastUserId: "turn-3", lastUserText: "question", assistantCount: 1, lastAssistantId: "turn-2", answer: "old", assistantAfterLastUser: false, generating: true, loading: false } } };
        }
        return { result: { value: { url: "https://chatgpt.com/c/old", userCount: 2, lastUserId: "turn-3", lastUserText: "question", assistantCount: 2, lastAssistantId: "turn-4", answer: "answer", assistantAfterLastUser: true, generating: false, loading: false } } };
      }
      return { result: { value: null } };
    };

    const result = await automateChatGpt({
      prompt: "question",
      files: [],
      timeoutMs: 30_000,
      targetId: "target-1",
      attach: async () => ({
        cdp: { send },
        sessionId: "session-1",
        release: async () => {
          released = true;
        },
      }),
      sleepImpl: async () => {},
    });

    assert.equal(result.answer, "answer");
    assert.equal(released, true);
    assert.deepEqual(calls.find((call) => call.method === "Input.insertText")?.params, { text: "question" });
    assert.equal(calls.filter((call) => call.method === "Input.dispatchMouseEvent").length, 2);
  });

  it("falls back to a native file drop when ChatGPT has no file input yet", async () => {
    const calls = [];
    let snapshotCalls = 0;
    let controlCalls = 0;
    const send = async (method, params) => {
      calls.push({ method, params });
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelectorAll") return { nodeIds: [] };
      if (method !== "Runtime.evaluate") return {};
      const expression = params.expression;
      if (expression.includes("gpc:prepare-composer")) {
        return { result: { value: { ok: true, draft: "", attachmentCount: 0, url: "https://chatgpt.com/c/files" } } };
      }
      if (expression.includes("gpc:control-state")) {
        controlCalls += 1;
        return { result: { value: { ok: true, draft: controlCalls >= 3 ? "" : "question", attachmentCount: 1, sendReady: true } } };
      }
      if (expression.includes("gpc:send-point")) {
        return { result: { value: { ok: true, x: 100, y: 200 } } };
      }
      if (expression.includes("gpc:chat-snapshot")) {
        snapshotCalls += 1;
        if (snapshotCalls <= 4) {
          return { result: { value: { url: "https://chatgpt.com/c/files", userCount: 1, lastUserId: "turn-1", lastUserText: "old", assistantCount: 1, lastAssistantId: "turn-2", answer: "old", assistantAfterLastUser: true } } };
        }
        if (snapshotCalls === 5) {
          return { result: { value: { url: "https://chatgpt.com/c/files", userCount: 2, lastUserId: "turn-3", lastUserText: "question", assistantCount: 1, lastAssistantId: "turn-2", answer: "old", assistantAfterLastUser: false, generating: true } } };
        }
        return { result: { value: { url: "https://chatgpt.com/c/files", userCount: 2, lastUserId: "turn-3", lastUserText: "question", assistantCount: 2, lastAssistantId: "turn-4", answer: "file answer", assistantAfterLastUser: true, generating: false } } };
      }
      return { result: { value: null } };
    };

    const result = await automateChatGpt({
      prompt: "question",
      files: [{ name: "note.txt", mime: "text/plain", bytes: Buffer.from("hello") }],
      timeoutMs: 30_000,
      targetId: "target-files",
      attach: async () => ({ cdp: { send }, sessionId: "session-files", release: async () => {} }),
      stage: async () => ({ paths: ["/tmp/gpc-upload/note.txt"], wipe: async () => {} }),
      sleepImpl: async () => {},
      cleanupDelayMs: 1,
    });

    assert.equal(result.answer, "file answer");
    assert.deepEqual(
      calls.filter((call) => call.method === "Input.dispatchDragEvent").map((call) => call.params.type),
      ["dragEnter", "dragOver", "drop"],
    );
  });

  it("refuses to overwrite an existing draft by default", async () => {
    let released = false;
    await assert.rejects(
      automateChatGpt({
        prompt: "question",
        targetId: "target-1",
        attach: async () => ({
          cdp: {
            send: async (method, params) => {
              if (method === "Runtime.evaluate" && params.expression.includes("gpc:chat-snapshot")) {
                return { result: { value: { assistantCount: 0, userCount: 0, answer: "" } } };
              }
              if (method === "Runtime.evaluate" && params.expression.includes("gpc:prepare-composer")) {
                return { result: { value: { ok: true, draft: "do not erase", attachmentCount: 0 } } };
              }
              return {};
            },
          },
          sessionId: "session-1",
          release: async () => {
            released = true;
          },
        }),
      }),
      (error) => error instanceof ChatGptAutomationError && error.code === "DRAFT_NOT_EMPTY",
    );
    assert.equal(released, true);
  });

  it("does not send when a requested conversation redirects elsewhere", async () => {
    let released = false;
    let inserted = false;
    await assert.rejects(
      automateChatGpt({
        prompt: "question",
        conversationUrl: "https://chatgpt.com/c/11111111",
        targetId: "target-1",
        attach: async () => ({
          cdp: {
            send: async (method, params) => {
              if (method === "Input.insertText") inserted = true;
              if (method === "Runtime.evaluate" && params.expression.includes("gpc:prepare-composer")) {
                return {
                  result: {
                    value: {
                      ok: true,
                      draft: "",
                      attachmentCount: 0,
                      url: "https://chatgpt.com/c/22222222",
                    },
                  },
                };
              }
              return {};
            },
          },
          sessionId: "session-1",
          release: async () => {
            released = true;
          },
        }),
      }),
      (error) => error instanceof ChatGptAutomationError && error.code === "CONVERSATION_NOT_OPEN",
    );
    assert.equal(inserted, false);
    assert.equal(released, true);
  });

  it("stops before sending if a new-chat workspace changes conversation during preparation", async () => {
    let reads = 0;
    let clicks = 0;
    await assert.rejects(automateChatGpt({
      prompt: "question", targetId: "window-target", expectedPageUrl: "https://chatgpt.com/",
      sleepImpl: async () => {},
      attach: async () => ({
        sessionId: "window-session", release: async () => {},
        cdp: { send: async (method, params) => {
          if (method === "Input.dispatchMouseEvent") clicks++;
          if (method !== "Runtime.evaluate") return {};
          const expr = params.expression;
          if (expr === "location.href") return { result: { value: ++reads === 1 ? "https://chatgpt.com/" : "https://chatgpt.com/c/87654321" } };
          if (expr.includes("gpc:prepare-composer")) return { result: { value: { ok: true, draft: "", url: "https://chatgpt.com/" } } };
          if (expr.includes("gpc:chat-snapshot")) return { result: { value: { url: "https://chatgpt.com/", answer: "" } } };
          if (expr.includes("gpc:control-state")) return { result: { value: { ok: true, draft: "question", sendReady: true } } };
          return {};
        } },
      }),
    }), (error) => error.code === "CONVERSATION_NOT_OPEN");
    assert.equal(reads, 2);
    assert.equal(clicks, 0);
  });
});
