import assert from "node:assert/strict";
import { test } from "node:test";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { isModelUsingSubscription, toProviderModel } from "../index.ts";
import {
  AGY_MODEL_INPUT_LIMITS,
  ALL_FALLBACK_MODELS,
  resolveOtherPiModelConsult,
} from "../lib/models.ts";
import {
  PI_BRIDGE_ROUTING_NOTES,
  piSystemInstructionsPrompt,
  piToolsAgentPrompt,
  stripPiToolInventory,
} from "../lib/prompt.ts";
import { classifyAgyErrorMessage } from "../src/provider.ts";

test("Pi 1.9.0: toProviderModel labels and ranks orchestrator models without penalizing direct models", () => {
  const orch = toProviderModel({
    id: "gemini-pro-orchestrator-neon",
    name: "Orchestrator (Neon)",
    supportedEfforts: [],
  });
  assert.equal(orch.label, "orchestrator");
  assert.equal(orch.rank, 1);

  const orchDefault = toProviderModel({
    id: "gemini-pro-orchestrator",
    name: "Orchestrator (Carbon)",
    supportedEfforts: [],
  });
  assert.equal(orchDefault.label, "orchestrator");
  assert.equal(orchDefault.rank, 1);

  // Direct models must stay at default rank (unset / 0) so cross-provider search never penalizes them.
  const neon = toProviderModel({
    id: "gemini-4-neon",
    name: "Gemini 4 Neon",
    supportedEfforts: ["high", "xhigh", "medium", "low"],
    defaultEffort: "high",
  });
  assert.equal(neon.rank, undefined);
  assert.equal(neon.label, undefined);

  const opus = toProviderModel({
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    supportedEfforts: ["low", "medium", "high"],
    defaultEffort: "low",
  });
  assert.equal(opus.rank, undefined);
  assert.equal(opus.label, undefined);
});

test("Pi 1.9.0: preserves <codemode> system prompt section and routes it to pi__codemode with api()", () => {
  const pi19Prompt = [
    "<tools>",
    "- read: Read file contents",
    "- bash: Execute bash commands",
    "- codemode: Run JS scripts",
    "",
    "Additional tools may be available.",
    "</tools>",
    "",
    "<codemode>",
    "Call await api(...) before first use to inspect tool and MCP namespaces.",
    "- github: GitHub API tools",
    "</codemode>",
  ].join("\n");

  const stripped = stripPiToolInventory(pi19Prompt);
  assert.doesNotMatch(stripped, /<tools>/);
  assert.match(stripped, /<codemode>[\s\S]*await api\(\.\.\.\)[\s\S]*<\/codemode>/);

  const relayed = piSystemInstructionsPrompt(pi19Prompt);
  assert.match(relayed, /<codemode>/);
  assert.match(relayed, /pi__codemode/);
  assert.match(relayed, /await api\(\.\.\.\)/);

  assert.match(PI_BRIDGE_ROUTING_NOTES, /<codemode>/);
  assert.match(PI_BRIDGE_ROUTING_NOTES, /await api\(\.\.\.\)/);

  const agentPrompt = piToolsAgentPrompt("pi-test123");
  assert.match(agentPrompt, /<codemode>/);
  assert.match(agentPrompt, /await api\(\.\.\.\)/);
});

test("google-ai-ultra alignment 1: classifyAgyErrorMessage makes quota exhaustion fail-fast in Pi retry and hints Ultra fallback / login", () => {
  // Quota exhaustion with HTTP 429 or ResourceExhausted must NOT be retried by Pi!
  const quotaMsg = classifyAgyErrorMessage("429 ResourceExhausted: Individual quota reached", {
    ultraFallbackModel: "google-ai-ultra/gemini-4-neon",
  });
  assert.equal(
    isRetryableAssistantError({ stopReason: "error", errorMessage: quotaMsg }),
    false,
    `Expected fail-fast non-retryable quota message, got: ${quotaMsg}`,
  );
  assert.match(quotaMsg, /\/agy-usage/);
  assert.match(quotaMsg, /google-ai-ultra\/gemini-4-neon/);

  const usageLimitMsg = classifyAgyErrorMessage("Usage Limit Reached (429)", {});
  assert.equal(
    isRetryableAssistantError({ stopReason: "error", errorMessage: usageLimitMsg }),
    false,
  );
  assert.match(usageLimitMsg, /\/agy-usage/);
  assert.doesNotMatch(usageLimitMsg, /google-ai-ultra/);

  // Auth errors remind user to run /agy-login without tripping retry.
  const authMsg = classifyAgyErrorMessage("HTTP 401 UNAUTHENTICATED: session expired");
  assert.equal(isRetryableAssistantError({ stopReason: "error", errorMessage: authMsg }), false);
  assert.match(authMsg, /\/agy-login/);

  // Context overflow preserves Pi auto-compaction trigger.
  const overflowMsg = classifyAgyErrorMessage("Request exceeds context window limit (210000 tokens)");
  assert.match(overflowMsg, /^context_length_exceeded:/);

  // Transient 429 / capacity limits stay retryable!
  const transientMsg = classifyAgyErrorMessage("429 Too Many Requests: No capacity available");
  assert.equal(isRetryableAssistantError({ stopReason: "error", errorMessage: transientMsg }), true);
  assert.equal(transientMsg, "429 Too Many Requests: No capacity available");
});

test("google-ai-ultra alignment 2: /m avoids bare ID collision with antigravity and supports provider/model:effort", () => {
  const otherModels = [
    { provider: "google-ai-ultra", id: "gemini-4-neon", name: "Gemini 4 Neon" },
    { provider: "google-ai-ultra", id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
    { provider: "google-ai-ultra", id: "gemini-3.5-flash-lite", name: "Gemini 3.5 Flash-Lite" },
    { provider: "ollama", id: "llama3:8b", name: "Llama 3 8B" },
  ];

  // Bare ID that also exists on antigravity must NOT be hijacked by google-ai-ultra!
  assert.equal(
    resolveOtherPiModelConsult("gemini-4-neon review diff", ALL_FALLBACK_MODELS, otherModels),
    undefined,
  );
  assert.equal(
    resolveOtherPiModelConsult("gemini-4-hydrogen", ALL_FALLBACK_MODELS, otherModels),
    undefined,
  );
  assert.equal(
    resolveOtherPiModelConsult("gemini-4-neon:high review diff", ALL_FALLBACK_MODELS, otherModels),
    undefined,
  );

  // Explicit provider/model routes cleanly to google-ai-ultra, with or without :effort!
  const explicit = resolveOtherPiModelConsult(
    "google-ai-ultra/gemini-4-neon:high review this",
    ALL_FALLBACK_MODELS,
    otherModels,
  );
  assert.ok(explicit);
  assert.equal(explicit.model.provider, "google-ai-ultra");
  assert.equal(explicit.model.id, "gemini-4-neon");
  assert.equal(explicit.thinkingLevel, "high");
  assert.equal(explicit.prompt, "review this");

  // Numeric effort shorthand works too (:4 -> xhigh, :1 -> low)
  const numericEffort = resolveOtherPiModelConsult(
    "google-ai-ultra/gemini-4-hydrogen:4 check bug",
    ALL_FALLBACK_MODELS,
    otherModels,
  );
  assert.ok(numericEffort);
  assert.equal(numericEffort.thinkingLevel, "xhigh");
  assert.equal(numericEffort.prompt, "check bug");

  // Non-colliding bare ID (e.g. gemini-3.5-flash-lite) still works directly, with optional :effort!
  const nonColliding = resolveOtherPiModelConsult(
    "gemini-3.5-flash-lite:low summarize",
    ALL_FALLBACK_MODELS,
    otherModels,
  );
  assert.ok(nonColliding);
  assert.equal(nonColliding.model.provider, "google-ai-ultra");
  assert.equal(nonColliding.model.id, "gemini-3.5-flash-lite");
  assert.equal(nonColliding.thinkingLevel, "low");
  assert.equal(nonColliding.prompt, "summarize");

  // Non-thinking colon tag like ollama/llama3:8b is preserved intact!
  const colonTag = resolveOtherPiModelConsult(
    "ollama/llama3:8b hello",
    ALL_FALLBACK_MODELS,
    otherModels,
  );
  assert.ok(colonTag);
  assert.equal(colonTag.model.id, "llama3:8b");
  assert.equal(colonTag.thinkingLevel, undefined);
  assert.equal(colonTag.prompt, "hello");
});

test("google-ai-ultra alignment 3: toProviderModel declares standard image inputLimits for Pi auto-resize", () => {
  const neon = toProviderModel({
    id: "gemini-4-neon",
    name: "Gemini 4 Neon",
    supportedEfforts: ["high", "xhigh", "medium", "low"],
  });
  assert.deepEqual(neon.inputLimits, AGY_MODEL_INPUT_LIMITS);
  assert.equal(neon.inputLimits?.images?.resize?.maxWidth, 2000);
  assert.equal(neon.inputLimits?.images?.resize?.maxHeight, 2000);
  assert.equal(neon.inputLimits?.images?.resize?.maxBytes, 4_718_592);
  assert.equal(neon.inputLimits?.images?.resize?.jpegQuality, 80);
});

test("google-ai-ultra alignment 4: isModelUsingSubscription reflects OAuth subscription models for footer (sub) badge", () => {
  const ultraModel = { provider: "google-ai-ultra", id: "gemini-4-neon" };
  const agyModel = { provider: "antigravity", id: "gemini-4-neon" };
  const kimiModel = { provider: "kimi-coding", id: "kimi-k2" };

  const registry = {
    isUsingOAuth: (m: { provider: string }) => m.provider === "google-ai-ultra",
  };

  assert.equal(isModelUsingSubscription(ultraModel, registry), true);
  assert.equal(isModelUsingSubscription(agyModel, registry), false);
  assert.equal(isModelUsingSubscription(kimiModel, registry), true);
  assert.equal(isModelUsingSubscription(undefined, registry), false);
});
