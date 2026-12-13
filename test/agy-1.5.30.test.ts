import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  AcpTurnNormalizer,
  AgyAcpClient,
  type AcpChildProcess,
  type AcpSessionNotification,
} from "../lib/agy-acp-client.ts";
import { AgyAcpDriverSession } from "../lib/agy-acp-driver.ts";
import { RECOMMENDED_AGY_VERSION } from "../lib/agy-diagnostics.ts";
import type { AgyTurnOutcome } from "../lib/reducer.ts";
import {
  formatAgyUsageReport,
  parseAgyUsageJson,
  readCachedAgyUsage,
  writeCachedAgyUsage,
} from "../lib/usage.ts";
import { AgyUsagePickerView } from "../src/usage-ui.ts";

function makeFakeAcp1530Script(options: {
  advertiseTurnUsage: boolean;
  emitTurnUsageOnUpdate?: boolean;
  omitPromptResponseUsage?: boolean;
}): string {
  const advertise = Boolean(options.advertiseTurnUsage);
  const emitTurnUsage = Boolean(options.emitTurnUsageOnUpdate);
  const omitPromptUsage = Boolean(options.omitPromptResponseUsage);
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
        agentInfo: { name: "Antigravity ACP Server", version: "1.5.30" },
        agentCapabilities: {
          sessionCapabilities: { resume: {}, close: {}, fork: {} },
          mcpCapabilities: { http: true },
          auth: { logout: {} },
          _meta: {
            antigravity: {
              tier: true,
              systemPrompt: { append: true },
              autoReview: true,
              ${advertise ? "turnUsage: true," : ""}
            },
          },
        },
      },
    });
    return;
  }
  if (req.method === "session/new") {
    reply({
      jsonrpc: "2.0",
      id: req.id,
      result: { sessionId: "conv-1530" },
    });
    return;
  }
  if (req.method === "session/prompt") {
    reply({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: req.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Hello from 1.5.30" },
          messageId: "step-2",
        },
      },
    });
    if (${emitTurnUsage}) {
      reply({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: req.params.sessionId,
          update: {
            sessionUpdate: "usage_update",
            used: 12345,
            size: 1000000,
            _meta: {
              antigravity: {
                turnUsage: {
                  inputTokens: 200,
                  outputTokens: 500,
                  cachedReadTokens: 11500,
                  cachedWriteTokens: 145,
                  thoughtTokens: 300,
                  totalTokens: 12345,
                },
              },
            },
          },
        },
      });
    }
    reply({
      jsonrpc: "2.0",
      id: req.id,
      result: ${
        omitPromptUsage
          ? '{ stopReason: "end_turn" }'
          : `{
              stopReason: "end_turn",
              usage: {
                inputTokens: 10,
                outputTokens: 20,
                cachedReadTokens: 0,
                cachedWriteTokens: 0,
                thoughtTokens: 0,
                totalTokens: 30,
              },
            }`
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

test("agy 1.5.30: RECOMMENDED_AGY_VERSION is 1.5.30", () => {
  assert.equal(RECOMMENDED_AGY_VERSION, "1.5.30");
});

test("agy 1.5.29-1.5.30: usage parser, disk cache, formatter, and UI support count-based remaining_amount and informational-only groups", async (t) => {
  const payload = JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Pro Quota",
            buckets: [
              {
                id: "pro-requests",
                name: "Daily Requests",
                window: "daily",
                remaining_amount: 42,
                reset_time: "2026-12-11T12:00:00Z",
              },
              {
                id: "pro-exhausted",
                name: "Burst Requests",
                window: "5h",
                remaining_amount: 0,
                reset_time: "2026-12-10T17:00:00Z",
              },
            ],
          },
          {
            name: "Google Workspace Pool",
            description:
              "Your organization shares a pooled Workspace quota. Individual quota meters are not shown.",
            buckets: [],
          },
        ],
      },
    },
  });

  const report = parseAgyUsageJson(payload);
  assert.equal(report.groups.length, 2);

  const daily = report.groups[0]!.buckets.find((b) => b.id === "pro-requests");
  const burst = report.groups[0]!.buckets.find((b) => b.id === "pro-exhausted");
  assert.ok(daily);
  assert.ok(burst);
  assert.equal(daily.remainingFraction, undefined);
  assert.equal(daily.remainingAmount, 42);
  assert.equal(burst.remainingAmount, 0);

  const infoGroup = report.groups[1]!;
  assert.equal(infoGroup.buckets.length, 0);
  assert.match(infoGroup.description ?? "", /pooled Workspace quota/);

  // Round-trip through disk cache preserves remainingAmount and informational-only groups.
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-1530-usage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cachePath = path.join(dir, "usage-cache.json");
  writeCachedAgyUsage(report, 1_700_000_000_000, cachePath);
  const cached = readCachedAgyUsage(cachePath);
  assert.ok(cached);
  assert.equal(
    cached.report.groups[0]!.buckets.find((b) => b.id === "pro-requests")?.remainingAmount,
    42,
  );
  assert.equal(
    cached.report.groups[0]!.buckets.find((b) => b.id === "pro-exhausted")?.remainingAmount,
    0,
  );
  assert.equal(cached.report.groups[1]!.buckets.length, 0);
  assert.match(cached.report.groups[1]!.description ?? "", /pooled Workspace quota/);

  // Text formatter renders "<N> remaining" and informational description cleanly.
  const now = new Date("2026-12-10T12:00:00Z");
  const text = formatAgyUsageReport(report, now);
  assert.match(text, /Daily Requests limit:\s*42 remaining/);
  assert.match(text, /5h limit:\s*0 remaining/);
  assert.doesNotMatch(text, /quota info unavailable/);
  assert.match(text, /Google Workspace Pool\n  Your organization shares a pooled Workspace quota/);

  // TUI view renders "<N> remaining" (with error styling for 0) and wrapped description for empty-bucket group.
  const styledCalls: Array<{ color: string; text: string }> = [];
  const mockTheme = {
    fg: (color: string, s: string) => {
      styledCalls.push({ color, text: s });
      return s;
    },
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
  const rendered = view.render(64).join("\n");
  assert.match(rendered, /Daily Requests limit:\s*42 remaining/);
  assert.match(rendered, /5h limit:\s*0 remaining/);
  assert.doesNotMatch(rendered, /quota info unavailable/);
  assert.match(rendered, /Google Workspace Pool/);
  assert.match(rendered, /pooled Workspace quota/);
  assert.match(rendered, /Individual quota meters are not shown\./);
  assert.ok(styledCalls.some((c) => c.color === "error" && c.text === "0 remaining"));
  assert.ok(styledCalls.some((c) => c.color === "accent" && c.text === "42 remaining"));
  view.dispose();
});

test("agy 1.5.30: AcpTurnNormalizer parses _meta.antigravity.turnUsage from usage_update", () => {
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
      sessionUpdate: "usage_update",
      used: 12345,
      size: 1_000_000,
      _meta: {
        antigravity: {
          turnUsage: {
            inputTokens: 200,
            outputTokens: 500,
            cachedReadTokens: 11500,
            cachedWriteTokens: 145,
            thoughtTokens: 300,
            totalTokens: 12345,
          },
        },
      },
    },
  } as AcpSessionNotification);

  assert.equal(normalizer.lastContextUsed(), 12345);
  assert.equal(normalizer.usageInferenceCount(), 1);
  assert.deepEqual(normalizer.lastTurnUsage(), {
    input_tokens: 200,
    output_tokens: 500,
    thinking_tokens: 300,
    cache_read_tokens: 11500,
    cache_write_tokens: 145,
    total_tokens: 12345,
  });
});

test("agy 1.5.30: AgyAcpClient.supportsTurnUsage and AgyAcpDriverSession surface turnUsage capability and usage fallback", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-1530-acp-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const scriptWithCap = path.join(dir, "fake-1530-cap.cjs");
  const scriptNoCap = path.join(dir, "fake-1530-nocap.cjs");
  await writeFile(
    scriptWithCap,
    makeFakeAcp1530Script({
      advertiseTurnUsage: true,
      emitTurnUsageOnUpdate: true,
      omitPromptResponseUsage: true,
    }),
    "utf8",
  );
  await writeFile(
    scriptNoCap,
    makeFakeAcp1530Script({ advertiseTurnUsage: false }),
    "utf8",
  );

  // 1. Direct client capability check when turnUsage is absent vs present.
  const childNoCap = spawn(process.execPath, [scriptNoCap], {
    cwd: dir,
    stdio: ["pipe", "pipe", "pipe"],
  }) as AcpChildProcess;
  const clientNoCap = new AgyAcpClient(childNoCap);
  t.after(() => {
    childNoCap.stdin.end();
    childNoCap.kill("SIGKILL");
  });
  await clientNoCap.initialize();
  assert.equal(clientNoCap.supportsTurnUsage(), false);

  // 2. Driver surfaces turnUsage in snapshot().acpCapabilities and falls back to
  //    usage_update._meta.antigravity.turnUsage when PromptResponse.usage is omitted.
  const spawnScript = (script: string) =>
    ((_cmd: string, _args?: readonly string[], opts?: any) =>
      spawn(process.execPath, [script], {
        cwd: opts?.cwd ?? dir,
        stdio: ["pipe", "pipe", "pipe"],
        detached: opts?.detached,
      })) as unknown as typeof spawn;

  const driver = new AgyAcpDriverSession({ conversationsDir: path.join(dir, "no-sqlite") });
  t.after(() => driver.close("shutdown"));
  const outcome = await driver.run({
    prompt: "hello",
    model: "gemini-4-neon",
    effort: "high",
    cwd: dir,
    spawnOverride: spawnScript(scriptWithCap),
  });

  assert.equal(outcome.status, "OK");
  assert.equal(driver.snapshot().acpCapabilities?.turnUsage, true);
  assert.deepEqual(outcome.usage, {
    input_tokens: 200,
    output_tokens: 500,
    thinking_tokens: 300,
    cache_read_tokens: 11500,
    cache_write_tokens: 145,
    total_tokens: 12345,
  });
  assert.ok(outcome.activities.some((a) => a.type === "usage" && a.usage.total_tokens === 12345));
});
