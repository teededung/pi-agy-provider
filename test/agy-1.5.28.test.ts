import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import {
  AcpTurnNormalizer,
  AgyAcpClient,
  type AcpChildProcess,
  type AcpSessionNotification,
} from "../lib/agy-acp-client.ts";
import { AgyAcpDriverSession } from "../lib/agy-acp-driver.ts";
import {
  parseAgyLoginStatusOutput,
  RECOMMENDED_AGY_VERSION,
  supportsAgyLoginSubcommand,
  supportsAgyPerTurnFork,
} from "../lib/agy-diagnostics.ts";
import {
  AGY_CONVERSATION_STATE_ENTRY,
  forkableTreeAgyConversation,
  parsePersistedAgyState,
  restorableTreeAgyConversation,
} from "../lib/conversation-state.ts";
import type { AgyTurnOutcome } from "../lib/reducer.ts";
import {
  formatAgyUsageReport,
  parseAgyUsageJson,
  readCachedAgyUsage,
  writeCachedAgyUsage,
} from "../lib/usage.ts";
import { classifyAgyErrorMessage } from "../src/provider.ts";
import { AgyUsagePickerView } from "../src/usage-ui.ts";

function makeFakeAcpScript(options: { version: string; rejectForkMessageId?: string }): string {
  const version = JSON.stringify(options.version);
  const rejectId = JSON.stringify(options.rejectForkMessageId ?? "");
  return `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const reply = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    reply({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "Antigravity ACP Server", version: ${version} },
        agentCapabilities: {
          sessionCapabilities: { resume: {}, close: {}, fork: {} },
          _meta: { antigravity: { systemPrompt: { append: true } } },
        },
      },
    });
    return;
  }
  if (req.method === "session/fork") {
    const forkMeta = req.params?._meta?.jetbrains?.air?.fork;
    const messageId = forkMeta?.messageId;
    if (${rejectId} && messageId === ${rejectId}) {
      reply({
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32602, message: "fork point message is not a message of this agent" },
      });
      return;
    }
    const suffix = messageId ? "mid-" + messageId : "tip";
    reply({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        sessionId: "forked-" + suffix,
        _echoMeta: req.params?._meta ?? null,
      },
    });
    return;
  }
  if (req.method === "session/close") {
    reply({ jsonrpc: "2.0", id: req.id, result: {} });
    return;
  }
  reply({ jsonrpc: "2.0", id: req.id, result: {} });
});
`;
}

test("agy 1.5.28: version gates and RECOMMENDED_AGY_VERSION", () => {
  assert.equal(RECOMMENDED_AGY_VERSION, "1.5.30");
  assert.equal(supportsAgyPerTurnFork("1.5.27"), false);
  assert.equal(supportsAgyPerTurnFork("1.5.28"), true);
  assert.equal(supportsAgyPerTurnFork("1.6.0"), true);
  assert.equal(supportsAgyLoginSubcommand("1.5.27"), false);
  assert.equal(supportsAgyLoginSubcommand("1.5.28"), true);
});

test("agy 1.5.28: AcpTurnNormalizer captures messageId and AgyAcpClient.forkSession sends _meta.jetbrains.air.fork", async (t) => {
  // 1. AcpTurnNormalizer records latest step-keyed messageId from thought & message chunks.
  const outcome: AgyTurnOutcome = {
    conversationId: "conv-1",
    status: "UNKNOWN",
    response: "",
    finished: false,
    activities: [],
  };
  const normalizer = new AcpTurnNormalizer(outcome);
  normalizer.consumeUpdate({
    sessionId: "conv-1",
    update: {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "thinking" },
      messageId: "step-3",
    },
  } as AcpSessionNotification);
  assert.equal(outcome.lastMessageId, "step-3");

  normalizer.consumeUpdate({
    sessionId: "conv-1",
    update: {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "final answer" },
      messageId: "step-5",
    },
  } as AcpSessionNotification);
  assert.equal(outcome.lastMessageId, "step-5");

  // 2. AgyAcpClient.forkSession sends _meta.jetbrains.air.fork.messageId (and merges with _meta.antigravity).
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-1528-client-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const scriptPath = path.join(dir, "fake-acp.cjs");
  await writeFile(scriptPath, makeFakeAcpScript({ version: "1.5.28", rejectForkMessageId: "step-bad" }), "utf8");

  const child = spawn(process.execPath, [scriptPath], {
    cwd: dir,
    stdio: ["pipe", "pipe", "pipe"],
  }) as AcpChildProcess;
  const client = new AgyAcpClient(child);
  t.after(() => {
    child.stdin.end();
    child.kill("SIGKILL");
  });

  const midFork = await client.forkSession({
    sessionId: "conv-1",
    cwd: dir,
    forkMessageId: "step-5",
    systemPromptAppend: "extra",
  });
  assert.equal(midFork.sessionId, "forked-mid-step-5");

  const tipFork = await client.forkSession({
    sessionId: "conv-1",
    cwd: dir,
  });
  assert.equal(tipFork.sessionId, "forked-tip");

  await assert.rejects(
    () => client.forkSession({ sessionId: "conv-1", cwd: dir, forkMessageId: "step-bad" }),
    /-32602|fork point message/,
  );
});

test("agy 1.5.28: AgyAcpDriverSession gates mid-branch forkMessageId on >= 1.5.28 and falls back cleanly on 1.5.27", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-1528-driver-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script28 = path.join(dir, "fake-1528.cjs");
  const script27 = path.join(dir, "fake-1527.cjs");
  await writeFile(script28, makeFakeAcpScript({ version: "1.5.28" }), "utf8");
  await writeFile(script27, makeFakeAcpScript({ version: "1.5.27" }), "utf8");

  // On agy 1.5.28, mid-branch forkMessageId succeeds and returns the forked sessionId.
  const spawnScript = (script: string) =>
    ((_cmd: string, _args?: readonly string[], opts?: any) =>
      spawn(process.execPath, [script], {
        cwd: opts?.cwd ?? dir,
        stdio: ["pipe", "pipe", "pipe"],
        detached: opts?.detached,
      })) as unknown as typeof spawn;

  const driver28 = new AgyAcpDriverSession();
  t.after(() => driver28.close("shutdown"));
  const forked28 = await driver28.forkSession({
    conversationId: "conv-1",
    cwd: dir,
    forkMessageId: "step-9",
    spawnOverride: spawnScript(script28),
    binaryVersionOverride: "1.5.28",
  });
  assert.equal(forked28, "forked-mid-step-9");

  // On agy 1.5.27, mid-branch forkMessageId MUST return undefined rather than silently forking the tip!
  const driver27 = new AgyAcpDriverSession();
  t.after(() => driver27.close("shutdown"));
  const forked27Mid = await driver27.forkSession({
    conversationId: "conv-1",
    cwd: dir,
    forkMessageId: "step-9",
    spawnOverride: spawnScript(script27),
    binaryVersionOverride: "1.5.27",
  });
  assert.equal(forked27Mid, undefined);

  // Tip fork (no forkMessageId) still works on 1.5.27.
  const forked27Tip = await driver27.forkSession({
    conversationId: "conv-1",
    cwd: dir,
    spawnOverride: spawnScript(script27),
    binaryVersionOverride: "1.5.27",
  });
  assert.equal(forked27Tip, "forked-tip");
});

test("agy 1.5.28: PersistedAgyConversation preserves lastMessageId and forkableTreeAgyConversation finds mid-branch fork points", () => {
  const parsed = parsePersistedAgyState({
    version: 1,
    kind: "conversation",
    sessionId: "sess-1",
    conversationId: "conv-main",
    cwd: "/repo",
    modelId: "gemini-4-neon",
    toolMode: "pi",
    bridgeServer: "pi-1",
    turns: 1,
    usage: { input_tokens: 100, output_tokens: 50 },
    contextTokens: 12000,
    lastMessageId: "step-7",
  });
  assert.ok(parsed && parsed.kind === "conversation");
  assert.equal(parsed.lastMessageId, "step-7");

  // Tree with 2 turns on conv-main:
  // u1 -> a1 -> s1 (lastMessageId: "step-7") -> u2 -> a2 -> s2 (lastMessageId: "step-15")
  const u1 = { id: "u1", parentId: null, type: "message", message: { role: "user", content: "hi" } };
  const a1 = {
    id: "a1",
    parentId: "u1",
    type: "message",
    message: { role: "assistant", provider: "antigravity", stopReason: "stop", content: [] },
  };
  const s1 = {
    id: "s1",
    parentId: "a1",
    type: "custom",
    customType: AGY_CONVERSATION_STATE_ENTRY,
    data: {
      version: 1,
      kind: "conversation",
      sessionId: "sess-1",
      conversationId: "conv-main",
      cwd: "/repo",
      modelId: "gemini-4-neon",
      toolMode: "pi",
      bridgeServer: "pi-1",
      turns: 1,
      usage: {},
      contextTokens: 12000,
      lastMessageId: "step-7",
    },
  };
  const u2 = { id: "u2", parentId: "s1", type: "message", message: { role: "user", content: "next" } };
  const a2 = {
    id: "a2",
    parentId: "u2",
    type: "message",
    message: { role: "assistant", provider: "antigravity", stopReason: "stop", content: [] },
  };
  const s2 = {
    id: "s2",
    parentId: "a2",
    type: "custom",
    customType: AGY_CONVERSATION_STATE_ENTRY,
    data: {
      version: 1,
      kind: "conversation",
      sessionId: "sess-1",
      conversationId: "conv-main",
      cwd: "/repo",
      modelId: "gemini-4-neon",
      toolMode: "pi",
      bridgeServer: "pi-1",
      turns: 2,
      usage: {},
      contextTokens: 24000,
      lastMessageId: "step-15",
    },
  };
  const allEntries = [u1, a1, s1, u2, a2, s2] as any[];

  // Rewinding in /tree to `a1` (where `s1` is hidden metadata directly below `a1`):
  // - Cannot restore in place because `u2/a2/s2` diverged afterwards.
  // - CAN mid-branch fork using `s1.lastMessageId === "step-7"`!
  const branchAtA1 = [u1, a1] as any[];
  assert.equal(
    restorableTreeAgyConversation(allEntries, branchAtA1, "sess-1", "/repo", "pi", "pi-1"),
    undefined,
  );
  const forkCandidate = forkableTreeAgyConversation(
    allEntries,
    branchAtA1,
    "sess-1",
    "/repo",
    "pi",
    "pi-1",
  );
  assert.ok(forkCandidate);
  assert.equal(forkCandidate.conversationId, "conv-main");
  assert.equal(forkCandidate.lastMessageId, "step-7");
  assert.equal(forkCandidate.contextTokens, 12000);

  // Also works when `branch` explicitly includes `s1`.
  const forkCandidateAtS1 = forkableTreeAgyConversation(
    allEntries,
    [u1, a1, s1] as any[],
    "sess-1",
    "/repo",
    "pi",
    "pi-1",
  );
  assert.ok(forkCandidateAtS1);
  assert.equal(forkCandidateAtS1.lastMessageId, "step-7");
});

test("agy 1.5.28: usage parser, cache, formatter, and UI handle omitted remaining_fraction cleanly", async (t) => {
  const payload = JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: 0.85,
                reset_time: "2026-12-10T17:19:23Z",
              },
              {
                id: "gemini-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                // omitted remaining_fraction & remaining_amount per agy 1.5.28!
                reset_time: "2026-12-13T04:16:05Z",
              },
            ],
          },
        ],
      },
    },
  });

  const report = parseAgyUsageJson(payload);
  assert.equal(report.groups[0]!.buckets.length, 2);
  const weekly = report.groups[0]!.buckets.find((b) => b.id === "gemini-weekly");
  assert.ok(weekly);
  assert.equal(weekly.remainingFraction, undefined);

  // Round-trip through disk cache preserves unavailable bucket.
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-1528-usage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cachePath = path.join(dir, "usage-cache.json");
  writeCachedAgyUsage(report, 1_700_000_000_000, cachePath);
  const cached = readCachedAgyUsage(cachePath);
  assert.ok(cached);
  assert.equal(cached.report.groups[0]!.buckets.length, 2);
  assert.equal(
    cached.report.groups[0]!.buckets.find((b) => b.id === "gemini-weekly")?.remainingFraction,
    undefined,
  );

  // Text formatter & TUI view render "quota info unavailable" (never NaN% or fake 0%).
  const now = new Date("2026-12-10T12:00:00Z");
  const text = formatAgyUsageReport(report, now);
  assert.match(text, /Weekly limit:.*quota info unavailable/);
  assert.doesNotMatch(text, /NaN%|0% left/);

  const mockTheme = {
    fg: (_color: string, s: string) => s,
    bg: (_color: string, s: string) => s,
    bold: (s: string) => s,
  } as any;
  const view = new AgyUsagePickerView(
    { requestRender: () => {} } as any,
    mockTheme,
    { report: { ...report, accountEmailChecked: true }, fetchedAt: now.getTime() },
    async () => report,
    () => {},
    { now: () => now.getTime() },
  );
  const rendered = view.render(96).join("\n");
  assert.match(rendered, /Weekly limit:.*quota info unavailable/);
  assert.doesNotMatch(rendered, /NaN%|0% left/);
  view.dispose();
});

test("agy 1.5.28: classifyAgyErrorMessage fails fast on NON_RETRYABLE_QUOTA_EXCEEDED and parseAgyLoginStatusOutput parses login --status", () => {
  const errMsg = classifyAgyErrorMessage("429 NON_RETRYABLE_QUOTA_EXCEEDED: rate limit reached", {
    ultraFallbackModel: "google-ai-ultra/gemini-4-neon",
  });
  assert.equal(isRetryableAssistantError({ stopReason: "error", errorMessage: errMsg }), false);
  assert.match(errMsg, /google-ai-ultra\/gemini-4-neon/);

  const signedIn = parseAgyLoginStatusOutput(
    "Signed in as alice@example.com (Google OAuth).\n",
    "",
    0,
  );
  assert.equal(signedIn.signedIn, true);
  assert.equal(signedIn.email, "alice@example.com");
  assert.equal(signedIn.method, "Google OAuth");

  const signedOut = parseAgyLoginStatusOutput("Not signed in.\n", "", 1);
  assert.equal(signedOut.signedIn, false);
  assert.equal(signedOut.email, undefined);
});
