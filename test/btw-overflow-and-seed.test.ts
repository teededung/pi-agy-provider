import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import {
  buildSessionContext,
  type AgentSessionEvent,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  buildScopedBtwContextMessages,
  createBtwPromptResultTracker,
} from "../extensions/btw.ts";
import { AgyPiBridge } from "../lib/bridge.ts";
import { RECOMMENDED_AGY_VERSION } from "../lib/agy-diagnostics.ts";
import { AGY_GOAL_STATE_ENTRY } from "../lib/conversation-state.ts";
import { pricingForModel } from "../lib/models.ts";
import { AgyReplayStore } from "../lib/replay.ts";
import { classifyAgyErrorMessage, piHistoryBootstrap, streamAntigravity } from "../src/provider.ts";
import { AntigravityRuntime, createAntigravityRuntime } from "../src/runtime.ts";

function makeAssistantMessage(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    provider: "openai-codex",
    model: "gpt-6.3-astra",
    api: "openai-codex-responses",
    usage: {
      input: 100,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 120,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 1_700_000_000_000,
    ...overrides,
  };
}

function makeUserEntry(id: string, parentId: string | null, text: string, ts = 1000): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date(ts).toISOString(),
    message: {
      role: "user",
      content: [{ type: "text", text }],
      timestamp: ts,
    },
  } as SessionEntry;
}

function makeAssistantEntry(
  id: string,
  parentId: string | null,
  content: AssistantMessage["content"],
  ts = 2000,
  stopReason: AssistantMessage["stopReason"] = "stop",
): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date(ts).toISOString(),
    message: makeAssistantMessage({ content, timestamp: ts, stopReason }),
  } as SessionEntry;
}

function makeToolResultEntry(
  id: string,
  parentId: string | null,
  toolCallId: string,
  toolName: string,
  text: string,
  ts = 2500,
): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date(ts).toISOString(),
    message: {
      role: "toolResult",
      toolCallId,
      toolName,
      content: [{ type: "text", text }],
      isError: false,
      timestamp: ts,
    },
  } as SessionEntry;
}

function makeAgyCompactionEntry(
  id: string,
  parentId: string | null,
  summary: string | undefined,
  ts = 3000,
): SessionEntry {
  return {
    type: "custom",
    id,
    parentId,
    timestamp: new Date(ts).toISOString(),
    customType: "pi-agy-compaction",
    data: {
      version: 1,
      beforeTokens: 200_000,
      ...(summary !== undefined ? { summary } : {}),
      detectedAt: new Date(ts).toISOString(),
    },
  } as SessionEntry;
}

test("createBtwPromptResultTracker: captures normal successful assistant response", () => {
  const tracker = createBtwPromptResultTracker();
  const msg = makeAssistantMessage({ content: [{ type: "text", text: "Valid answer" }] });

  tracker.onEvent({ type: "message_end", message: msg } as AgentSessionEvent);
  tracker.onEvent({ type: "turn_end", message: msg, toolResults: [] } as AgentSessionEvent);

  const result = tracker.resolve();
  assert.equal(result.aborted, false);
  assert.equal(result.errorMessage, undefined);
  assert.equal(result.response, msg);
});

test("createBtwPromptResultTracker: surfaces overflow + failed compaction instead of succeeding silently", () => {
  const tracker = createBtwPromptResultTracker();
  const failedMsg = makeAssistantMessage({
    content: [],
    stopReason: "error",
    errorMessage: "Context length exceeded",
  });

  tracker.onEvent({ type: "message_end", message: failedMsg } as AgentSessionEvent);
  tracker.onEvent({ type: "turn_end", message: failedMsg, toolResults: [] } as AgentSessionEvent);
  tracker.onEvent({
    type: "compaction_end",
    reason: "overflow",
    result: undefined,
    aborted: false,
    willRetry: false,
    errorMessage: "Context overflow recovery failed after compaction error",
  } as AgentSessionEvent);

  const result = tracker.resolve();
  assert.equal(result.aborted, false);
  assert.ok(result.errorMessage);
  assert.match(result.errorMessage, /Context length exceeded/);
  assert.match(result.errorMessage, /Context overflow recovery failed/);
});

test("createBtwPromptResultTracker: clears earlier overflow error when compaction retry succeeds", () => {
  const tracker = createBtwPromptResultTracker();
  const failedMsg = makeAssistantMessage({
    content: [],
    stopReason: "error",
    errorMessage: "Context length exceeded",
  });
  const retryMsg = makeAssistantMessage({
    content: [{ type: "text", text: "Recovered answer" }],
    stopReason: "stop",
  });

  tracker.onEvent({ type: "turn_end", message: failedMsg, toolResults: [] } as AgentSessionEvent);
  tracker.onEvent({
    type: "compaction_end",
    reason: "overflow",
    result: { summary: "compacted", firstKeptEntryId: "a1", tokensBefore: 250_000 },
    aborted: false,
    willRetry: true,
  } as AgentSessionEvent);
  tracker.onEvent({ type: "message_end", message: retryMsg } as AgentSessionEvent);
  tracker.onEvent({ type: "turn_end", message: retryMsg, toolResults: [] } as AgentSessionEvent);

  const result = tracker.resolve();
  assert.equal(result.aborted, false);
  assert.equal(result.errorMessage, undefined);
  assert.equal(result.response, retryMsg);
});

test("createBtwPromptResultTracker: treats aborted overflow compaction as aborted", () => {
  const tracker = createBtwPromptResultTracker();
  const failedMsg = makeAssistantMessage({
    content: [],
    stopReason: "error",
    errorMessage: "Context length exceeded",
  });

  tracker.onEvent({ type: "turn_end", message: failedMsg, toolResults: [] } as AgentSessionEvent);
  tracker.onEvent({
    type: "compaction_end",
    reason: "overflow",
    result: undefined,
    aborted: true,
    willRetry: false,
  } as AgentSessionEvent);

  const result = tracker.resolve();
  assert.equal(result.aborted, true);
});

test("createBtwPromptResultTracker: ignores failed post-success threshold compaction", () => {
  const tracker = createBtwPromptResultTracker();
  const validMsg = makeAssistantMessage({
    content: [{ type: "text", text: "Done!" }],
    stopReason: "stop",
  });

  tracker.onEvent({ type: "turn_end", message: validMsg, toolResults: [] } as AgentSessionEvent);
  tracker.onEvent({
    type: "compaction_end",
    reason: "threshold",
    result: undefined,
    aborted: false,
    willRetry: false,
    errorMessage: "Background compaction failed",
  } as AgentSessionEvent);

  const result = tracker.resolve();
  assert.equal(result.aborted, false);
  assert.equal(result.errorMessage, undefined);
  assert.equal(result.response, validMsg);
});

test("createBtwPromptResultTracker: deduplicates identical retry error and handles zero-event prompt", () => {
  const retryTracker = createBtwPromptResultTracker();
  const failedMsg = makeAssistantMessage({
    content: [],
    stopReason: "error",
    errorMessage: "429 Too Many Requests",
  });
  retryTracker.onEvent({ type: "turn_end", message: failedMsg, toolResults: [] } as AgentSessionEvent);
  retryTracker.onEvent({
    type: "auto_retry_end",
    success: false,
    attempt: 3,
    finalError: "429 Too Many Requests",
  } as AgentSessionEvent);
  assert.equal(retryTracker.resolve().errorMessage, "429 Too Many Requests");

  const emptyTracker = createBtwPromptResultTracker();
  const emptyResult = emptyTracker.resolve();
  assert.equal(emptyResult.response, null);
  assert.equal(emptyResult.aborted, false);
  assert.equal(emptyResult.errorMessage, "BTW request finished without a response.");
});

test("buildScopedBtwContextMessages: scopes long history to latest pi-agy-compaction summary and keeps post-checkpoint turn", () => {
  const entries: SessionEntry[] = [
    makeUserEntry("u1", null, "Very old question 1", 1000),
    makeAssistantEntry("a1", "u1", [{ type: "text", text: "Very old answer 1" }], 1100),
    makeUserEntry("u2", "a1", "Triggering request right before checkpoint", 2000),
    makeAgyCompactionEntry("c1", "u2", "<summary>\n## Summary\nRecent task state.\n</summary>", 3000),
    makeAssistantEntry(
      "a2",
      "c1",
      [{ type: "toolCall", id: "call-after-1", name: "read", arguments: { path: "README.md" } }],
      3100,
      "toolUse",
    ),
    makeToolResultEntry("tr2", "a2", "call-after-1", "read", "file contents", 3200),
    {
      type: "custom_message",
      id: "btw1",
      parentId: "tr2",
      timestamp: new Date(3250).toISOString(),
      customType: "btw-note",
      content: "visible btw note should be filtered",
      display: true,
    } as SessionEntry,
    makeAssistantEntry("a3", "btw1", [{ type: "text", text: "Finished the task." }], 3300, "stop"),
  ];

  const messages = buildScopedBtwContextMessages(entries, "a3");
  assert.equal(messages.length, 4);
  assert.equal(messages[0]?.role, "user");
  const summaryText = (messages[0] as { content: Array<{ text: string }> }).content[0]?.text ?? "";
  assert.match(summaryText, /<summary>\n## Summary\nRecent task state\.\n<\/summary>/);
  assert.doesNotMatch(summaryText, /<summary>[\s\S]*<summary>/);
  assert.doesNotMatch(summaryText, /Very old question 1/);
  assert.equal(messages[1]?.role, "assistant");
  assert.equal(messages[2]?.role, "toolResult");
  assert.equal(messages[3]?.role, "assistant");
});

test("buildScopedBtwContextMessages: drops orphaned toolResult whose toolCall happened before checkpoint", () => {
  const entries: SessionEntry[] = [
    makeUserEntry("u1", null, "Old turn", 1000),
    makeAssistantEntry(
      "a1",
      "u1",
      [{ type: "toolCall", id: "call-before", name: "bash", arguments: { command: "ls" } }],
      1100,
      "toolUse",
    ),
    makeAgyCompactionEntry("c1", "a1", "Compacted before toolResult landed", 2000),
    makeToolResultEntry("tr-orphan", "c1", "call-before", "bash", "orphan output", 2100),
    makeAssistantEntry(
      "a2",
      "tr-orphan",
      [{ type: "toolCall", id: "call-after", name: "read", arguments: { path: "a.ts" } }],
      2200,
      "toolUse",
    ),
    makeToolResultEntry("tr-valid", "a2", "call-after", "read", "valid output", 2300),
    makeAssistantEntry("a3", "tr-valid", [{ type: "text", text: "All good" }], 2400, "stop"),
  ];

  const messages = buildScopedBtwContextMessages(entries, "a3");
  assert.deepEqual(
    messages.map((m) => m.role),
    ["user", "assistant", "toolResult", "assistant"],
  );
  assert.equal((messages[2] as { toolCallId: string }).toolCallId, "call-after");
});

test("buildScopedBtwContextMessages: falls back to standard buildSessionContext when native compaction is newer or no summary exists", () => {
  const withNewerNativeCompaction: SessionEntry[] = [
    makeUserEntry("u1", null, "Old", 1000),
    makeAgyCompactionEntry("c1", "u1", "Older agy summary", 2000),
    makeUserEntry("u2", "c1", "Middle", 2500),
    {
      type: "compaction",
      id: "nc1",
      parentId: "u2",
      timestamp: new Date(3000).toISOString(),
      summary: "Newer Pi native summary",
      firstKeptEntryId: "u2",
      tokensBefore: 100_000,
    } as SessionEntry,
    makeAssistantEntry("a2", "nc1", [{ type: "text", text: "After native" }], 3500, "stop"),
  ];

  const nativeMessages = buildScopedBtwContextMessages(withNewerNativeCompaction, "a2");
  assert.equal((nativeMessages[0] as { role: string }).role, "compactionSummary");
  assert.equal((nativeMessages[0] as unknown as { summary: string }).summary, "Newer Pi native summary");

  const withoutSummary: SessionEntry[] = [
    makeUserEntry("u1", null, "Keep me", 1000),
    makeAgyCompactionEntry("c1", "u1", undefined, 2000),
    makeAssistantEntry("a1", "c1", [{ type: "text", text: "Reply" }], 2500, "stop"),
  ];
  const fallbackMessages = buildScopedBtwContextMessages(withoutSummary, "a1");
  assert.deepEqual(
    fallbackMessages.map((m) => m.role),
    ["user", "assistant"],
  );
});

test("buildScopedBtwContextMessages: ignores pi-agy-compaction on inactive sibling branches and handles compaction at leaf", () => {
  const branched: SessionEntry[] = [
    makeUserEntry("u1", null, "Root prompt", 1000),
    makeAgyCompactionEntry("c-other", "u1", "Other branch summary", 2000),
    makeAssistantEntry("a-active", "u1", [{ type: "text", text: "Active branch reply" }], 2500, "stop"),
  ];

  const activeMessages = buildScopedBtwContextMessages(branched, "a-active");
  assert.deepEqual(
    activeMessages.map((m) => m.role),
    ["user", "assistant"],
  );

  const leafCompaction: SessionEntry[] = [
    makeUserEntry("u1", null, "Old prompt", 1000),
    makeAgyCompactionEntry("c-leaf", "u1", "Leaf checkpoint summary", 2000),
  ];
  const leafMessages = buildScopedBtwContextMessages(leafCompaction, "c-leaf");
  assert.equal(leafMessages.length, 1);
  assert.equal(leafMessages[0]?.role, "user");
  assert.match(
    (leafMessages[0] as { content: Array<{ text: string }> }).content[0]?.text ?? "",
    /Leaf checkpoint summary/,
  );
});

test("streamAntigravity on /btw (contextual + tangent) never double-slices pre-scoped BTW history or leaks main-branch /goal across follow-up turns", async () => {
  // Build a realistic main-session branch: 6 pre-checkpoint turns + pi-agy-compaction + post-checkpoint work + active /goal
  const entries: SessionEntry[] = [];
  let parentId: string | null = null;
  for (let i = 1; i <= 6; i++) {
    const uId = `u-old-${i}`;
    const aId = `a-old-${i}`;
    entries.push(makeUserEntry(uId, parentId, `Old pre-checkpoint user turn ${i}`, i * 1000));
    entries.push(
      makeAssistantEntry(aId, uId, [{ type: "text", text: `Old pre-checkpoint assistant turn ${i}` }], i * 1000 + 500),
    );
    parentId = aId;
  }
  entries.push({
    type: "custom",
    id: "goal-1",
    parentId,
    timestamp: new Date(6_800).toISOString(),
    customType: AGY_GOAL_STATE_ENTRY,
    data: {
      version: 1,
      kind: "active",
      sessionId: "sess-main-1",
      request: "Ship long-running main-session goal without stopping",
      startedAt: 6_800,
      continuations: 1,
    },
  } as SessionEntry);
  entries.push(
    makeAgyCompactionEntry("c-main", "goal-1", "Checkpoint before fb471b3 and ac5acdd", 7_000),
    makeUserEntry("u-post-1", "c-main", "Ship prod and dev weather dll", 8_000),
    makeAssistantEntry(
      "a-post-1",
      "u-post-1",
      [{ type: "text", text: "Cherry-picked fb471b3 and ac5acdd to lani-shield/main and published." }],
      8_500,
    ),
  );

  const isolatedPrompts: string[] = [];
  const mainRuntime = createAntigravityRuntime(async () => {
    throw new Error("main runtime must not run on /btw sideRequest");
  });
  const makeIsolated = () =>
    createAntigravityRuntime(async (request) => {
      isolatedPrompts.push(request.prompt);
      const resActivity = {
        type: "result" as const,
        status: "SUCCESS" as const,
        response: "BTW reply",
      };
      request.onActivity?.(resActivity);
      return {
        conversationId: "conv-btw-isolated",
        status: "SUCCESS",
        response: "BTW reply",
        finished: true,
        activities: [resActivity],
      };
    });
  const mainService = mainRuntime.runSync(AntigravityRuntime);

  try {
    const streamFn = streamAntigravity(
      mainRuntime,
      mainService,
      new AgyReplayStore(),
      new AgyPiBridge("unused"),
      undefined,
      undefined,
      () => true,
      undefined,
      makeIsolated,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => entries,
    );

    const neonModel = {
      id: "gemini-4-neon",
      name: "Gemini Neon",
      api: "antigravity-stream-json",
      provider: "antigravity",
      baseUrl: "agy://local-stream-json",
      reasoning: true,
      input: ["text", "image"],
      cost: pricingForModel("gemini-4-neon"),
      contextWindow: 512_000,
      maxTokens: 64_000,
    } as Model<string>;

    // 1. Contextual /btw Turn 2 (with cloned message objects matching Pi 1.12.0 prepareRequest!)
    const seeded = JSON.parse(JSON.stringify(buildScopedBtwContextMessages(entries, "a-post-1")));
    const btwTurn1Q = {
      role: "user" as const,
      content: [{ type: "text" as const, text: "cho minh hoi da co tu dong check commit prod-safe chua?" }],
      timestamp: 9_000,
    };
    const btwTurn1A = makeAssistantMessage({
      provider: "antigravity",
      model: "gemini-4-neon",
      api: "antigravity-stream-json",
      content: [
        {
          type: "text",
          text: "Co roi tren lani-shield. Neu ban muon mo rong cho lani-server / lani-client, minh co the thiet ke ngay.",
        },
      ],
      timestamp: 9_500,
    });
    const btwTurn2Q = {
      role: "user" as const,
      content: [{ type: "text" as const, text: "lieu mo rong nhu vay toc do lam viec co nhanh va hieu qua hon?" }],
      timestamp: 10_000,
    };

    const resContextual = await streamFn(
      neonModel,
      {
        messages: [
          {
            role: "system",
            content: "You are having an aside conversation with the user, separate from their main working session.",
            timestamp: 0,
          },
          ...seeded,
          btwTurn1Q,
          btwTurn1A,
          btwTurn2Q,
        ],
      } as unknown as Parameters<typeof streamFn>[1],
    ).result();

    assert.equal(resContextual.stopReason, "stop");
    assert.equal(isolatedPrompts.length, 1);
    const contextualPrompt = isolatedPrompts[0]!;
    assert.match(contextualPrompt, /Checkpoint before fb471b3 and ac5acdd/);
    assert.match(contextualPrompt, /Cherry-picked fb471b3 and ac5acdd/);
    assert.match(contextualPrompt, /Neu ban muon mo rong cho lani-server/);
    assert.match(contextualPrompt, /lieu mo rong nhu vay toc do lam viec/);
    assert.doesNotMatch(contextualPrompt, /Ship long-running main-session goal/);

    // 2. Contextless /btw:tangent Turn 2: must keep Turn 1 Q&A and never inject main-branch summary or /goal
    const resTangent = await streamFn(
      neonModel,
      {
        messages: [
          {
            role: "system",
            content: "You are having an aside conversation with the user in a contextless tangent thread.",
            timestamp: 0,
          },
          btwTurn1Q,
          btwTurn1A,
          btwTurn2Q,
        ],
      } as unknown as Parameters<typeof streamFn>[1],
    ).result();

    assert.equal(resTangent.stopReason, "stop");
    assert.equal(isolatedPrompts.length, 2);
    const tangentPrompt = isolatedPrompts[1]!;
    assert.match(tangentPrompt, /cho minh hoi da co tu dong check/);
    assert.match(tangentPrompt, /Neu ban muon mo rong cho lani-server/);
    assert.doesNotMatch(tangentPrompt, /Checkpoint before fb471b3/);
    assert.doesNotMatch(tangentPrompt, /Ship long-running main-session goal/);
  } finally {
    await mainRuntime.dispose();
  }
});

test("piHistoryBootstrap handles Pi 1.12.0 cloned messages across native compaction (with firstKeptEntryId) + newer pi-agy-compaction", () => {
  const entries: SessionEntry[] = [
    makeUserEntry("u0", null, "Ancient dropped user turn", 1_000),
    makeAssistantEntry("a0", "u0", [{ type: "text", text: "Ancient dropped assistant turn" }], 1_500),
    makeUserEntry("u1-kept", "a0", "Kept turn across native compaction", 2_000),
    makeAssistantEntry("a1-kept", "u1-kept", [{ type: "text", text: "Kept reply across native compaction" }], 2_500),
    {
      type: "compaction",
      id: "nc1",
      parentId: "a1-kept",
      timestamp: new Date(3_000).toISOString(),
      summary: "Old Dec 28 native Pi summary",
      firstKeptEntryId: "u1-kept",
      tokensBefore: 180_000,
    } as SessionEntry,
    makeUserEntry("u2-mid", "nc1", "Middle turn before agy checkpoint", 4_000),
    makeAssistantEntry("a2-mid", "u2-mid", [{ type: "text", text: "Middle reply before agy checkpoint" }], 4_500),
    makeAgyCompactionEntry("c-agy", "a2-mid", "Fresh Dec 30 agy checkpoint summary", 5_000),
    makeUserEntry("u3-post", "c-agy", "Post-checkpoint turn fb471b3", 6_000),
    makeAssistantEntry("a3-post", "u3-post", [{ type: "text", text: "Post-checkpoint reply ac5acdd" }], 6_500),
    makeUserEntry("u4-now", "a3-post", "Current main-session question", 7_000),
  ];

  // Deep-clone projected messages so `indexOf(entry.message)` is -1 for every entry (just like Pi 1.12.0!)
  const projectedRaw = buildSessionContext(entries, "u4-now").messages;
  const clonedMessages = JSON.parse(JSON.stringify(projectedRaw)).map((m: Record<string, unknown>) =>
    m.role === "compactionSummary"
      ? {
          role: "user",
          content: [
            {
              type: "text",
              text: `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${m.summary}\n</summary>`,
            },
          ],
          timestamp: m.timestamp,
        }
      : m,
  );

  const restored = piHistoryBootstrap(
    { messages: clonedMessages } as unknown as Parameters<typeof piHistoryBootstrap>[0],
    0,
    entries,
  );
  assert.ok(restored);
  assert.match(restored, /Fresh Dec 30 agy checkpoint summary/);
  assert.match(restored, /Post-checkpoint turn fb471b3/);
  assert.match(restored, /Post-checkpoint reply ac5acdd/);
  assert.doesNotMatch(restored, /Old Dec 28 native Pi summary/);
  assert.doesNotMatch(restored, /Kept turn across native compaction/);
  assert.doesNotMatch(restored, /Middle turn before agy checkpoint/);

  // Idempotence guard: even if pre-scoped BTW messages are passed WITH `entries`, post-checkpoint messages survive!
  const preScopedCloned = JSON.parse(JSON.stringify(buildScopedBtwContextMessages(entries, "u4-now")));
  const restoredPreScoped = piHistoryBootstrap(
    { messages: preScopedCloned } as unknown as Parameters<typeof piHistoryBootstrap>[0],
    0,
    entries,
  );
  assert.ok(restoredPreScoped);
  assert.match(restoredPreScoped, /Fresh Dec 30 agy checkpoint summary/);
  assert.match(restoredPreScoped, /Post-checkpoint turn fb471b3/);
  assert.match(restoredPreScoped, /Post-checkpoint reply ac5acdd/);
});

test("agy 1.6.6: classifyAgyErrorMessage adds /agy-login hint for unauthenticated headless errors and RECOMMENDED_AGY_VERSION is 1.6.6", () => {
  assert.equal(RECOMMENDED_AGY_VERSION, "1.6.6");
  assert.match(
    classifyAgyErrorMessage("Error: not signed in. Run agy login or agy and retry."),
    /Run \/agy-login to sign in again\.$/,
  );
  assert.match(
    classifyAgyErrorMessage("Authentication failed: please run agy login and retry"),
    /Run \/agy-login to sign in again\.$/,
  );
});
