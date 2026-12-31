import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { AssistantMessage, Model, TranscriptContext } from "@earendil-works/pi-ai";
import { formatAgyDoctorReport, RECOMMENDED_AGY_VERSION } from "../lib/agy-diagnostics.ts";
import { AgyPiBridge, resolveBridgeResultsFromContext, selectBridgedTools } from "../lib/bridge.ts";
import { AgyReplayStore } from "../lib/replay.ts";
import { AgyTurnController } from "../lib/turn.ts";
import {
  extractReferencedPromptImages,
  extractReferencedPromptMedia,
  streamAntigravity,
} from "../src/provider.ts";
import { AntigravityRuntime, createAntigravityRuntime } from "../src/runtime.ts";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const FAKE_PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n", "ascii");

const TEST_MODEL = {
  id: "gemini-4-neon",
  name: "Gemini Neon",
  api: "antigravity-cli",
  provider: "antigravity",
  baseUrl: "",
  reasoning: true,
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 512_000,
  maxTokens: 64_000,
} as unknown as Model<string>;

test("agy 1.6.3: RECOMMENDED_AGY_VERSION is 1.6.6", () => {
  assert.equal(RECOMMENDED_AGY_VERSION, "1.6.6");
});

test("agy 1.6.2-1.6.3: AgyPiBridge.isReadOnlyTool identifies parallel-safe read-only tools and AgyTurnController batches parallel bridge_calls while preserving deferred events", async () => {
  const bridge = new AgyPiBridge("pi-test163");
  bridge.setToolSource(() =>
    selectBridgedTools(
      [
        { name: "read", description: "Read", parameters: { type: "object", properties: {} } },
        { name: "grep", description: "Grep", parameters: { type: "object", properties: {} } },
        { name: "bash", description: "Bash", parameters: { type: "object", properties: {} } },
        {
          name: "custom_ro",
          description: "Custom RO",
          parameters: { type: "object", properties: {} },
          annotations: { readOnlyHint: true },
        } as any,
      ],
      ["read", "grep", "bash", "custom_ro"],
      "pi",
    ),
  );
  bridge.refreshTools();

  assert.equal(bridge.isReadOnlyTool("read"), true);
  assert.equal(bridge.isReadOnlyTool("grep"), true);
  assert.equal(bridge.isReadOnlyTool("custom_ro"), true);
  assert.equal(bridge.isReadOnlyTool("bash"), false);

  // Interleaved bridged MCP tool_start + usage must be deferred in exact order while
  // sibling bridge_calls arriving within the coalesce window are batched together.
  const controller = new AgyTurnController("parallel test");
  controller.push({ type: "bridge_call", id: "pi-bridge-1", name: "read", args: { path: "a.ts" } });
  controller.push({
    type: "tool_start",
    stepId: 1,
    name: "mcp_pi-test163_pi__read",
    args: { path: "a.ts" },
  });
  controller.push({ type: "usage", usage: { input_tokens: 100, output_tokens: 20 } });
  controller.push({ type: "bridge_call", id: "pi-bridge-2", name: "grep", args: { pattern: "foo" } });

  const first = await controller.next();
  assert.equal(first?.type, "bridge_call");

  // Schedule a 3rd sibling call 5ms later (simulating parallel loopback HTTP arrival).
  setTimeout(() => {
    controller.push({ type: "bridge_call", id: "pi-bridge-3", name: "read", args: { path: "b.ts" } });
  }, 5);

  const extras = await controller.collectParallelBridgeCalls({
    maxAdditional: 15,
    waitForMore: true,
    idleMs: 20,
    maxTotalMs: 60,
    canDeferActivity: (a) =>
      a.type === "usage" ||
      a.type === "tool_summary" ||
      (a.type === "tool_start" && a.name.startsWith("mcp_pi-test163_")),
  });

  assert.deepEqual(
    extras.map((c) => c.id),
    ["pi-bridge-2", "pi-bridge-3"],
  );

  // Deferred non-bridge activities must come back in exact original FIFO order.
  const d1 = await controller.next();
  const d2 = await controller.next();
  assert.equal(d1?.type, "tool_start");
  assert.equal(d2?.type, "usage");
});

test("agy 1.6.2-1.6.3: streamAntigravity emits parallel read-only bridge_calls in a single toolUse message and resolves all results together", async (t) => {
  const bridge = new AgyPiBridge("pi-par163");
  bridge.requireToken("tok-par163");
  bridge.setToolSource(() =>
    selectBridgedTools(
      [
        { name: "read", description: "Read", parameters: { type: "object", properties: {} } },
        { name: "grep", description: "Grep", parameters: { type: "object", properties: {} } },
        { name: "bash", description: "Bash", parameters: { type: "object", properties: {} } },
      ],
      ["read", "grep", "bash"],
      "pi",
    ),
  );
  bridge.refreshTools();
  await bridge.start();
  t.after(() => bridge.close());

  const replay = new AgyReplayStore();
  let mcpResponses: Array<Record<string, unknown>> = [];

  const runtime = createAntigravityRuntime(async (req) => {
    // Simulate agy 1.6.2 firing 3 parallel read-only MCP tool calls over loopback HTTP.
    const postTool = (name: string, args: Record<string, unknown>, id: number) =>
      fetch(bridge.url!, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-pi-bridge-token": "tok-par163",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      }).then((r) => r.json() as Promise<Record<string, unknown>>);

    mcpResponses = await Promise.all([
      postTool("pi__read", { path: "one.ts" }, 1),
      postTool("pi__grep", { pattern: "alpha" }, 2),
      postTool("pi__read", { path: "two.ts" }, 3),
    ]);

    req.onActivity?.({ type: "text", delta: "all three read in parallel" });
    req.onActivity?.({
      type: "result",
      status: "OK",
      response: "all three read in parallel",
      usage: undefined,
    });
    return {
      conversationId: "11111111-1111-4111-8111-111111111630",
      status: "SUCCESS",
      response: "all three read in parallel",
      activities: [],
      finished: true,
    };
  });
  t.after(() => runtime.dispose());

  const svc = runtime.runSync(AntigravityRuntime);
  bridge.setOnCall((call) => svc.pushBridgeCall(call));

  const seenBridgeActivities: string[] = [];
  const streamFn = streamAntigravity(
    runtime,
    svc,
    replay,
    bridge,
    undefined,
    undefined,
    () => true,
    (a) => {
      if (a.type === "bridge_call") seenBridgeActivities.push(a.id);
    },
    createAntigravityRuntime,
    () => undefined,
    () => ({ mode: "agent", agent: "pi-tools" }),
    () => "rev-1",
  );
  const ctx1: TranscriptContext = {
    messages: [{ role: "user", content: "read three files", timestamp: Date.now() }],
  };

  const s1 = streamFn(TEST_MODEL, ctx1);
  const msg1 = (await s1.result()) as AssistantMessage;
  assert.equal(msg1.stopReason, "toolUse");
  const toolCalls = msg1.content.filter((c) => c.type === "toolCall");
  assert.equal(
    toolCalls.length,
    3,
    `expected all 3 parallel bridge calls in 1 toolUse message, got ${toolCalls.length}`,
  );
  assert.equal(seenBridgeActivities.length, 3);

  // Pi executes all 3 toolCalls in parallel and passes all 3 toolResults back.
  const ctx2: TranscriptContext = {
    messages: [
      ...ctx1.messages,
      msg1,
      ...toolCalls.map((tc) => ({
        role: "toolResult" as const,
        toolCallId: tc.id,
        toolName: tc.name,
        content: [{ type: "text" as const, text: `result:${tc.name}:${JSON.stringify(tc.arguments)}` }],
        isError: false,
        timestamp: Date.now(),
      })),
    ],
  };
  const s2 = streamFn(TEST_MODEL, ctx2);
  const msg2 = (await s2.result()) as AssistantMessage;
  assert.equal(msg2.stopReason, "stop");
  assert.equal(mcpResponses.length, 3);
  assert.equal(resolveBridgeResultsFromContext(bridge, ctx2.messages), 0);
});

test("extractReferencedPromptImages and extractReferencedPromptMedia skip paths inside backtick and fenced code spans", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-agy-backtick-"));
  const imgA = path.join(dir, "a.png");
  const imgSpace = path.join(dir, "My Shot.png");
  const imgLive = path.join(dir, "live.png");
  const docA = path.join(dir, "spec.pdf");
  const docLive = path.join(dir, "attach.pdf");
  writeFileSync(imgA, TINY_PNG);
  writeFileSync(imgSpace, Buffer.concat([TINY_PNG, Buffer.from("s")]));
  writeFileSync(imgLive, Buffer.concat([TINY_PNG, Buffer.from("l")]));
  writeFileSync(docA, FAKE_PDF);
  writeFileSync(docLive, Buffer.concat([FAKE_PDF, Buffer.from("%live\n")]));

  try {
    const backtickOnlyText = [
      `Run \`cp ${imgA} "${imgSpace}"\` and check \`${docA}\``,
      `Unclosed \`"${imgSpace}"`,
      "```",
      imgA,
      docA,
      "```",
    ].join("\n");
    assert.deepEqual(extractReferencedPromptImages(backtickOnlyText, dir), []);
    assert.deepEqual(extractReferencedPromptMedia(backtickOnlyText, dir), []);

    // Mixed: backticked paths stay ignored while un-backticked paths still attach.
    const mixedText = `Compare \`${imgA}\` with ${imgLive} and \`${docA}\` with ${docLive}`;
    const imgs = extractReferencedPromptImages(mixedText, dir);
    const media = extractReferencedPromptMedia(mixedText, dir);
    assert.equal(imgs.length, 1);
    assert.equal(imgs[0]?.data, Buffer.concat([TINY_PNG, Buffer.from("l")]).toString("base64"));
    assert.equal(media.length, 1);
    assert.equal(media[0]?.kind, "pdf");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agy-doctor: formatAgyDoctorReport groups rows into clean aligned sections and shortens home paths", () => {
  const report = formatAgyDoctorReport(
    [
      {
        title: "CLI & Auth",
        rows: [
          { label: "binary", value: "/Users/alice/.local/bin/agy (1.6.5 · path · min 1.1.22)" },
          { label: "auth", value: "chicotoi004@gmail.com (Google OAuth)" },
        ],
      },
      {
        title: "Empty Section",
        rows: [],
      },
      {
        title: "Storage",
        rows: [
          { label: "db", value: "370 convs (2.47GB)" },
          { label: "WARN", value: "15 DBs use 32KB pages" },
        ],
      },
    ],
    { homeDir: "/Users/alice" },
  );

  assert.equal(
    report,
    [
      "Antigravity Doctor",
      "",
      "[CLI & Auth]",
      "  binary    ~/.local/bin/agy (1.6.5 · path · min 1.1.22)",
      "  auth      chicotoi004@gmail.com (Google OAuth)",
      "",
      "[Storage]",
      "  db        370 convs (2.47GB)",
      "  WARN      15 DBs use 32KB pages",
    ].join("\n"),
  );
});
